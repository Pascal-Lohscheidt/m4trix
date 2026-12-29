import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import type { ModelScript, ScriptedTurn } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork, type RegistrableAgent } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { ConfiguredChannel } from '../agent-network/channel.js';
import { childContextPrefix } from '../agent-network/child-context.js';
import type { Envelope } from '../agent-network/envelope.js';
import { type ChildStartedPayload, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import {
  type AgentNetworkStore,
  principalNamespace,
} from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import type { ChatToolPart } from '../chat/chat-message.js';
import { chatMessages } from '../chat/chat-messages.js';
import { Conversation } from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  TextDelta,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { DependencyLayer } from '../dependency-layer.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { type CodeSandboxOptions, codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentOptions, LoopAgentTools } from './options.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';
import { type SubAgentTool, subAgentTool } from './sub-agent-tool.js';
import { outputOf } from './typed-answer.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const warn = vi.fn();
const logged = vi.fn();
const quiet = { logger: { warn, error: logged } };
afterEach(() => logged.mockClear());

/** A promise to wait for, and what resolves it. */
const gate = <T>() => {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** What the parent says: it hands out `tasks`, then answers with what came back. */
const handsOut =
  (...tasks: Array<readonly [toolName: string, task: string]>) =>
  ({ messages }: ModelRequest): ScriptedTurn => {
    const last = messages[messages.length - 1];
    if (last?.role === 'tool') {
      return { text: last.content.map(({ output }) => JSON.stringify(output)).join(' ') };
    }
    return {
      toolCalls: tasks.map(([toolName, task], index) => ({
        toolName,
        input: { task },
        toolCallId: `t${index + 1}`,
      })),
    };
  };

const look = Tool.of({ name: 'look', description: 'Looks something up' })
  .input(S.Struct({ word: S.String }))
  .output(S.String)
  .define(({ input }) => `All about ${input.word}`);
const looksUp = (word: string, more: Partial<ScriptedTurn & object> = {}) => ({
  text: `Looking up ${word}.`,
  toolCalls: [{ toolName: 'look', input: { word } }],
  ...more,
});

const description = 'Looks into a question';

type Tools = Exclude<LoopAgentOptions<never, LoopAgentTools>['tools'], undefined>;

const supportWith = (model: ModelScript, tools: Tools) =>
  LoopAgent.of('support', { model: strictModel(model), tools, retry: false });
const chatWith = (model: ModelScript, ...tools: LoopAgentTools) =>
  open(LoopAgent.network(supportWith(model, tools), quiet));

describe('a sub-agent', () => {
  test('works on its task in a run and a conversation of its own; its answer is the result', async () => {
    const parent = strictModel(handsOut(['research', 'Whales?']));
    const child = strictModel([looksUp('whales'), 'They are mammals.']);
    const system = 'You research.';
    const research = subAgentTool('research', { description, model: child, system, tools: [look] });
    const support = LoopAgent.of('support', {
      model: parent,
      system: 'Be kind.',
      tools: [research],
    });
    const network = LoopAgent.network(support, quiet);
    const chat = await open(network);
    const run = await chat.send(says('What about whales?'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: '"They are mammals."' }]);
    expect(run.of(ToolFinished)).toMatchObject([
      { toolName: 'research', output: 'They are mammals.' },
    ]);
    // It knows its task, and nothing of the chat.
    expect(child.requests).toHaveLength(2);
    expect(child.requests[0]).toMatchObject({
      system,
      messages: [{ role: 'user', content: 'Whales?' }],
    });
    // The model has one tool, and knows that it has to say it all.
    expect(parent.requests[0]?.tools).toMatchObject([
      {
        name: 'research',
        description: expect.stringMatching(/^Looks into a question\n\n.*knows nothing of this/),
        parameters: { properties: { task: { type: 'string' } }, required: ['task'] },
      },
    ]);
    expect(network.validate()).toEqual({ errors: [], warnings: [] });
    expect(warn).not.toHaveBeenCalled();
  });

  test('is one of several that work at the same time', async () => {
    let arrived = 0;
    const all = gate<void>();
    const child = strictModel(({ messages }) => {
      arrived += 1;
      if (arrived === 3) all.resolve();
      return { text: `About ${messages[0]?.content}`, waitFor: all.promise };
    });
    const tasks = ['cats', 'dogs', 'emus'].map((task) => ['research', task] as const);
    const chat = await chatWith(
      handsOut(...tasks),
      subAgentTool('research', { description, model: child }),
    );
    const run = await chat.send(says('Go'));

    expect(run.of(AssistantMessage)[0]?.text).toBe('"About cats" "About dogs" "About emus"');
  });

  test('has its task to itself: no other loop agent gets it, nor does it get their messages', async () => {
    const child = strictModel(() => 'Mammals.');
    const bystander = strictModel(() => ({ text: 'Me too', waitFor: new Promise(() => {}) }));
    const support = supportWith(handsOut(['research', 'Whales?']), [
      subAgentTool('research', { description, model: child }),
    ]);
    const others = [
      LoopAgent.of('other', { model: bystander, retry: false }),
      ...(subAgentTool('critic', { description, model: bystander }).agents ?? []),
    ];
    const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
      for (const agent of [support, ...others]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
      endsOn(AssistantMessage);
    }, quiet);
    const chat = await open(network);
    const run = await chat.send(says('What about whales?'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: '"Mammals."' }]);
    // Only the user has asked another one, and not the critic.
    expect(bystander.requests.map(({ messages }) => messages)).toEqual([
      [{ role: 'user', content: 'What about whales?' }],
    ]);
    expect(child.requests.map(({ messages }) => messages)).toEqual([
      [{ role: 'user', content: 'Whales?' }],
    ]);
  });

  test('may have sub-agents, also some that others have too', async () => {
    const inner = subAgentTool('inner', { description, model: strictModel(() => 'Deep.') });
    const model = strictModel(handsOut(['inner', 'Dig']));
    const outer = subAgentTool('outer', { description, model, tools: [inner] });
    const support = supportWith(handsOut(['outer', 'Dig'], ['inner', 'Dig too']), [outer, inner]);
    const network = LoopAgent.network(support, quiet);

    expect([...network.getAgentRegistrations().keys()]).toEqual(['support', 'outer', 'inner']);
    const run = await (await open(network)).send(says('Go'));
    expect(run.of(AssistantMessage)[0]?.text).toBe('"\\"Deep.\\"" "Deep."');
  });

  test('answers with a value when it has an output schema', async () => {
    const Order = S.Struct({ id: S.String, at: S.Date });
    const answer = {
      toolName: ANSWER_TOOL_NAME,
      input: { id: '7', at: '2026-12-28T00:00:00.000Z' },
    };
    const find = subAgentTool('find', {
      description,
      model: strictModel([{ toolCalls: [answer] }]),
      output: Order,
    });
    const chat = await chatWith(handsOut(['find', 'The last one']), find);
    const run = await chat.send(says('Which order?'));

    expect(run.of(ToolFinished)).toMatchObject([{ output: answer.input }]);
    const value = outputOf(find, chat.calls().t1 as ChatToolPart);
    expect(value).toEqual({ id: '7', at: new Date(answer.input.at) });
    expectTypeOf(value).toEqualTypeOf<{ readonly id: string; readonly at: Date } | undefined>();
  });

  test('counts towards the usage and the budget of the run that has it', async () => {
    const usage = { inputTokens: 100, outputTokens: 10 };
    const research = () =>
      subAgentTool('research', { description, model: strictModel([{ text: 'Done.', usage }]) });
    const parent = handsOut(['research', 'Dig']);
    const chat = await chatWith(
      (request) => ({ ...(parent(request) as object), usage }),
      research(),
    );
    const run = await chat.send(says('Go'));
    expect(run.outcome.payload).toMatchObject({ usage: { inputTokens: 300, outputTokens: 30 } });

    const support = supportWith(
      (request) => ({ ...(parent(request) as object), usage }),
      [research()],
    );
    const poor = await open(LoopAgent.network(support, { ...quiet, maxTokens: 200 }));
    expect((await poor.send(says('Go'))).outcome).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'limit-exceeded', limit: 'tokens' } },
    });
  });

  test('works in two chats at the same time, for whoever asks there', async () => {
    const both = gate<void>();
    const seen: unknown[] = [];
    const child = strictModel(({ messages }) => {
      if (messages.length > 1) return `Done with ${messages[0]?.content}`;
      return looksUp(String(messages[0]?.content));
    });
    const wait = Tool.of({ name: 'look', description: 'Looks something up' })
      .input(S.Struct({ word: S.String }))
      .output(S.String)
      .define(async ({ input, principal }) => {
        seen.push([input.word, principal?.id]);
        if (seen.length === 2) both.resolve();
        await both.promise;
        return 'found';
      });
    const research = subAgentTool('research', { description, model: child, tools: [wait] });
    const chat = await chatWith(({ messages }) => {
      const [first] = messages;
      return handsOut(['research', String(first?.content)])({ messages });
    }, research);
    const runs = await Promise.all(
      ['ann', 'bob'].map((id) =>
        chat.send(says(`the one of ${id}`), { contextId: 'same', principalId: id }),
      ),
    );

    expect(runs.map((run) => run.of(AssistantMessage)[0]?.text)).toEqual([
      '"Done with the one of ann"',
      '"Done with the one of bob"',
    ]);
    expect(seen.sort()).toEqual([
      ['the one of ann', 'ann'],
      ['the one of bob', 'bob'],
    ]);
  });
});

