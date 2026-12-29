import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import type { ConversationState } from '../chat/conversation.js';
import { AssistantMessage, TextDelta, ToolFinished, UserMessage } from '../chat/events.js';
import { modelMessages } from '../chat/model-messages.js';
import { brokenRules } from '../chat/provider-rules.spec-helper.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentOptions } from './options.js';
import { strictModel } from './strict-model.spec-helper.js';
import { outputOf } from './typed-answer.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const never = new Promise<never>(() => {});
const quiet = { logger: { warn: vi.fn(), error: vi.fn() } };

/** What the model of the next turn is told of an answer that was stopped. */
const NOTE = { type: 'text', text: expect.stringMatching(/^\(A note .* Your answer .* cut off/) };

type Turns = ReadonlyArray<ScriptedTurn>;

/** A chat whose first turn is stopped as soon as the page shows `seen`. */
async function stoppedChat(
  turns: Turns,
  seen: string,
  options: Omit<LoopAgentOptions, 'model'> & { readonly output?: never } = {},
) {
  const model = strictModel(turns);
  const chat = await open(
    LoopAgent.network(LoopAgent.of('support', { ...options, model } as LoopAgentOptions), quiet),
  );
  const run = chat.start(says('How do whales sleep?'));
  await vi.waitFor(() => expect(JSON.stringify(chat.live())).toContain(seen));
  const askedAt = performance.now();
  await run.cancel();
  const took = performance.now() - askedAt;
  return { model, chat, took, ended: await run.ended };
}

/** The last words of a turn, if there were any. */
const answersOf = (state: ConversationState) =>
  state.segments.flatMap(({ data }) => (data.kind === 'answer' ? [data] : []));

describe('a turn that is stopped in the middle of a sentence', () => {
  test('has what was said so far as its answer: on the page, after a reload, for the model', async () => {
    const turns = [
      { text: ['Whales sleep', ' with half'], waitFor: never },
      'Of their brain.',
      'So.',
    ];
    const { chat, model, ended } = await stoppedChat(turns, 'with half');

    expect(ended.outcome).toMatchObject({ status: 'cancelled', payload: { reason: 'requested' } });
    const [said] = ended.of(AssistantMessage);
    expect(said).toMatchObject({ text: 'Whales sleep with half', stopped: 'cancelled' });
    // In place of what was streamed of it, and the last thing before the end.
    expect(ended.of(TextDelta)[0]?.messageId).toBe(said?.messageId);
    expect(ended.events.slice(-2).map(({ name }) => name)).toEqual([
      'chat.assistant-message',
      'm4trix:run.cancelled',
    ]);
    // Live and loaded: `messages` compares them.
    expect(chat.messages()[1]).toEqual({
      id: expect.any(String),
      role: 'assistant',
      runId: 'run-1',
      contextId: 'chat',
      status: 'cancelled',
      stopped: 'cancelled',
      parts: [{ type: 'text', messageId: said?.messageId, text: 'Whales sleep with half' }],
    });

    await chat.send(says('Half of what?'));
    expect(model.requests[1]?.messages).toEqual([
      { role: 'user', content: 'How do whales sleep?' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Whales sleep with half' }],
        model: 'scripted',
      },
      { role: 'user', content: [NOTE, { type: 'text', text: 'Half of what?' }] },
    ]);
    // It stays as it is, or the provider would read all of it again.
    await chat.send(says('Thanks'));
    expect(model.requests[2]?.messages.slice(0, 3)).toEqual(model.requests[1]?.messages);
    expect(model.refused).toEqual([]);
  });

  test('keeps what it had thought for the page. No provider takes half a thought', async () => {
    const turns = [{ reasoning: 'Hm, brains.', text: 'With half', waitFor: never }, 'I see.'];
    const { chat, model } = await stoppedChat(turns, 'With half');
    expect(chat.messages()[1]).toMatchObject({
      parts: [
        { type: 'reasoning', text: 'Hm, brains.' },
        { type: 'text', text: 'With half' },
      ],
    });

    expect((await chat.send(says('Go on'))).outcome.status).toBe('completed');
    expect(model.requests[1]?.messages[1]?.content).toEqual([{ type: 'text', text: 'With half' }]);
    expect(model.refused).toEqual([]);
  });

  test('has no answer when the model had only thought, or said nothing', async () => {
    const turns = [{ reasoning: 'Hm, brains.', text: ' \n', waitFor: never }, 'Yes?'];
    const { chat, model, ended } = await stoppedChat(turns, 'Hm, brains.');
    expect(ended.of(AssistantMessage)).toEqual([]);
    const page = chat.messages();
    expect(page[1]).toMatchObject({ status: 'cancelled', parts: [] });
    expect(page[1]).not.toHaveProperty('stopped');

    await chat.send(says('Hello?'));
    expect(model.requests[1]?.messages).toMatchObject([
      { role: 'user', content: [{ text: 'How do whales sleep?' }, { text: 'Hello?' }] },
    ]);
  });

  test('has no call that was being written: it never ran', async () => {
    const looks = vi.fn(() => 'All of it');
    const look = Tool.of({ name: 'look', description: 'Looks something up' })
      .input(S.Struct({}))
      .output(S.String)
      .define(looks);
    const model = strictModel(['Fine.']);
    // The scripted model has nothing after its calls to wait for.
    const calls = {
      ...model,
      async *stream(...asked: Parameters<typeof model.stream>) {
        if (model.requests.length > 0 || isAsked) return yield* model.stream(...asked);
        isAsked = true;
        yield { type: 'text-delta', text: 'Let me look.' } as const;
        yield { type: 'tool-call', toolCallId: 'c1', toolName: 'look', input: {} } as const;
        yield { type: 'text-delta', text: ' And' } as const;
        await never;
      },
    };
    let isAsked = false;
    const support = LoopAgent.of('support', { model: calls, tools: [look] });
    const chat = await open(LoopAgent.network(support, quiet));
    const run = chat.start(says('Whales?'));
    await vi.waitFor(() => expect(JSON.stringify(chat.live())).toContain(' And'));
    await run.cancel();
    await run.ended;

    expect(answersOf(await chat.stored())).toMatchObject([
      {
        text: 'Let me look. And',
        message: { content: [{ text: 'Let me look.' }, { text: ' And' }] },
        stopped: 'cancelled',
      },
    ]);
    await chat.send(says('Well?'));
    expect(model.refused).toEqual([]);
    expect(looks).not.toHaveBeenCalled();
  });

  test('keeps the steps before it, with their results', async () => {
    const look = Tool.of({ name: 'look', description: 'Looks something up' })
      .input(S.Struct({}))
      .output(S.String)
      .define(() => 'All of it');
    const turns = [
      { text: 'Let me look.', toolCalls: [{ toolName: 'look' }] },
      { text: 'They sleep', waitFor: never },
      'Fine.',
    ];
    const { chat, model } = await stoppedChat(turns, 'They sleep', { tools: [look] as never });
    expect(chat.messages()[1]).toMatchObject({
      status: 'cancelled',
      parts: [{ text: 'Let me look.' }, { state: 'done' }, { text: 'They sleep' }],
    });
    await chat.send(says('And?'));
    expect(model.requests[2]?.messages.map(({ role }) => role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    expect(model.refused).toEqual([]);
  });

  test('has nothing of an attempt that was taken back', async () => {
    const turns = [
      { text: 'Wrong', error: Object.assign(new Error('busy'), { status: 529 }) },
      { text: 'Right', waitFor: never },
    ];
    const { ended } = await stoppedChat(turns, 'Right', { retry: { delay: 0 } });
    expect(ended.of(AssistantMessage)).toMatchObject([{ text: 'Right', stopped: 'cancelled' }]);
  });

  test('has nothing while it waits for the next attempt', async () => {
    const model = strictModel([
      { text: 'Wrong', error: Object.assign(new Error('busy'), { status: 529 }) },
    ]);
    let onRetry = (): void => {};
    const isWaiting = new Promise<void>((resolve) => {
      onRetry = resolve;
    });
    const retry = { delay: 60_000, onRetry: () => onRetry() };
    const support = LoopAgent.of('support', { model, retry });
    const chat = await open(LoopAgent.network(support, quiet));
    const run = chat.start(says('Hi'));
    await isWaiting;
    await run.cancel();
    expect((await run.ended).of(AssistantMessage)).toEqual([]);
    expect(chat.messages()[1]).toMatchObject({ status: 'cancelled', parts: [] });
  });

  test('has no output where the agent has typed answers', async () => {
    const output = S.Struct({ hours: S.Number });
    const model = strictModel([{ text: 'Let me think', waitFor: never }]);
    const support = LoopAgent.of('support', { model, output });
    const chat = await open(LoopAgent.network(support, quiet));
    const run = chat.start(says('How long?'));
    await vi.waitFor(() => expect(JSON.stringify(chat.live())).toContain('think'));
    await run.cancel();
    const [said] = (await run.ended).of(AssistantMessage);
    expect(said).toMatchObject({ text: 'Let me think', stopped: 'cancelled' });
    expect(outputOf(support, said as never)).toBeUndefined();
  });
});

describe('the `afterModel` hook', () => {
  const half = { text: 'The key is 123', waitFor: never };

  test('gets what is stored of a stopped answer, too', async () => {
    const afterModel = vi.fn((answer: ModelAssistantMessage) => ({
      ...answer,
      content: JSON.parse(JSON.stringify(answer.content).replace('123', '***')),
    }));
    const { chat, model } = await stoppedChat([half, 'Yes?'], '123', { afterModel });
    expect(chat.messages()[1]).toMatchObject({ parts: [{ text: 'The key is ***' }] });
    expect(afterModel).toHaveBeenCalledTimes(1);
    await chat.send(says('Hm'));
    expect(JSON.stringify(model.requests[1])).not.toContain('123');
  });

  test('keeps the answer out when it throws', async () => {
    const { chat, ended } = await stoppedChat([half], '123', {
      afterModel: (_answer, { signal }) => signal.throwIfAborted(),
    });
    expect(ended.outcome.status).toBe('cancelled');
    expect(ended.of(AssistantMessage)).toEqual([]);
    expect(chat.messages()[1]).toMatchObject({ status: 'cancelled', parts: [] });
  });

  test('is asked once about an answer that was whole when the turn was stopped', async () => {
    let finish = (): void => {};
    const isAsked = vi.fn();
    const { ended } = await stoppedChat(['Whole.'], 'Whole.', {
      afterModel: async (answer, { signal }) => {
        isAsked();
        await new Promise<void>((resolve) => {
          finish = resolve;
          signal.addEventListener('abort', () => setTimeout(finish, 5));
        });
        return { ...answer, content: 'Whole, and checked.' };
      },
    });
    expect(ended.of(AssistantMessage)).toMatchObject([
      { text: 'Whole, and checked.', stopped: 'cancelled' },
    ]);
    expect(isAsked).toHaveBeenCalledTimes(1);
  });
});

describe('a turn that is stopped while tools run', () => {
  test('ends at once, with what is in the conversation already', async () => {
    const quick = Tool.of({ name: 'quick', description: 'Is quick' })
      .input(S.Struct({}))
      .output(S.String)
      .define(() => 'done');
    // Knows of the stop, and does not care.
    const hang = Tool.of({ name: 'hang', description: 'Takes forever' })
      .input(S.Struct({}))
      .output(S.String)
      .define(({ signal }) => (signal.aborted ? 'stopped' : never));
    const turns = [
      { text: 'Two things.', toolCalls: [{ toolName: 'quick' }, { toolName: 'hang' }] },
      'Fine.',
    ];
    const { chat, model, ended, took } = await stoppedChat(turns, '"output":"done"', {
      tools: [quick, hang] as never,
    });
    expect(took).toBeLessThan(1_000);
    expect(ended.of(AssistantMessage)).toEqual([]);
    expect(ended.of(ToolFinished)).toHaveLength(1);
    expect(chat.messages()[1]).toMatchObject({
      status: 'cancelled',
      parts: [{ text: 'Two things.' }, { state: 'done' }, { state: 'outcome-unknown' }],
    });
    await chat.send(says('And?'));
    expect(brokenRules(model.requests[1]?.messages ?? [])).toEqual([]);
    // There was no answer, so there is nothing to say about one.
    expect(model.requests[1]?.messages.slice(-1)).toEqual([{ role: 'user', content: 'And?' }]);
  });
});

describe('the end of a turn for another reason', () => {
  test('leaves nothing behind of the sentence, as before', async () => {
    const model = strictModel([{ text: 'Whales', waitFor: never }]);
    const support = LoopAgent.of('support', { model });
    const chat = await open(LoopAgent.network(support, quiet));
    const run = await chat.send(says('Sleep?'), { maxDuration: 30 });
    expect(run.outcome).toMatchObject({ status: 'failed', error: { kind: 'max-duration' } });
    expect(run.of(AssistantMessage)).toEqual([]);
    expect(chat.messages()[1]).toMatchObject({ status: 'failed', parts: [] });
    expect(modelMessages(await chat.stored())).toEqual([{ role: 'user', content: 'Sleep?' }]);
  });
});
