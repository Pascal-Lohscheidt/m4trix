import { Redacted, Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { chatMessages } from '../chat/chat-messages.js';
import {
  ApprovalDecided,
  AssistantMessage,
  AssistantStep,
  MessageDiscarded,
  ModelRetried,
  ReasoningDelta,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import type { ChatModel } from '../model/chat-model.js';
import { withFallback } from '../model/retry.js';
import { Tool } from '../tool.js';
import type { RunTraceScope } from '../tracing/network-tracer.js';
import { noopNetworkTracer, noopRunTraceScope } from '../tracing/network-tracer.js';
import type { UsageReport } from '../usage.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import { lastMessageOf, resultsIn, strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const logger = { warn: vi.fn(), error: vi.fn() };
const quick = { retry: { delay: 0 } } as const;

const add = Tool.of({ name: 'add', description: 'Adds two numbers' })
  .input(S.Struct({ a: S.Number, b: S.Number }))
  .output(S.Struct({ sum: S.Number }))
  .define(({ input }) => ({ sum: input.a + input.b }));
const fail = Tool.of({ name: 'fail', description: 'Fails' })
  .input(S.Struct({}))
  .output(S.String)
  .define(() => {
    throw new Error('out of order');
  });
const adds = (a: number, b: number, toolCallId?: string) => ({
  toolName: 'add',
  input: { a, b },
  toolCallId,
});

describe('a turn', () => {
  test('is an answer, streamed first, and the conversation goes on from it', async () => {
    const model = strictModel([{ reasoning: 'A greeting.', text: ['Hel', 'lo!'] }, 'You said hi.']);
    const support = LoopAgent.of('support', { model, system: 'Be kind.' });
    const chat = await open(LoopAgent.network(support));

    const first = await chat.send(says('Hi'));
    expect(first.outcome.status).toBe('completed');
    expect(first.events.map(({ name }) => name)).toEqual([
      'chat.user-message',
      'chat.reasoning-delta',
      'chat.text-delta',
      'chat.text-delta',
      'chat.assistant-message',
      'm4trix:run.completed',
    ]);
    const [answer] = first.of(AssistantMessage);
    expect(answer?.text).toBe('Hello!');
    expect(first.of(TextDelta)).toEqual([
      { messageId: answer?.messageId, text: 'Hel' },
      { messageId: answer?.messageId, text: 'lo!' },
    ]);
    expect(first.of(ReasoningDelta)).toHaveLength(1);
    expect(model.requests[0]).toEqual({
      system: 'Be kind.',
      messages: [{ role: 'user', content: 'Hi' }],
    });

    await chat.send(says('What did I say?'));
    expect(model.requests[1]?.messages).toMatchObject([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: answer?.message.content },
      { role: 'user', content: 'What did I say?' },
    ]);
    expect(chat.messages()).toMatchObject([
      { role: 'user', parts: [{ text: 'Hi' }] },
      { role: 'assistant', status: 'done', parts: [{ text: 'A greeting.' }, { text: 'Hello!' }] },
      { role: 'user', parts: [{ text: 'What did I say?' }] },
      { role: 'assistant', status: 'done', parts: [{ text: 'You said hi.' }] },
    ]);
  });

  test('runs the tools the model calls, all of a step at once, until it answers', async () => {
    let bothRun: () => void;
    const both = new Promise<void>((resolve) => {
      bothRun = resolve;
    });
    let running = 0;
    const wait = Tool.of({ name: 'wait', description: 'Waits for the other' })
      .input(S.Struct({ id: S.Number }))
      .output(S.DateFromString)
      .define(async ({ input }) => {
        running += 1;
        if (running === 2) bothRun();
        await both;
        return new Date(input.id);
      });
    const model = strictModel([
      {
        text: 'Let me see.',
        toolCalls: [
          { toolName: 'wait', input: { id: 1 } },
          { toolName: 'wait', input: { id: 2 } },
        ],
      },
      { toolCalls: [adds(1, 2)] },
      'Three.',
    ]);
    const chat = await open(
      LoopAgent.network(LoopAgent.of('support', { model, tools: [wait, add] })),
    );
    const run = await chat.send(says('Go'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Three.' }]);
    expect(run.of(AssistantMessage)[0]).not.toHaveProperty('stopped');
    expect(run.of(AssistantStep)).toHaveLength(2);
    expect(run.of(ToolStarted).map(({ toolCallId }) => toolCallId)).toEqual(
      ['call-1', 'call-2', 'call-3'].map((given) => chat.idOf(given)),
    );
    // Results are JSON, in the form the output schema gives them.
    expect(resultsIn(model.requests[2])).toEqual({
      'call-1': '1970-01-01T00:00:00.001Z',
      'call-2': '1970-01-01T00:00:00.002Z',
      'call-3': { sum: 3 },
    });
    expect(model.requests[0]?.tools?.map(({ name }) => name)).toEqual(['wait', 'add']);
    expect(model.requests[0]).not.toHaveProperty('toolChoice');
    expect(chat.calls()['call-3']).toMatchObject({ state: 'done', output: { sum: 3 } });
  });

  test('tells the model what went wrong with a call, and goes on', async () => {
    const outputs = [undefined, new Map()];
    const nothing = Tool.of({ name: 'nothing', description: 'Returns nothing' })
      .input(S.Struct({}))
      .output(S.Unknown)
      .define(() => outputs.shift());
    const model = strictModel([
      {
        toolCalls: [
          { toolName: 'fail' },
          { toolName: 'add', input: { a: 'one' } },
          { toolName: 'add', invalidInput: '{"a": 1,' },
          { toolName: 'subtract' },
          { toolName: 'nothing' },
          { toolName: 'nothing' },
        ],
      },
      'Sorry.',
    ]);
    const support = LoopAgent.of('support', { model, tools: [add, fail, nothing] });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Go'));

    expect(run.outcome.status).toBe('completed');
    const results = resultsIn(model.requests[1]);
    expect(results['call-1']).toBe('out of order');
    expect(results['call-2']).toMatch(/Invalid input for tool "add":\n- a: /);
    expect(results['call-3']).toMatch(/not valid JSON/);
    expect(results['call-4']).toBe(
      'There is no tool "subtract". Your tools are: add, fail, nothing.',
    );
    expect(results['call-5']).toBeNull();
    expect(results['call-6']).toMatch(/Tool "nothing" returned a result that is not JSON/);
    expect(run.of(ToolFinished).filter(({ isError }) => isError)).toHaveLength(5);
    // Only what ran has started.
    expect(run.of(ToolStarted)).toHaveLength(4);
    expect(chat.calls()['call-4']).toMatchObject({ state: 'failed' });
  });

  test('shows the secrets in an output to nobody', async () => {
    const login = Tool.of({ name: 'login', description: 'Logs in' })
      .input(S.Struct({}))
      .output(S.Struct({ user: S.String, token: S.RedactedFromValue(S.String) }))
      .define(() => ({ user: 'ann', token: Redacted.make('hunter2') }));
    const tokens: unknown[] = [];
    const model = strictModel([{ toolCalls: [{ toolName: 'login', toolCallId: 'in' }] }, 'Hi.']);
    const support = LoopAgent.of('support', {
      model,
      tools: [login],
      afterTool: (call) => {
        const output = call.outputOf(login);
        tokens.push(output && Redacted.value(output.token));
      },
    });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Log in'));

    const shown = { user: 'ann', token: '<redacted>' };
    expect(run.of(ToolFinished)).toMatchObject([{ output: shown }]);
    expect(resultsIn(model.requests[1])).toEqual({ in: shown });
    expect(JSON.stringify(run.events)).not.toContain('hunter2');
    // Your own code may need it.
    expect(tokens).toEqual(['hunter2']);
  });

  test('says that there are no tools to a model that calls one', async () => {
    const model = strictModel([{ toolCalls: [{ toolName: 'add' }] }, 'Sorry.']);
    const chat = await open(LoopAgent.network(LoopAgent.of('support', { model })));
    await chat.send(says('Go'));

    expect(resultsIn(model.requests[1])).toEqual({
      'call-1': 'There is no tool "add". You have no tools.',
    });
  });

  test('ends after maxSteps model calls, the last one without tools', async () => {
    const model = strictModel([
      { toolCalls: [adds(1, 1)] },
      { toolCalls: [adds(2, 2)] },
      // Some models call a tool although they may not.
      { text: 'Two, I think.', toolCalls: [adds(3, 3)] },
      'Yes.',
    ]);
    const support = LoopAgent.of('support', { model, tools: [add], maxSteps: 3 });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Go'));

    expect(model.requests.map(({ toolChoice }) => toolChoice)).toEqual([
      undefined,
      undefined,
      'none',
    ]);
    // They stay in the request: providers cache it from its start.
    expect(model.requests[2]?.tools).toEqual(model.requests[0]?.tools);
    expect(run.of(AssistantMessage)).toMatchObject([
      { text: 'Two, I think.', stopped: 'max-steps', message: { content: [{ type: 'text' }] } },
    ]);
    expect(run.of(ToolStarted)).toHaveLength(2);
    expect(chat.messages()[1]).toMatchObject({ status: 'done', stopped: 'max-steps' });

    expect((await chat.send(says('Sure?'))).outcome.status).toBe('completed');
  });

  test('is not cut short when an agent without tools answers in its only step', async () => {
    const support = LoopAgent.of('support', { model: strictModel(['Hi.']), maxSteps: 1 });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Hi'));

    expect(run.of(AssistantMessage)[0]).not.toHaveProperty('stopped');
  });

  test.each([
    'length',
    'content-filter',
  ] as const)('says that the answer is not whole when the model stopped for %s', async (finishReason) => {
    const model = strictModel([{ text: 'Once upon', finishReason }, 'The end.']);
    const chat = await open(LoopAgent.network(LoopAgent.of('support', { model })));

    expect((await chat.send(says('Tell me'))).of(AssistantMessage)).toMatchObject([
      { text: 'Once upon', stopped: finishReason },
    ]);
    expect((await chat.send(says('Go on'))).outcome.status).toBe('completed');
  });

  describe('runs none of the calls of an answer that is not whole', () => {
    const half = (finishReason: 'length' | 'content-filter') => ({
      text: 'One moment.',
      toolCalls: [adds(1, 1, 'half')],
      finishReason,
    });

    test('and says so to a model that reached its limit, which may try once more', async () => {
      const model = strictModel([half('length'), { toolCalls: [adds(1, 2)] }, 'Three.']);
      const chat = await open(LoopAgent.network(LoopAgent.of('support', { model, tools: [add] })));
      const run = await chat.send(says('Go'));

      expect(run.of(AssistantStep)).toMatchObject([{ stopped: 'length' }, {}]);
      expect(run.of(ToolStarted)).toEqual([{ toolCallId: chat.idOf('call-1'), toolName: 'add' }]);
      expect(resultsIn(model.requests[1]).half).toMatch(/not run.*limit of output tokens/);
      expect(chat.calls()).toMatchObject({ half: { state: 'failed' } });
      expect(chat.messages()[1]).toMatchObject({ status: 'done' });
      expect(chat.messages()[1]).not.toHaveProperty('stopped');
    });

    test('and ends the turn when that breaks off too', async () => {
      const model = strictModel([half('length'), half('length'), 'Bye.']);
      const chat = await open(LoopAgent.network(LoopAgent.of('support', { model, tools: [add] })));
      const run = await chat.send(says('Go'));

      expect(run.of(AssistantMessage)).toMatchObject([
        { text: 'One moment.', stopped: 'length', message: { content: [{ type: 'text' }] } },
      ]);
      expect(run.of(ToolStarted)).toEqual([]);
      expect((await chat.send(says('Bye'))).outcome.status).toBe('completed');
    });

    test('and ends the turn at once when the model declined', async () => {
      const model = strictModel([half('content-filter'), 'Bye.']);
      const chat = await open(LoopAgent.network(LoopAgent.of('support', { model, tools: [add] })));
      const run = await chat.send(says('Go'));

      expect(run.of(AssistantMessage)).toMatchObject([
        { text: 'One moment.', stopped: 'content-filter' },
      ]);
      expect(run.of(ToolStarted)).toEqual([]);
      expect((await chat.send(says('Bye'))).outcome.status).toBe('completed');
    });
  });

  test('gives every call an id of its own, whatever the provider counts', async () => {
    const model = strictModel([
      { toolCalls: [adds(1, 1, 'add:0'), adds(2, 2, 'add:0')] },
      { toolCalls: [adds(3, 3, 'add:0')] },
      'Done.',
    ]);
    const chat = await open(LoopAgent.network(LoopAgent.of('support', { model, tools: [add] })));
    const run = await chat.send(says('Go'));

    expect(new Set(run.of(ToolFinished).map(({ toolCallId }) => toolCallId)).size).toBe(3);
    expect(resultsIn(model.requests[2])).toEqual({
      add_0: { sum: 2 },
      add_0_2: { sum: 4 },
      add_0_3: { sum: 6 },
    });
  });

  test('fits the limits of the network, however many steps and events it has', async () => {
    const steps = Array.from({ length: 401 }, (_, n) => ({ toolCalls: [adds(n, 1)] }));
    const model = scriptedModel([...steps.slice(0, 400), 'Done.']);
    const support = LoopAgent.of('support', { model, tools: [add], maxSteps: 500 });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('Go'));

    expect(run.outcome.status).toBe('completed');
    expect(run.events.length).toBeGreaterThan(1_000);
  }, 20_000);
});

describe('when something fails', () => {
  test('the run fails with it, whatever was thrown', async () => {
    const model = strictModel([{ error: 'no such model' }, 'Hi.']);
    const chat = await open(LoopAgent.network(LoopAgent.of('support', { model, ...quick })));
    const run = await chat.send(says('Hi'));

    expect(run.outcome.status).toBe('failed');
    expect(JSON.stringify(run.outcome.payload)).toContain('no such model');
    expect((await chat.send(says('Hi'))).outcome.status).toBe('completed');
  });

  test('a model that recovers is asked again, and what was shown is taken back', async () => {
    const overloaded = Object.assign(new Error('Overloaded'), { status: 529 });
    const model = strictModel([{ error: overloaded }, { text: 'Fi', error: overloaded }, 'Four.']);
    const chat = await open(LoopAgent.network(LoopAgent.of('support', { model, ...quick })));
    const run = await chat.send(says('2 + 2?'));

    const [answer] = run.of(AssistantMessage);
    expect(answer?.text).toBe('Four.');
    const [begun, whole] = run.of(TextDelta);
    expect(run.of(MessageDiscarded).map(({ messageId }) => messageId)).toContain(begun?.messageId);
    expect(whole).toEqual({ messageId: answer?.messageId, text: 'Four.' });
    expect(begun?.messageId).not.toBe(answer?.messageId);
    expect(chat.messages()[1]?.parts).toMatchObject([{ text: 'Four.' }]);
  });

  test('everyone hears that a model is asked again, but only onRetry gets the error', async () => {
    const error = Object.assign(new Error('Overloaded: org-123'), { status: 529 });
    const onRetry = vi.fn();
    const model = strictModel([{ text: 'Fi', error }, { error }, 'Four.']);
    const support = LoopAgent.of('support', { model, retry: { delay: 3, onRetry } });
    const chat = await open(LoopAgent.network(support));
    const run = await chat.send(says('2 + 2?'));

    expect(run.events.map(({ name }) => name).slice(1, -1)).toEqual([
      'chat.text-delta',
      'chat.message-discarded',
      'chat.model-retried',
      'chat.message-discarded',
      'chat.model-retried',
      'chat.text-delta',
      'chat.assistant-message',
    ]);
    const told = onRetry.mock.calls.map(([retry]) => retry);
    expect(told).toMatchObject([
      { attempt: 1, error },
      { attempt: 2, error },
    ]);
    expect(run.of(ModelRetried)).toEqual(
      told.map(({ attempt, delayMs }) => ({ attempt, delayMs: Math.round(delayMs) })),
    );
    expect(JSON.stringify(run.events)).not.toContain('org-123');
  });

  test('a model that fails for good fails the run, and the next turn goes on', async () => {
    const model = strictModel([
      { toolCalls: [adds(1, 1)] },
      { text: 'It is', error: Object.assign(new Error('bad request'), { status: 400 }) },
      'Two.',
    ]);
    const chat = await open(
      LoopAgent.network(LoopAgent.of('support', { model, tools: [add], ...quick }), { logger }),
    );
    const failed = await chat.send(says('Go'));
    expect(failed.outcome).toMatchObject({
      status: 'failed',
      payload: { agentId: 'support', error: { message: 'bad request' } },
    });
    expect(chat.messages()[1]).toMatchObject({
      status: 'failed',
      parts: [{ type: 'tool-call', state: 'done' }],
    });
    expect(chatMessages(await chat.stored())).toEqual(chat.messages());

    expect((await chat.send(says('Again?'))).of(AssistantMessage)).toMatchObject([
      { text: 'Two.' },
    ]);
    expect(chat.messages()[1]).toMatchObject({ status: 'failed' });
  });

  test('retry: false calls a model once; a fallback is a model like any other', async () => {
    const broken = (id: string) => ({
      ...scriptedModel([{ error: Object.assign(new Error('Overloaded'), { status: 529 }) }]),
      id,
    });
    const alone = LoopAgent.of('support', { model: broken('a'), retry: false });
    const first = await open(LoopAgent.network(alone, { logger }));
    expect((await first.send(says('Hi'))).outcome.status).toBe('failed');

    const both = LoopAgent.of('support', {
      model: withFallback(broken('a'), strictModel(['Hi.'])),
      retry: false,
    });
    const second = await open(LoopAgent.network(both));
    expect((await second.send(says('Hi'))).of(AssistantMessage)).toMatchObject([
      { text: 'Hi.', message: { model: 'scripted' } },
    ]);
  });

  test('a run cancelled in the middle of a call leaves a conversation that goes on', async () => {
    let started: () => void;
    const isRunning = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hang = Tool.of({ name: 'hang', description: 'Takes forever' })
      .input(S.Struct({}))
      .output(S.String)
      .define(
        ({ signal }) =>
          new Promise((_, reject) => {
            started();
            signal.addEventListener('abort', () => reject(signal.reason));
          }),
      );
    const model = strictModel([
      { toolCalls: [adds(1, 1), { toolName: 'hang' }] },
      { text: 'All', waitFor: new Promise(() => {}) },
      'Fine.',
    ]);
    const chat = await open(
      LoopAgent.network(LoopAgent.of('support', { model, tools: [add, hang] })),
    );

    const first = chat.start(says('Go'));
    await isRunning;
    await vi.waitFor(() => expect(chat.calls()['call-1']).toMatchObject({ state: 'done' }));
    await first.cancel();
    expect((await first.ended).outcome.status).toBe('cancelled');

    const second = chat.start(says('And now?'));
    await vi.waitFor(() => expect(chat.live()[3]).toMatchObject({ parts: [{ text: 'All' }] }));
    await second.cancel();
    expect((await second.ended).outcome.status).toBe('cancelled');
    expect(resultsIn(model.requests[1])).toEqual({
      'call-1': { sum: 2 },
      'call-2': expect.stringMatching(/interrupted.*may have taken effect/),
    });
    expect(chat.calls()['call-2']).toMatchObject({ state: 'outcome-unknown' });
    expect(chat.messages().map((message) => 'status' in message && message.status)).toEqual([
      false,
      'cancelled',
      false,
      'cancelled',
    ]);
    expect(chatMessages(await chat.stored())).toEqual(chat.messages());

    expect((await chat.send(says('Hello?'))).of(AssistantMessage)).toMatchObject([
      { text: 'Fine.' },
    ]);
    // It knows what it had begun to say, and that nobody has heard the rest.
    expect(model.requests[2]?.messages.slice(-3)).toMatchObject([
      { role: 'user', content: 'And now?' },
      { role: 'assistant', content: [{ text: 'All' }] },
      { role: 'user', content: [{ text: expect.stringContaining('cut off') }, { text: 'Hello?' }] },
    ]);
  });

  test('a new prompt or another set of tools does not break an old conversation', async () => {
    const store = createInMemoryNetworkStore();
    const model = strictModel([{ toolCalls: [adds(1, 1)] }, 'Two.', 'Three.', 'Four.']);
    const before = LoopAgent.of('support', { model, system: 'Version 1.', tools: [add] });
    await (await open(LoopAgent.network(before, { store }))).send(says('1 + 1?'));

    // All tools are gone, but the conversation still has calls of one.
    const after = LoopAgent.of('support', { model, system: 'Version 2.' });
    const chat = await open(LoopAgent.network(after, { store }));
    expect((await chat.send(says('And one more?'))).outcome.status).toBe('completed');
    expect(model.requests[2]).toMatchObject({ toolChoice: 'none', tools: [{ name: 'none' }] });

    // From here on nothing changes, and what the model thinks stays of use.
    expect((await chat.send(says('And one more?'))).outcome.status).toBe('completed');
    expect(model.refused).toHaveLength(1);
  });
});

describe('the options', () => {
  test('model, system and tools can go by who asks, sources are asked before every call', async () => {
    const model = strictModel([
      { toolCalls: [{ toolName: 'load' }] },
      { toolCalls: [adds(1, 2)] },
      'Three.',
      'Hi.',
    ]);
    const isLoaded = vi.fn();
    const load = Tool.of({ name: 'load', description: 'Finds tools' })
      .input(S.Struct({}))
      .output(S.String)
      .define(() => {
        isLoaded.mockReturnValue(true);
        return 'found';
      });
    const picked = vi.fn();
    const support = LoopAgent.of('support', {
      model: ({ principal }) => {
        picked(principal?.id);
        return model;
      },
      system: async ({ principal, contextId, conversation }) =>
        `For ${principal?.id} in ${contextId}, ${conversation.segments.length > 0}`,
      tools: ({ principal }) =>
        principal?.id === 'ann' ? [load, () => (isLoaded() ? [add] : [])] : [],
    });
    const chat = await open(LoopAgent.network(support));
    await chat.send(says('Go'), { principalId: 'ann' });

    // Once per turn, whatever they say: the start of a request stays the same.
    expect(picked.mock.calls).toEqual([['ann']]);
    expect(model.requests[0]?.system).toBe('For ann in chat, true');
    expect(model.requests.map(({ tools }) => tools?.map(({ name }) => name))).toEqual([
      ['load'],
      ['load', 'add'],
      ['load', 'add'],
    ]);
    expect(resultsIn(model.requests[2])['call-2']).toEqual({ sum: 3 });

    await chat.send(says('Hi'), { principalId: 'bob', contextId: 'of-bob' });
    expect(model.requests[3]).not.toHaveProperty('tools');
  });

  test('a source next to tools gets the conversation', async () => {
    const model = strictModel(['Hi.']);
    const source = vi.fn(() => []);
    const support = LoopAgent.of('support', { model, tools: [add, source] });
    await (await open(LoopAgent.network(support))).send(says('Hi'));

    expect(source).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: 'user', content: 'Hi' }], contextId: 'chat' }),
    );
  });

  test('a function that throws fails the run with its error', async () => {
    const support = LoopAgent.of('support', {
      model: strictModel([]),
      system: () => {
        throw new Error('no prompt');
      },
    });
    const run = await (await open(LoopAgent.network(support, { logger }))).send(says('Hi'));

    expect(run.outcome).toMatchObject({ payload: { error: { message: 'no prompt' } } });
  });

  test('files behind a URL go to the model only when allowed', async () => {
    const files = [
      { data: 'https://cdn.example/a.png', mediaType: 'image/png', filename: 'a.png' },
      { data: 'http://169.254.169.254/x', mediaType: 'image/png' },
    ];
    const model = scriptedModel(['Nice.', 'Nice.']);
    const strict = await open(LoopAgent.network(LoopAgent.of('support', { model })));
    await strict.send(UserMessage.make({ text: 'Look', files }));
    expect(JSON.stringify(model.requests[0])).not.toContain('://');

    const allowFileUrl = (url: string) => new URL(url).host === 'cdn.example';
    const open_ = await open(LoopAgent.network(LoopAgent.of('support', { model, allowFileUrl })));
    await open_.send(UserMessage.make({ text: 'Look', files }));
    expect(lastMessageOf(model.requests[1])?.content).toEqual([
      { type: 'text', text: 'Look' },
      { type: 'file', ...files[0] },
      { type: 'text', text: '(The file "image/png" was left out.)' },
    ]);
  });
});