test('sub-agents at work keep their conversations, however full the store is', async () => {
  // Each looks up three words, one step after the other, and then has them all.
  const child = strictModel(({ messages }) => {
    const results = messages.filter(({ role }) => role === 'tool').length;
    return results < 3 ? looksUp(`word ${results}`) : `${messages[0]?.content}: ${results} words`;
  });
  const research = subAgentTool('research', { description, model: child, tools: [look] });
  const support = LoopAgent.of('support', {
    model: strictModel((request) =>
      request.messages[0]?.content === 'Hi'
        ? 'Hello.'
        : handsOut(['research', 'A'], ['research', 'B'], ['research', 'C'])(request),
    ),
    tools: [research],
    retry: false,
  });
  const store = createInMemoryNetworkStore({ maxContexts: 5 });
  const chat = await open(LoopAgent.network(support, { ...quiet, store }));
  for (let i = 0; i < 5; i++) await chat.send(says('Hi'), { contextId: `chat-${i}` });
  const run = await chat.send(says('Go'));

  expect(run.of(AssistantMessage)).toMatchObject([
    { text: '"A: 3 words" "B: 3 words" "C: 3 words"' },
  ]);
  expect(child.requests).toHaveLength(12);
  expect(warn).not.toHaveBeenCalled();
});

