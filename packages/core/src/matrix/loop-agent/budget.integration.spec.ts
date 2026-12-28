import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import type { AgentNetworkSetupOptions } from '../agent-network/agent-network.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import { AssistantMessage, ToolStarted, UserMessage } from '../chat/events.js';
import { Tool } from '../tool.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentTools } from './options.js';
import { strictModel } from './strict-model.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';
import { outputOf } from './typed-answer.js';

const open = chats(afterEach);
const usage = { inputTokens: 150, outputTokens: 10, costUsd: 0.2 };
const Output = S.Struct({ hours: S.Number });

/** Long enough for a run to fail meanwhile. */
const aWhile = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 20));
};

const look = vi.fn(() => 'All about whales');
const lookUp = Tool.of({ name: 'look', description: 'Looks something up' })
  .input(S.Struct({}))
  .output(S.String)
  .define(look);
afterEach(() => look.mockClear());

/** The first turn of a chat with a model that answers with `turns`. */
async function turnOf(
  turns: ReadonlyArray<ScriptedTurn>,
  limits: AgentNetworkSetupOptions,
  options: { readonly afterModel?: () => Promise<void>; readonly tools?: LoopAgentTools } = {},
) {
  const model = strictModel(turns);
  const support = LoopAgent.of('support', { model, tools: [lookUp], ...options });
  const logger = { warn: vi.fn(), error: vi.fn() };
  const chat = await open(LoopAgent.network(support, { logger, ...limits }));
  const run = await chat.send(UserMessage.make({ text: 'Do whales sleep?' }));
  return { chat, model, run };
}

describe('an answer that uses up the budget', () => {
  test.each([
    ['tokens', { maxTokens: 100 }],
    ['cost', { maxCostUsd: 0.1 }],
  ])('is given: it is paid for (%s)', async (_, limits) => {
    const { chat, run } = await turnOf([{ text: 'With half their brain.', usage }], limits);

    expect(run.outcome).toMatchObject({
      status: 'completed',
      payload: { usage: { totalTokens: 160, costUsd: 0.2 } },
    });
    expect(chat.messages()[1]).toMatchObject({
      status: 'done',
      parts: [{ type: 'text', text: 'With half their brain.' }],
    });
  });

  test('is given after a hook that takes its time', async () => {
    const turns = [{ text: 'With half their brain.', usage }];
    const { run } = await turnOf(turns, { maxTokens: 100 }, { afterModel: aWhile });

    expect(run.outcome.status).toBe('completed');
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'With half their brain.' }]);
  });

  test('is given when it is a typed one', async () => {
    const model = strictModel([
      { toolCalls: [{ toolName: ANSWER_TOOL_NAME, input: { hours: 7 } }], usage },
    ]);
    const support = LoopAgent.of('support', { model, output: Output });
    const chat = await open(LoopAgent.network(support, { maxTokens: 100 }));
    const run = await chat.send(UserMessage.make({ text: 'How long do whales sleep?' }));

    expect(run.outcome.status).toBe('completed');
    const [answer] = run.of(AssistantMessage);
    expect(answer && outputOf(support, answer)).toEqual({ hours: 7 });
  });
});

describe('a step that uses up the budget', () => {
  test('is the last one: its tools do not run, and the model is not asked again', async () => {
    // Whoever is told of the step first takes long, so a tool would have the time to begin.
    const networkTracer = { ...noopNetworkTracer, onEventPublish: aWhile };
    const step = { text: 'I look.', toolCalls: [{ toolName: 'look', input: {} }], usage };
    const { chat, model, run } = await turnOf([step, 'No.'], { maxTokens: 100, networkTracer });

    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: {
        error: { kind: 'limit-exceeded', limit: 'tokens' },
        usage: { totalTokens: 160 },
      },
    });
    expect(run.of(ToolStarted)).toEqual([]);
    expect(look).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(1);
    // Nobody has to wonder later what came of a call that never ran.
    expect((await chat.stored()).segments.map(({ data }) => data.kind)).toEqual(['user']);
  });

  const afterModel = async () => {
    throw new Error('moderation is down');
  };

  test('is counted also when a hook throws', async () => {
    const { run } = await turnOf([{ text: 'No.', usage }], { maxTokens: 1000 }, { afterModel });

    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'agent-error' }, usage: { totalTokens: 160 } },
    });
  });

  test('stops the turn that a sub-agent works for, also when nothing came of it', async () => {
    const research = subAgentTool('research', {
      description: 'Looks into a question',
      model: strictModel([{ text: 'No.', usage }]),
      afterModel,
    });
    const { model, run } = await turnOf(
      [{ toolCalls: [{ toolName: 'research', input: { task: 'Whales' } }] }, 'Sorry.'],
      { maxTokens: 100 },
      { tools: [research] },
    );

    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'limit-exceeded' } },
    });
    expect(model.requests).toHaveLength(1);
  });
});
