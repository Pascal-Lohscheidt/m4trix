// @vitest-environment node
import { jsonSchema, streamText } from 'ai';
import { MockLanguageModelV2 } from 'ai/test';
import { Schema as S } from 'effect';
import { afterEach, expect, test } from 'vitest';
import { AssistantMessage, ToolFinished, UserMessage } from '../chat/events.js';
import { aiSdkModel } from '../model/ai-sdk-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';

const open = chats(afterEach);
type Chunk = { type: string; [key: string]: unknown };

const weather = Tool.of({ name: 'weather', description: 'The weather of a city' })
  .input(S.Struct({ city: S.String }))
  .output(S.Struct({ celsius: S.Number, at: S.DateFromString }))
  .define(({ input }) => ({ celsius: input.city.length, at: new Date(0) }));
const pack = Tool.of({ name: 'pack', description: 'Packs a bag' })
  .input(S.Struct({ item: S.String }))
  .output(S.String)
  .define(({ input }) => `${input.item} packed`);

test('a model of the AI SDK runs a turn with two tools, and gets back what it needs', async () => {
  const call = (toolCallId: string, toolName: string, input: object): Chunk => ({
    type: 'tool-call',
    toolCallId,
    toolName,
    input: JSON.stringify(input),
  });
  const text = (delta: string): Chunk[] => [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta },
    { type: 'text-end', id: 't' },
  ];
  const thought: Chunk[] = [
    { type: 'reasoning-start', id: 'r' },
    { type: 'reasoning-delta', id: 'r', delta: 'Two things to do.' },
    { type: 'reasoning-end', id: 'r', providerMetadata: { anthropic: { signature: 'signed' } } },
  ];
  const answers: Chunk[][] = [
    [
      ...thought,
      ...text('Let me see.'),
      call('w', 'weather', { city: 'Oslo' }),
      call('p', 'pack', { item: 'Coat' }),
    ],
    text('Cold. Your coat is packed.'),
    text('Bye.'),
  ];
  const mock = new MockLanguageModelV2({
    modelId: 'mock',
    doStream: async () => {
      const chunks = answers.shift() ?? [];
      const finishReason = chunks.some(({ type }) => type === 'tool-call') ? 'tool-calls' : 'stop';
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      const stream = new ReadableStream<Chunk>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.enqueue({ type: 'finish', finishReason, usage });
          controller.close();
        },
      });
      return { stream: stream as never };
    },
  });
  const guide = LoopAgent.of('guide', {
    model: aiSdkModel({ model: mock, streamText, jsonSchema }),
    system: 'Help with travel.',
    tools: [weather, pack],
  });
  const chat = await open(LoopAgent.network(guide));
  const run = await chat.send(UserMessage.make({ text: 'I go to Oslo' }));

  expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Cold. Your coat is packed.' }]);
  expect(run.of(ToolFinished)).toHaveLength(2);
  expect(run.outcome.payload).toMatchObject({ usage: { totalTokens: 30 } });
  expect(mock.doStreamCalls[1]?.prompt).toMatchObject([
    { role: 'system', content: 'Help with travel.' },
    { role: 'user', content: [{ type: 'text', text: 'I go to Oslo' }] },
    {
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'Two things to do.',
          providerOptions: { anthropic: { signature: 'signed' } },
        },
        { type: 'text', text: 'Let me see.' },
        { type: 'tool-call', toolCallId: 'w', toolName: 'weather', input: { city: 'Oslo' } },
        { type: 'tool-call', toolCallId: 'p', toolName: 'pack', input: { item: 'Coat' } },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          toolCallId: 'w',
          output: { type: 'json', value: { celsius: 4, at: '1970-01-01T00:00:00.000Z' } },
        },
        { toolCallId: 'p', output: { type: 'text', value: 'Coat packed' } },
      ],
    },
  ]);
  expect((await chat.send(UserMessage.make({ text: 'Bye' }))).outcome.status).toBe('completed');
});