test('what sub-agents read and said is deleted with the chat', async () => {
  const inner = subAgentTool('inner', { description, model: strictModel(() => 'Deep.') });
  const model = strictModel(handsOut(['inner', 'Dig']));
  const outer = subAgentTool('outer', { description, model, tools: [inner] });
  const store = createInMemoryNetworkStore();
  const support = supportWith(handsOut(['outer', 'Dig'], ['outer', 'Dig']), [outer]);
  const chat = await open(LoopAgent.network(support, { ...quiet, store }));
  const { inChildren } = await chat.send(says('Go'));
  const left = async () => {
    const chats = ['chat', ...new Set(inChildren.map(({ meta }) => meta.contextId))];
    const kept = await Promise.all(
      chats.map(async (contextId) => {
        const key = { namespace: principalNamespace(), contextId };
        return (await store.readContext(key)).events.length > 0;
      }),
    );
    return kept.filter(Boolean).length;
  };

  // The chat, that of each call, and that of the call in each of them.
  expect(await left()).toBe(5);
  await store.deleteContext?.({ namespace: principalNamespace(), contextId: 'chat' });
  expect(await left()).toBe(0);
});

describe('a sub-agent that does not get to its answer', () => {
  /** The result that the model gets. */
  const resultOf = async (options: Omit<Parameters<typeof subAgentTool>[1], 'description'>) => {
    const parent = strictModel(handsOut(['research', 'Whales?']));
    const research = subAgentTool('research', { description, retry: false, ...options });
    const chat = await open(
      LoopAgent.network(LoopAgent.of('support', { model: parent, tools: [research] }), quiet),
    );
    const run = await chat.send(says('Go'));
    expect(run.outcome.status).toBe('completed');
    const [result] = run.of(ToolFinished);
    expect(resultsIn(parent.requests[1]).t1).toBe(result?.output);
    return result;
  };

  test.each([
    ['after 2 steps', { maxSteps: 2 }, [looksUp('a'), { text: 'So far: a.' }]],
    [
      'because its answer got too long',
      {},
      [looksUp('a'), { text: 'It is', finishReason: 'length' }],
    ],
    [
      'because its model declined to go on',
      {},
      [looksUp('a'), { text: 'No more', finishReason: 'content-filter' }],
    ],
  ] as const)('gives what it had when it stopped %s', async (reason, options, turns) => {
    const model = strictModel(turns as ReadonlyArray<ScriptedTurn>);
    const last = turns[1].text;

    expect(await resultOf({ model, tools: [look], ...options })).toEqual({
      toolCallId: expect.any(String),
      toolName: 'research',
      output: `It stopped ${reason}; this is what it had: ${last}`,
    });
    expect(logged).not.toHaveBeenCalled();
  });

  test.each([
    ['tokens', { maxTokens: 200 }, 'after it had used up its 200 tokens'],
    ['costs', { maxCostUsd: 0.5 }, 'after it had used up its 0.5 USD'],
    ['events', { maxEvents: 5 }, 'because it did too much'],
  ])('gives what it had said when it was over its limit of %s', async (_, limits, reason) => {
    const usage = { inputTokens: 150, outputTokens: 0, costUsd: 0.3 };
    const model = strictModel(['a', 'b', 'c'].map((word) => looksUp(word, { usage })));

    expect(await resultOf({ model, tools: [look], ...limits })).toMatchObject({
      isError: true,
      output: `It stopped ${reason}; this is what it had: Looking up a.\n\nLooking up b.`,
    });
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.any(Error),
      expect.objectContaining({ kind: 'limit-exceeded' }),
    );
  });

  test('says so when a tool of it ends its run', async () => {
    const leave = Tool.of({ name: 'leave', description: 'Ends it' })
      .input(S.Struct({}))
      .output(S.String)
      .define(({ complete }) => {
        complete();
        return 'gone';
      });
    const model = strictModel([{ text: 'Bye.', toolCalls: [{ toolName: 'leave' }] }]);

    expect(await resultOf({ model, tools: [leave] })).toMatchObject({
      isError: true,
      output: 'It stopped without an answer; this is what it had: Bye.',
    });
  });

  test.each([
    ['', 'It stopped because it was cancelled, without an answer'],
    [
      'They are',
      'It stopped because it was cancelled; this is what it had: Looking up whales.\n\nThey are',
    ],
  ])('says so when it alone was cancelled, with what it was saying (%j)', async (text, output) => {
    const isAtIt = gate<void>();
    const child = strictModel([
      ...(text === '' ? [] : [looksUp('whales')]),
      {
        text,
        get waitFor() {
          isAtIt.resolve();
          return new Promise(() => {});
        },
      },
    ]);
    const support = LoopAgent.of('support', {
      model: strictModel(handsOut(['research', 'Dig'])),
      tools: [subAgentTool('research', { description, model: child, tools: [look] })],
    });
    const app = await LoopAgent.network(support, quiet).start();
    const run = await app.start(says('Go'), { contextId: 'chat' });
    let research: Partial<ChildStartedPayload> = {};
    const inResearch: string[] = [];
    void isAtIt.promise.then(() => app.cancel(research.runId as string));
    for await (const { name, payload, meta } of run.events({ children: true })) {
      if (name === RunLifecycleEvent.childStarted) research = payload as ChildStartedPayload;
      if (meta.runId === research.runId) inResearch.push(name);
    }

    expect(chatMessages(await app.fold(Conversation, { contextId: 'chat' }))[1]).toMatchObject({
      status: 'done',
      parts: [{ state: 'failed', output }, { type: 'text' }],
    });
    // It is in the conversation of the sub-agent, too.
    expect(inResearch.includes(AssistantMessage.name)).toBe(text !== '');
    await app.stop();
    expect(logged).not.toHaveBeenCalled();
  });

  test('says so when it took too long', async () => {
    const hangs = { text: 'Never.', waitFor: new Promise(() => {}) };

    expect(await resultOf({ model: strictModel([hangs]), maxDuration: 20 })).toMatchObject({
      isError: true,
      output: 'It stopped because it took too long, without an answer',
    });
  });

  test('says that there was an error, not which one: everybody in the chat can read it', async () => {
    const error = Object.assign(new Error('Unknown key sk-123'), { status: 401 });
    const result = await resultOf({ model: strictModel([looksUp('a'), { error }]), tools: [look] });

    expect(result).toMatchObject({
      isError: true,
      output: 'It stopped because of an error; this is what it had: ' + 'Looking up a.',
    });
    // Which one it was is in the log.
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^\[m4trix\] run \S+ failed \(agent-error\) in agent "research":$/),
      error,
      {
        runId: expect.any(String),
        contextId: expect.stringContaining(`${childContextPrefix('chat')}${result?.toolCallId}/`),
        agentId: 'research',
        kind: 'agent-error',
      },
    );
  });

  test('says so at once in a network that goes on after errors', async () => {
    const research = subAgentTool('research', {
      description,
      model: strictModel(() => ({ error: new Error('down') })),
      retry: false,
    });
    const support = supportWith(handsOut(['research', 'Whales?']), [research]);
    const options = { ...quiet, onAgentError: 'continue', idleTimeout: '1 hour' } as const;
    const chat = await open(LoopAgent.network(support, options));
    const run = await chat.send(says('Go'));

    expect(run.of(ToolFinished)).toMatchObject([
      { isError: true, output: 'It stopped because of an error, without an answer' },
    ]);
    expect(run.outcome.status).toBe('completed');
    expect(logged).toHaveBeenCalledTimes(1);
  });

  test('has no value where it should have had one', async () => {
    const output = S.Struct({ id: S.String });
    const model = strictModel([{ text: 'I think', finishReason: 'content-filter' }]);

    expect(await resultOf({ model, output })).toMatchObject({
      isError: true,
      output: 'It stopped because its model declined to go on; this is what ' + 'it had: I think',
    });
  });

  test('says so when it had nothing to say', async () => {
    expect(await resultOf({ model: strictModel(['']) })).toMatchObject({
      isError: true,
      output: 'It stopped without an answer',
    });
  });

  test('ends with the turn that is cancelled, and the chat goes on', async () => {
    const isWorking = gate<AbortSignal>();
    const hang = Tool.of({ name: 'hang', description: 'Takes forever' })
      .input(S.Struct({}))
      .output(S.String)
      .define(({ signal }) => {
        isWorking.resolve(signal);
        return new Promise(() => {});
      });
    const child = strictModel([{ toolCalls: [{ toolName: 'hang' }] }, 'Back again.']);
    const parent = strictModel([
      { toolCalls: [{ toolName: 'research', input: { task: 'Dig' }, toolCallId: 't1' }] },
      { toolCalls: [{ toolName: 'research', input: { task: 'Dig again' }, toolCallId: 't2' }] },
      'Fine.',
    ]);
    const research = subAgentTool('research', { description, model: child, tools: [hang] });
    const support = LoopAgent.of('support', { model: parent, tools: [research] });
    const chat = await open(LoopAgent.network(support, quiet));

    const first = chat.start(says('Go'));
    const signal = await isWorking.promise;
    const askedAt = performance.now();
    await first.cancel();
    expect(performance.now() - askedAt).toBeLessThan(1_000);
    expect((await first.ended).outcome.status).toBe('cancelled');
    expect(signal.aborted).toBe(true);
    expect(chat.calls().t1).toMatchObject({ state: 'outcome-unknown' });

    const second = await chat.send(says('Once more'));
    expect(second.of(AssistantMessage)).toMatchObject([{ text: 'Fine.' }]);
    expect(resultsIn(parent.requests[2])).toEqual({
      t1: expect.stringMatching(/interrupted/),
      t2: 'Back again.',
    });
    // Its second task is a new conversation.
    expect(child.requests[1]?.messages).toMatchObject([{ content: 'Dig again' }]);
  });
});