describe('what can be seen of a turn', () => {
  test('its usage, and a span for each model call next to those of the tools', async () => {
    const spans: Array<{
      type: string;
      name: string;
      input: unknown;
      output?: unknown;
      error?: Error;
    }> = [];
    const usages: UsageReport[] = [];
    const networkTracer = {
      ...noopNetworkTracer,
      onUsage: async ({ usage }: { usage: UsageReport }) => {
        usages.push(usage);
      },
      onAgentInvokeStart: async (): Promise<RunTraceScope> => ({
        ...noopRunTraceScope(),
        startRun: (type, name, input) => {
          const span: (typeof spans)[number] = { type, name, input };
          spans.push(span);
          return {
            runId: 'span',
            end: async (output, error) => {
              Object.assign(span, { output, error });
            },
          };
        },
      }),
    };
    const model = strictModel([
      { toolCalls: [adds(1, 1)], usage: { inputTokens: 10, outputTokens: 2 } },
      { error: new Error('broken') },
      { text: 'Two.', usage: { inputTokens: 20, outputTokens: 3 } },
    ]);
    const support = LoopAgent.of('support', { model, tools: [add] });
    const chat = await open(LoopAgent.network(support, { networkTracer, logger }));
    const picture = { data: 'iVBORw0='.repeat(100), mediaType: 'image/png' };
    await chat.send(UserMessage.make({ text: '1 + 1?', files: [picture] }));
    const { outcome } = await chat.send(says('And?'));

    expect(usages).toEqual([
      { model: 'scripted', inputTokens: 10, outputTokens: 2 },
      { model: 'scripted', inputTokens: 20, outputTokens: 3 },
    ]);
    expect(outcome.payload.usage).toMatchObject({ totalTokens: 23 });
    expect(spans.map(({ type, name }) => `${type} ${name}`)).toEqual([
      'llm scripted',
      'tool add',
      'llm scripted',
      'llm scripted',
    ]);
    expect(spans[0]).toMatchObject({
      input: { tools: [{ name: 'add' }] },
      output: { finishReason: 'tool-calls', message: { role: 'assistant' }, usage: usages[0] },
    });
    expect(spans[2]?.error?.message).toBe('broken');
    // A picture is in every request after it; a trace does not need it each time.
    expect(JSON.stringify(spans[0]?.input)).not.toContain(picture.data);
    expect(JSON.stringify(spans[0]?.input)).toContain('(800 characters)');
  });
});