test('the chat goes on where its process ended, whatever had happened by then', async () => {
  const network = (store: AgentNetworkStore) => {
    const answers = strictModel(({ messages }) =>
      messages[messages.length - 1]?.role === 'tool' ? 'Found it.' : looksUp('whales'),
    );
    const inner = subAgentTool('inner', { description, model: answers, tools: [look] });
    const parent = strictModel(handsOut(['outer', 'Dig'], ['inner', 'Dig']));
    const child = strictModel(handsOut(['inner', 'Dig deeper']));
    const outer = subAgentTool('outer', { description, model: child, tools: [inner] });
    const support = LoopAgent.of('support', { model: parent, tools: [outer, inner] });
    return { parent, child, answers, network: LoopAgent.network(support, { ...quiet, store }) };
  };
  const log: Array<Parameters<AgentNetworkStore['append']>> = [];
  const memory = createInMemoryNetworkStore();
  const recording: AgentNetworkStore = {
    append: async (key, event) => {
      log.push([key, event]);
      await memory.append(key, event);
    },
    readRun: memory.readRun.bind(memory),
    readContext: memory.readContext.bind(memory),
  };
  await (await open(network(recording).network)).send(says('Go'));
  expect(log.length).toBeGreaterThan(20);

  for (let cut = 0; cut <= log.length; cut++) {
    const store = createInMemoryNetworkStore();
    for (const entry of log.slice(0, cut)) await store.append(...entry);
    const after = network(store);
    const chat = await open(after.network);
    // Another run than the one that was cut off.
    const run = await chat.send(says('And now?'), { runId: 'after' });

    expect(run.of(AssistantMessage)).toMatchObject([{ text: '"\\"Found it.\\"" "Found it."' }]);
    for (const { refused } of [after.parent, after.child, after.answers]) {
      expect(refused).toEqual([]);
    }
    // Every task is done anew, in a conversation that knows nothing of the one that was cut off.
    expect(after.child.requests[0]?.messages).toEqual([{ role: 'user', content: 'Dig' }]);
    const page = JSON.stringify(chatMessages(await chat.stored()));
    expect(page).not.toMatch(/"running"|Looking up whales/);
  }
});

describe('on the page', () => {
  test('its call has what it says and does, while it does it', async () => {
    const goesOn = gate<void>();
    const child = strictModel([
      looksUp('whales'),
      { text: ['They ', 'are mammals.'], waitFor: goesOn.promise },
    ]);
    const chat = await chatWith(
      handsOut(['research', 'Whales?']),
      subAgentTool('research', { description, model: child, tools: [look] }),
    );
    const run = chat.start(says('Go'));
    await vi.waitFor(() =>
      expect(chat.calls().t1).toMatchObject({
        state: 'running',
        input: { task: 'Whales?' },
        messages: [
          {
            status: 'running',
            parts: [
              { type: 'text', text: 'Looking up whales.' },
              { type: 'tool-call', toolName: 'look', state: 'done', output: 'All about whales' },
              { type: 'text', text: 'They are mammals.', streaming: true },
            ],
          },
        ],
      }),
    );
    goesOn.resolve();
    await run.ended;

    expect(chat.calls().t1).toMatchObject({
      state: 'done',
      messages: [{ status: 'done', parts: [{}, {}, { text: 'They are mammals.' }] }],
    });
    expect(chat.messages()).toHaveLength(2);
    expect(JSON.stringify(await chat.stored())).not.toContain('Looking up whales.');
  });

  test('nothing is left running in the call of a turn that failed', async () => {
    const digs = strictModel([{ text: 'Digging', waitFor: new Promise(() => {}) }]);
    const usage = { inputTokens: 900, outputTokens: 0 };
    const isDigging = gate<void>();
    const chat = await open(
      LoopAgent.network(
        supportWith(handsOut(['dig', 'Dig'], ['spend', 'Spend']), [
          subAgentTool('dig', { description, model: digs }),
          subAgentTool('spend', {
            description,
            model: strictModel([{ text: 'Spent', usage, waitFor: isDigging.promise }]),
          }),
        ]),
        { ...quiet, maxTokens: 500 },
      ),
    );
    const run = chat.start(says('Go'));
    await vi.waitFor(() => expect(chat.calls().t1?.messages).toHaveLength(1));
    isDigging.resolve();

    expect((await run.ended).outcome).toMatchObject({ status: 'failed' });
    expect(chat.messages()[1]).toMatchObject({ status: 'failed' });
    expect(chat.calls().t1).toMatchObject({ state: 'outcome-unknown' });
    expect(JSON.stringify(chat.messages())).not.toMatch(/"running"|"streaming"/);
  });

  test('nothing is left running in the call of a turn that was cancelled', async () => {
    const begun = gate<void>();
    const forever = new Promise(() => {});
    const inner = subAgentTool('inner', {
      description,
      model: strictModel([{ text: 'Digging', waitFor: forever }]),
    });
    const hang = Tool.of({ name: 'hang', description: 'Takes forever' })
      .input(S.Struct({}))
      .output(S.String)
      .define(() => {
        begun.resolve();
        return new Promise(() => {});
      });
    const calls = [
      { toolName: 'inner', input: { task: 'Dig' } },
      { toolName: 'hang', input: {} },
    ];
    const outer = subAgentTool('outer', {
      description,
      model: strictModel([{ toolCalls: calls }]),
      tools: [inner, hang],
    });
    const chat = await chatWith(handsOut(['outer', 'Dig']), outer);
    const run = chat.start(says('Go'));
    await begun.promise;
    await vi.waitFor(() => expect(JSON.stringify(chat.messages())).toContain('Digging'));
    await run.cancel();
    await run.ended;

    expect(chat.calls().t1?.state).toBe('outcome-unknown');
    expect(JSON.stringify(chat.messages())).not.toMatch(/"running"|"streaming"/);
  });
});