describe('several runs', () => {
  test('of one conversation at the same time each do their own work', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = Tool.of({ name: 'slow', description: 'Waits' })
      .input(S.Struct({}))
      .output(S.String)
      .define(async () => {
        await released;
        return 'slow result';
      });
    const model = strictModel([
      { toolCalls: [{ toolName: 'slow' }] },
      'Second.',
      'First.',
      'Third.',
    ]);
    const support = LoopAgent.of('support', { model, tools: [slow] });
    const chat = await open(LoopAgent.network(support, { whenBusy: 'parallel' }));

    const first = chat.start(says('One'));
    await vi.waitFor(() => expect(chat.calls()['call-1']).toBeDefined());
    const second = await chat.send(says('Two'));
    expect(second.of(AssistantMessage)).toMatchObject([{ text: 'Second.' }]);
    expect(second.of(ToolStarted)).toEqual([]);
    release();
    expect((await first.ended).of(AssistantMessage)).toMatchObject([{ text: 'First.' }]);

    expect((await chat.send(says('Three'))).outcome.status).toBe('completed');
  });

  test('of one conversation run each call once, although the provider gives all the same id', async () => {
    const ran: number[] = [];
    let bothAsked = () => {};
    const both = new Promise<void>((resolve) => {
      bothAsked = resolve;
    });
    const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
      .input(S.Struct({ order: S.Number }))
      .output(S.String)
      .define(({ input }) => {
        ran.push(input.order);
        return `Refunded order ${input.order}`;
      });
    let asked = 0;
    const model: ChatModel = {
      id: 'counts-anew',
      async *stream({ messages }) {
        const last = JSON.stringify(messages[messages.length - 1]);
        // Of two messages in a row, the second is the one to answer.
        const order = Number([...last.matchAll(/Refund order (\d+)/g)].pop()?.[1]);
        asked += 1;
        if (asked === 2) bothAsked();
        await both;
        if (order) {
          const toolCallId = 'functions.refund:0';
          yield { type: 'tool-call', toolCallId, toolName: 'refund', input: { order } };
        } else {
          yield { type: 'text-delta', text: last };
        }
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const support = LoopAgent.of('support', { model, tools: [refund] });
    const chat = await open(LoopAgent.network(support, { whenBusy: 'parallel' }));
    const runs = await Promise.all([1, 2].map((order) => chat.send(says(`Refund order ${order}`))));

    expect(ran.sort()).toEqual([1, 2]);
    for (const [index, run] of runs.entries()) {
      expect(run.of(AssistantMessage)[0]?.text).toContain(`Refunded order ${index + 1}`);
    }
  });

  test('a decision that decides nothing ends its run at once', async () => {
    const chat = await open(LoopAgent.network(LoopAgent.of('support', { model: strictModel([]) })));
    const run = await chat.send(ApprovalDecided.make({ toolCallId: 'nobody', approved: true }));

    expect(run.outcome.status).toBe('completed');
    expect(run.events.map(({ name }) => name)).toEqual([
      'chat.approval-decided',
      'm4trix:run.completed',
    ]);
  });
});

test('works in a network of your own', async () => {
  const support = LoopAgent.of('support', { model: strictModel(['Hi.']) });
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent, endsOn }) => {
      registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
      endsOn(AssistantMessage);
    },
    { logger },
  );

  expect((await (await open(network)).send(says('Hi'))).of(AssistantMessage)).toHaveLength(1);
});