describe('to a client', () => {
  /** What a client gets of a turn that `agents` do. */
  const streamed = async (
    agents: ReadonlyArray<{ agent: RegistrableAgent; isPublic: boolean }>,
    only: Parameters<ConfiguredChannel['events']>[0] = [],
  ) => {
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
        const client = createChannel('client').events(only).proxy(proxy.sse());
        for (const { agent, isPublic } of agents) {
          const binding = registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
          if (isPublic) binding.publishTo(client);
        }
        endsOn(AssistantMessage);
      },
      quiet,
    );
    const api = network.expose(registerSSEStream({ triggerEvents: [UserMessage], children: true }));
    const request = new Request('http://test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Go' }),
    });
    const events: Array<Pick<Envelope, 'name' | 'payload'>> = [];
    await api.createStream({ request }, async (stream) => {
      for await (const { name, payload } of stream) events.push({ name, payload });
    });
    return events;
  };

  test('an agent that has one says no more than before', async () => {
    const research = subAgentTool('research', { description, model: strictModel([]) });
    const namesWith = async (...tools: LoopAgentTools) => {
      const agent = supportWith([looksUp('whales'), 'Mammals.'], tools);
      const events = await streamed([{ agent, isPublic: true }], [TextDelta, AssistantMessage]);
      return [...new Set(events.map(({ name }) => name))];
    };

    const alone = await namesWith(look);
    expect(alone).toEqual([TextDelta.name, AssistantMessage.name, RunLifecycleEvent.completed]);
    expect(await namesWith(look, research)).toEqual(alone);
  });

  test('it says nothing when it works for an agent that says nothing there', async () => {
    const research = subAgentTool('research', { description, model: strictModel(['A secret.']) });
    const handsOutWork = strictModel(handsOut(['research', 'Dig']));
    const thinks = strictModel([{ text: '', waitFor: new Promise(() => {}) }]);
    const events = await streamed([
      { agent: LoopAgent.of('front', { model: thinks, tools: [research] }), isPublic: true },
      { agent: LoopAgent.of('clerk', { model: handsOutWork, tools: [research] }), isPublic: false },
    ]);

    // That it began and ended is for everybody.
    expect(events.map(({ name }) => name)).toContain(RunLifecycleEvent.childEnded);
    expect(JSON.stringify(events)).not.toContain('A secret.');
  });
});

describe('approvals', () => {
  const refunded = vi.fn();
  const refund = Tool.of({ name: 'refund', description: 'Pays money back' })
    .input(S.Struct({ amount: S.Number }))
    .output(S.String)
    .needsApproval()
    .define(({ input }) => refunded(input.amount));
  const cannot =
    'Tool "refund" did not run: a person has to approve it, and nobody can be asked here. Go on ' +
    'without it, and say in your answer what is left to do.';

  test('cannot be asked for inside a sub-agent, which goes on without', async () => {
    const child = strictModel([
      { toolCalls: [{ toolName: 'refund', input: { amount: 5 }, toolCallId: 'r' }] },
      'Somebody has to pay back 5.',
    ]);
    const chat = await chatWith(
      handsOut(['clerk', 'Pay back 5']),
      subAgentTool('clerk', { description, model: child, tools: [refund] }),
    );
    const run = await chat.send(says('Go'));

    expect(resultsIn(child.requests[1])).toEqual({ r: cannot });
    expect(run.of(AssistantMessage)).toMatchObject([{ text: '"Somebody has to pay back 5."' }]);
    expect(run.of(ApprovalRequested)).toEqual([]);
    expect(refunded).not.toHaveBeenCalled();
  });

  test('cannot be asked for by its hooks and its code either', async () => {
    const child = strictModel([
      { toolCalls: [{ toolName: 'look', input: { word: 'a' }, toolCallId: 'l' }] },
      { toolCalls: [{ toolName: 'run_code', input: { code: '' }, toolCallId: 'c' }] },
      'Done.',
    ]);
    const run = (_: string, { call }: CodeSandboxOptions) =>
      call('refund', { amount: 5 }).catch((error: Error) => error.message);
    const clerk = subAgentTool('clerk', {
      description,
      model: child,
      tools: [look, codeTool({ tools: [refund], run })],
      beforeTool: ({ toolName }) =>
        toolName === 'look' ? { needsApproval: 'Really?' } : undefined,
    });
    await (await chatWith(handsOut(['clerk', 'Pay']), clerk)).send(says('Go'));

    expect(resultsIn(child.requests[2])).toEqual({
      l: cannot.replace('refund', 'look'),
      c: cannot,
    });
  });

  test.each([
    ['always', true],
    ['for some tasks', ({ task }: { task: string }) => task.includes('money')],
  ])('can be asked for before a sub-agent begins: %s', async (_name, needsApproval) => {
    const child = strictModel(['Done.']);
    const clerk = subAgentTool('clerk', {
      description,
      model: child,
      needsApproval,
    });
    expectTypeOf(clerk).toEqualTypeOf<SubAgentTool>();
    const chat = await chatWith(handsOut(['clerk', 'Send money']), clerk);
    const asked = await chat.send(says('Go'));

    expect(asked.of(ApprovalRequested)).toMatchObject([
      { calls: [{ toolName: 'clerk', input: { task: 'Send money' } }] },
    ]);
    expect(child.requests).toHaveLength(0);
    const run = await chat.send(
      ApprovalDecided.make({ toolCallId: chat.idOf('t1'), approved: true }),
    );
    expect(run.of(AssistantMessage)).toMatchObject([{ text: '"Done."' }]);
  });
});

describe('a sub-agent is known', () => {
  const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
  const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
  const research = () => subAgentTool('research', { description, model: strictModel(['Found.']) });

  test('behind toolSearch and codeTool, when their tools are a list', async () => {
    const passes = { name: 'research', input: { task: 'Dig' } };
    const found = await chatWith(
      [{ toolCalls: [{ toolName: 'call_tool', input: passes, toolCallId: 't1' }] }, 'Done.'],
      toolSearch({ tools: [research()] }),
    );
    await found.send(says('Go'));
    expect(found.calls().t1).toMatchObject({ toolName: 'research', output: 'Found.' });

    const run = (_: string, { call }: CodeSandboxOptions) => call('research', { task: 'Dig' });
    const coded = await chatWith(
      [{ toolCalls: [{ toolName: 'run_code', input: { code: '' }, toolCallId: 't1' }] }, 'Done.'],
      codeTool({ tools: [research()], run }),
    );
    await coded.send(says('Go'));
    expect(coded.calls().t1).toMatchObject({ toolName: 'run_code', output: 'Found.' });
  });

  test('not when a function returns it, which the error says', async () => {
    const support = supportWith(['Never.'], () => [research()]);
    const chat = await open(LoopAgent.network(support, quiet));

    expect((await chat.send(says('Go'))).outcome).toMatchObject({
      status: 'failed',
      error: {
        message: expect.stringContaining('brings the agent "research", which this network'),
      },
    });
  });

  test('to a network of your own, and to an agent you wrote yourself', async () => {
    const writer = Agent.of('writer')
      .listensTo([Question])
      .emits([Answer])
      .tools([research()])
      .logic(async ({ emit, tools, triggerEvent }) => {
        const [tool] = tools.toTools();
        emit(
          Answer.make({ text: String(await tool?.execute({ task: triggerEvent.payload.text })) }),
        );
      });
    const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
      const client = createChannel('client').events([Answer]).proxy(proxy.sse());
      registerAgent(writer).subscribe(mainChannel).publishTo(client);
    }, quiet);

    expect(network.validate()).toEqual({ errors: [], warnings: [] });
    const app = await network.start();
    expect(await app.run(Question.make({ text: 'Dig' }), { until: Answer })).toEqual({
      text: 'Found.',
    });
    await app.stop();
  });

  test('with its layers, which the network asks for', async () => {
    const Books = DependencyLayer.of({ name: 'Books' }).define<{ find(word: string): string }>();
    const find = Tool.of({ name: 'find', description: 'Finds a book' })
      .dependsOn(Books)
      .input(S.Struct({ word: S.String }))
      .output(S.String)
      .define(({ input, layers }) => layers.Books.find(input.word));
    const calls = [{ toolName: 'find', input: { word: 'whales' }, toolCallId: 'f' }];
    const child = strictModel([{ toolCalls: calls }, 'Read it.']);
    const librarian = subAgentTool('librarian', { description, model: child, tools: [find] });
    const model = strictModel(handsOut(['librarian', 'Whales']));
    const network = LoopAgent.network(LoopAgent.of('support', { model, tools: [librarian] }));
    expectTypeOf(network).toEqualTypeOf<AgentNetwork<typeof Books>>();
    // Also written into the list, it asks for what it needs and for nothing else.
    const plain = LoopAgent.of('support', {
      model,
      tools: [subAgentTool('finder', { description, model: child })],
    });
    expectTypeOf(plain).toEqualTypeOf<LoopAgent>();
    const withBooks = LoopAgent.of('support', {
      model,
      tools: [subAgentTool('finder', { description, model: child, tools: [find] })],
    });
    expectTypeOf(withBooks).toEqualTypeOf<LoopAgent<typeof Books>>();
    // @ts-expect-error the layer of its tool is missing
    await expect(network.start()).rejects.toThrow('Books');

    const layers = { Books: Books.make({ find: (word) => `Moby Dick, on ${word}` }) };
    const chat = await open(network, layers);
    await chat.send(says('Go'));
    expect(resultsIn(child.requests[1])).toEqual({ f: 'Moby Dick, on whales' });
  });

  test('behind toolSearch with its layers in dependsOn, as the error says', () => {
    const Books = DependencyLayer.of({ name: 'Books' }).define<{ find(word: string): string }>();
    const model = strictModel([]);
    const librarian = subAgentTool('librarian', { description, model, dependsOn: [Books] });
    const tools = [toolSearch({ tools: [librarian] })];

    expect(() => LoopAgent.network(LoopAgent.of('support', { model, tools }))).toThrow(
      'Dependency mismatch for agent librarian: missing network layer(s): Books. Declare them ' +
        'with AgentNetwork.dependsOn(…), or in `dependsOn` of the agent that ' +
        'LoopAgent.network(agent) gets',
    );
    const support = LoopAgent.of('support', { model, tools, dependsOn: [Books] });
    expectTypeOf(LoopAgent.network(support)).toEqualTypeOf<AgentNetwork<typeof Books>>();
  });
});

test('options that can never work are refused at once', () => {
  const model = strictModel([]);

  expect(() => subAgentTool('research', { description, model, maxSteps: 0 })).toThrow(
    'LoopAgent "research": maxSteps must be a whole number from 1; got 0.',
  );
  expect(() => subAgentTool('research', { description, model, maxTokens: -1 })).toThrow(
    'subAgentTool("research"): maxTokens must be a non-negative number or Infinity, got -1',
  );
  expect(() =>
    subAgentTool('research', { description, model, maxDuration: 'soon' as never }),
  ).toThrow('subAgentTool("research"): maxDuration must be a duration');
  expect(() => subAgentTool('my research', { description, model })).toThrow('my research');
});
