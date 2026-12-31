/** Sub-agents that work in the background: `subAgentTool(name, { …, background: true })`. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import type { ModelScript, ScriptedTurn } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { ChildRunEnded } from '../agent-network/child-run-ended.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import type { ChatToolPart } from '../chat/chat-message.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  TaskFinished,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { gate } from '../chat/support-chat.spec-helper.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { LoopAgent } from './loop-agent.js';
import type { LoopAgentHooks, LoopAgentTools } from './options.js';
import {
  lastMessageOf,
  notesIn,
  type StrictModel,
  strictModel,
} from './strict-model.spec-helper.js';
import { HAS_BEGUN, subAgentTool } from './sub-agent-tool.js';
import { outputOf } from './typed-answer.js';
import { type WholeChat, wholeChats } from './whole-chat.spec-helper.js';

const open = wholeChats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const quiet = { logger: { warn: vi.fn(), error: vi.fn() } };
const description = 'Looks into a question';

const calls = (toolName: string, input: unknown, toolCallId?: string): ScriptedTurn => ({
  toolCalls: [{ toolName, input, ...(toolCallId && { toolCallId }) }],
});
const digs = (...tasks: string[]): ScriptedTurn => ({
  toolCalls: tasks.map((task) => ({ toolName: 'research', input: { task } })),
});
/** What the model says when nothing else is asked of it: what it read last. */
const repeats = (request: ModelRequest): string => {
  const { role, content } = lastMessageOf(request) ?? {};
  if (role === 'tool') return 'It is on its way.';
  const notes = notesIn(request.messages.slice(-1));
  if (notes.length > 0) return `Told: ${notes.map((it) => it.result ?? it.error).join(', ')}`;
  return `You said: ${JSON.stringify(content)}`;
};
/** Gives these turns first, and then says what it read. */
const first = (...turns: ScriptedTurn[]) => {
  const left = [...turns];
  return (request: ModelRequest): ScriptedTurn => left.shift() ?? repeats(request);
};

/** Has `during` happen while the model says what it has to say to the results of tools. */
const whileItAnswers =
  (script: (request: ModelRequest) => ScriptedTurn, during: () => Promise<void>) =>
  (request: ModelRequest): ScriptedTurn => {
    const turn = script(request);
    if (lastMessageOf(request)?.role !== 'tool' || typeof turn !== 'string') return turn;
    return { text: turn, waitFor: during() };
  };

/** A sub-agent that is done when the spec says so. */
const slow = (answer: ScriptedTurn = 'Whales are mammals.') => {
  const done = gate();
  const turn = typeof answer === 'string' ? { text: answer } : answer;
  const model = strictModel(() => ({ ...turn, waitFor: done.opened }));
  return { done, model };
};

const read = (during: () => Promise<unknown>) =>
  Tool.of({ name: 'read', description: 'Reads' })
    .input(S.Struct({}))
    .output(S.String)
    .define(async () => {
      await during();
      return 'a page';
    });

type Options = LoopAgentHooks & { readonly tools: LoopAgentTools; readonly maxSteps?: number };
const chatOf = async (script: ModelScript, options: Options) => {
  const model = strictModel(script);
  const support = LoopAgent.of('support', { model, retry: false, ...options });
  const network = LoopAgent.network(support, quiet);
  return { model, network, chat: await open(network) };
};

const texts = (chat: WholeChat) => chat.of(AssistantMessage).map(({ text }) => text);
/** Resolves once the task has been told of. */
const told = (chat: WholeChat, count = 1) =>
  vi.waitFor(() => expect(chat.of(TaskFinished)).toHaveLength(count));
const runsOf = (chat: WholeChat) =>
  chat.live().map(({ role, runId }) => `${role} ${runId === chat.live()[0]?.runId ? 1 : 'other'}`);

describe('a sub-agent in the background', () => {
  test('lets the turn go on, and its answer begins a run in which the agent tells of it', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const { model, network, chat } = await chatOf(first(digs('Whales?')), { tools: [research] });

    const run = await chat.send(says('What about whales?'));
    expect((await run.outcome()).status).toBe('completed');
    expect(texts(chat)).toEqual(['It is on its way.']);
    expect(chat.of(ToolFinished)).toMatchObject([{ output: HAS_BEGUN, background: true }]);
    expect(await chat.page()).toMatchObject([{}, { status: 'done' }]);
    expect(chat.calls('research')).toMatchObject([{ state: 'done', background: 'running' }]);
    expect(chat.calls('research')[0]).not.toHaveProperty('output');

    done.open();
    await vi.waitFor(() => expect(texts(chat)).toHaveLength(2));
    await chat.quiet();
    expect(texts(chat)[1]).toBe('Told: Whales are mammals.');
    expect(chat.of(TaskFinished)).toEqual([
      {
        toolCallId: chat.calls('research')[0]?.toolCallId,
        toolName: 'research',
        output: 'Whales are mammals.',
      },
    ]);
    await chat.page();
    expect(runsOf(chat)).toEqual(['user 1', 'assistant 1', 'assistant other']);
    expect(chat.calls('research')).toMatchObject([
      { background: 'done', output: 'Whales are mammals.' },
    ]);
    expect(model.requests).toHaveLength(3);
    expect(notesIn(model.requests[2]?.messages ?? [])).toEqual([
      { task: 'Whales?', result: 'Whales are mammals.' },
    ]);
    // The sub-agent knows its task, and nothing of the chat.
    expect(child.requests[0]?.messages).toEqual([{ role: 'user', content: 'Whales?' }]);
    expect(network.validate()).toEqual({ errors: [], warnings: [] });
    expect(quiet.logger.warn).not.toHaveBeenCalled();
    expect(quiet.logger.error).not.toHaveBeenCalled();
  });

  test('is told of in the turn that goes on, before the next request to the model', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const reading = read(async () => {
      done.open();
      await vi.waitFor(() => expect(child.requests).toHaveLength(1));
      await waitsFor(network, 1);
    });
    const { model, network, chat } = await chatOf(first(digs('Whales?'), calls('read', {})), {
      tools: [research, reading],
    });
    await (await chat.send(says('What about whales?'))).outcome();
    await chat.quiet();

    expect(texts(chat)).toEqual(['Told: Whales are mammals.']);
    // After the results of the step.
    expect(model.requests[2]?.messages.slice(-2)).toMatchObject([
      { role: 'tool', content: [{ output: 'a page' }] },
      { role: 'user' },
    ]);
    expect(model.requests).toHaveLength(3);
    await chat.page();
    expect(runsOf(chat)).toEqual(['user 1', 'assistant 1']);
  });

  test('has a run of its own when it is over while the model gives its answer', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const answers = first(digs('Whales?'));
    const { chat, network } = await chatOf(
      whileItAnswers(answers, async () => {
        done.open();
        await waitsFor(network, 1);
      }),
      { tools: [research] },
    );
    const run = await chat.send(says('What about whales?'));

    expect((await run.outcome()).status).toBe('completed');
    await told(chat);
    await chat.quiet();
    expect(texts(chat)).toEqual(['It is on its way.', 'Told: Whales are mammals.']);
    await chat.page();
    expect(runsOf(chat)).toEqual(['user 1', 'assistant 1', 'assistant other']);
  });

  test('is told of with what the user has written meanwhile', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const answers = first(digs('Whales?'));
    const { model, chat, network } = await chatOf(
      whileItAnswers(answers, async () => {
        done.open();
        await waitsFor(network, 1);
        void chat.send(says('Be brief.'));
        await waitsFor(network, 2);
      }),
      { tools: [research] },
    );
    await (await chat.send(says('What about whales?'))).outcome();
    await chat.quiet();

    expect(model.requests).toHaveLength(3);
    // Each in a text of its own.
    expect(lastMessageOf(model.requests[2])?.content).toEqual([
      { type: 'text', text: 'Be brief.' },
      { type: 'text', text: expect.stringContaining('Whales are mammals.') },
    ]);
    await chat.page();
    expect(runsOf(chat)).toEqual(['user 1', 'assistant 1', 'user 1', 'assistant 1']);
  });

  test('may be one of several, each of which is told of once', async () => {
    const gates = { cats: gate(), dogs: gate(), emus: gate() };
    const child = strictModel(({ messages }) => {
      const topic = messages[0]?.content as keyof typeof gates;
      return { text: `About ${topic}`, waitFor: gates[topic].opened };
    });
    const research = subAgentTool('research', { description, model: child, background: true });
    const { model, chat } = await chatOf(first(digs('cats', 'dogs', 'emus')), {
      tools: [research],
    });
    await (await chat.send(says('Go'))).outcome();
    gates.dogs.open();
    await told(chat, 1);
    gates.cats.open();
    gates.emus.open();
    await told(chat, 3);
    await chat.quiet();

    const last = notesIn(model.requests[model.requests.length - 1]?.messages ?? []);
    expect(last.map(({ result }) => result).sort()).toEqual([
      'About cats',
      'About dogs',
      'About emus',
    ]);
    expect(last[0]).toEqual({ task: 'dogs', result: 'About dogs' });
    await chat.page();
    expect(chat.calls('research').map(({ output }) => output)).toEqual([
      'About cats',
      'About dogs',
      'About emus',
    ]);
  });

  test('leads to the next one only as often as `maxSteps` lets the model go on by itself', async () => {
    const child = strictModel(() => 'Nothing yet.');
    const research = subAgentTool('research', { description, model: child, background: true });
    /** Tries again whenever one is over. */
    const script = (request: ModelRequest): ScriptedTurn =>
      request.toolChoice === 'none' || lastMessageOf(request)?.role === 'tool'
        ? 'Not yet.'
        : digs('Again');
    const { model, chat } = await chatOf(script, { tools: [research], maxSteps: 6 });
    await (await chat.send(says('Tell me when it is there'))).outcome();
    await told(chat, 3);
    await chat.quiet();

    // Three times a call and what it says to that. After that it only tells of the last one.
    expect(model.requests).toHaveLength(7);
    expect(chat.begun()).toHaveLength(3);
    const [last] = chat.of(AssistantMessage).slice(-1);
    expect(last).toMatchObject({ text: 'Not yet.', stopped: 'max-steps' });

    // The user wants to know more: that counts anew.
    await (await chat.send(says('And now?'))).outcome();
    await told(chat, 6);
    await chat.quiet();
    expect(model.requests).toHaveLength(14);
    await chat.page();
  });

  test('answers with a value when it has an output schema', async () => {
    const Order = S.Struct({ id: S.String, at: S.Date });
    const input = { id: '7', at: '2026-12-28T00:00:00.000Z' };
    const { done, model: child } = slow({ toolCalls: [{ toolName: ANSWER_TOOL_NAME, input }] });
    const find = subAgentTool('find', {
      description,
      model: child,
      output: Order,
      background: true,
    });
    const { chat } = await chatOf(first(calls('find', { task: 'The last one' })), {
      tools: [find],
    });
    await (await chat.send(says('Which order?'))).outcome();
    expect(outputOf(find, chat.calls('find')[0] as ChatToolPart)).toBeUndefined();
    done.open();
    await told(chat);
    await chat.quiet();

    expect(chat.of(TaskFinished)).toMatchObject([{ output: input }]);
    const value = outputOf(find, chat.calls('find')[0] as ChatToolPart);
    expect(value).toEqual({ id: '7', at: new Date(input.at) });
    expectTypeOf(value).toEqualTypeOf<{ readonly id: string; readonly at: Date } | undefined>();
  });

  test('shows on the page what it says, also after the turn', async () => {
    const { done, model: child } = slow({ text: ['Whales ', 'are mammals.'] });
    const research = subAgentTool('research', { description, model: child, background: true });
    const { chat } = await chatOf(first(digs('Whales?')), { tools: [research] });
    await (await chat.send(says('What about whales?'))).outcome();
    done.open();
    await told(chat);
    await chat.quiet();

    expect(chat.calls('research')).toMatchObject([
      {
        background: 'done',
        messages: [{ role: 'assistant', status: 'done', parts: [{ text: 'Whales are mammals.' }] }],
      },
    ]);
  });

  test('can be behind toolSearch', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const { model, chat } = await chatOf(
      first(calls('call_tool', { name: 'research', input: { task: 'Whales?' } })),
      { tools: [toolSearch({ tools: [research] })] },
    );
    await (await chat.send(says('Go'))).outcome();
    done.open();
    await told(chat);
    await chat.quiet();

    expect(chat.calls('research')).toMatchObject([
      { background: 'done', output: 'Whales are mammals.' },
    ]);
    expect(notesIn(model.requests[2]?.messages ?? [])).toEqual([
      { task: 'Whales?', result: 'Whales are mammals.' },
    ]);
  });
});

/** Resolves once so many events wait in the chat for an agent that is at work. */
const waitsFor = async (network: AgentNetwork, count: number): Promise<void> => {
  await vi.waitFor(async () =>
    expect(await network.getRunPlaces().inspect()).toMatchObject({ inLine: count }),
  );
  // It is in the line before it knows that it has to wait.
  await new Promise((resolve) => setImmediate(resolve));
};

describe('while an approval is open', () => {
  const pay = Tool.of({ name: 'pay', description: 'Pays' })
    .input(S.Struct({}))
    .output(S.String)
    .needsApproval()
    .define(() => 'paid');

  test('what came of a task is only stored, and read once the decision is there', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const both: ScriptedTurn = {
      toolCalls: [
        { toolName: 'research', input: { task: 'Whales?' } },
        { toolName: 'pay', input: {} },
      ],
    };
    const { model, chat } = await chatOf(first(both), { tools: [research, pay] });
    await (await chat.send(says('Go'))).outcome();
    expect(chat.of(ApprovalRequested)).toHaveLength(1);
    done.open();
    await told(chat);
    await chat.quiet();

    // The question is still there, and nobody has said anything.
    expect(await chat.page()).toMatchObject([{}, { status: 'awaiting-approval' }]);
    expect(chat.calls('research')).toMatchObject([{ background: 'done' }]);
    expect(model.requests).toHaveLength(1);

    const [{ toolCallId } = { toolCallId: '' }] = chat.calls('pay');
    await (await chat.send(ApprovalDecided.make({ toolCallId, approved: true }))).outcome();
    await chat.quiet();
    expect(chat.calls('pay')).toMatchObject([{ state: 'done', output: 'paid' }]);
    expect(model.requests).toHaveLength(2);
    expect(notesIn(model.requests[1]?.messages ?? [])).toHaveLength(1);
    expect(texts(chat)).toEqual(['Told: Whales are mammals.']);
    expect(await chat.page()).toHaveLength(2);
  });

  test.each([
    ['the only call', 1, [true], 2],
    ['one of two calls', 2, [true], 1],
    ['two calls', 2, [true, true], 2],
    ['two calls, one of which may not run', 2, [true, false], 2],
  ])('no decision is lost that comes while it is told of: %s', async (_, count, decided, asked) => {
    const { done, model: child } = slow();
    const [isTold, goOn] = [gate(), gate()];
    const research = subAgentTool('research', { description, model: child, background: true });
    const all: ScriptedTurn = {
      toolCalls: [
        { toolName: 'research', input: { task: 'Whales?' } },
        ...Array.from({ length: count }, () => ({ toolName: 'pay', input: {} })),
      ],
    };
    const { model, chat, network } = await chatOf(first(all), {
      tools: [research, pay],
      afterTool: async ({ toolName }) => {
        if (toolName !== 'research') return;
        isTold.open();
        await goOn.opened;
      },
    });
    await (await chat.send(says('Go'))).outcome();
    done.open();
    await isTold.opened;

    // It has no time for them yet.
    const runs = decided.map((approved, index) => {
      const { toolCallId } = chat.calls('pay')[index] as ChatToolPart;
      return chat.send(ApprovalDecided.make({ toolCallId, approved }));
    });
    await waitsFor(network, runs.length);
    goOn.open();
    for (const run of runs) {
      expect(await (await run).outcome()).toMatchObject({ status: 'completed' });
    }
    await chat.quiet();

    const isOver = asked === 2;
    expect(chat.calls('pay').map(({ state }) => state)).toEqual(
      Array.from({ length: count }, (_, index) =>
        isOver
          ? decided[index]
            ? 'done'
            : 'refused'
          : index === 0
            ? 'approved'
            : 'awaiting-approval',
      ),
    );
    expect(model.requests).toHaveLength(asked);
    expect(model.refused).toEqual([]);
    expect(texts(chat)).toEqual(isOver ? ['Told: Whales are mammals.'] : []);
    await chat.page();
  });

  test('a question that comes while it is told of stays a question', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const { model, chat, network } = await chatOf(first(digs('Whales?'), calls('pay', {})), {
      tools: [research, pay],
      beforeTool: async ({ toolName }) => {
        if (toolName !== 'pay') return;
        done.open();
        await waitsFor(network, 1);
      },
    });
    await (await chat.send(says('Go'))).outcome();
    await told(chat);
    await chat.quiet();

    expect(await chat.page()).toMatchObject([{}, { status: 'awaiting-approval' }]);
    expect(model.requests).toHaveLength(2);
    expect(texts(chat)).toEqual([]);
  });
});

describe('a sub-agent in the background that does not get to its answer', () => {
  /** What the model and the page are told. */
  const resultOf = async (
    options: Omit<Parameters<typeof subAgentTool>[1], 'description' | 'background'>,
    act: (chat: WholeChat) => unknown = () => {},
  ) => {
    const research = subAgentTool('research', {
      description,
      retry: false,
      ...options,
      background: true,
    });
    const { model, chat } = await chatOf(first(digs('Whales?')), { tools: [research] });
    await (await chat.send(says('Go'))).outcome();
    await act(chat);
    await told(chat);
    await chat.quiet();
    await chat.page();
    const [call] = chat.calls('research');
    expect(call).toMatchObject({ state: 'done', background: 'failed' });
    expect(chat.of(TaskFinished)).toMatchObject([{ isError: true, output: call?.output }]);
    return { output: call?.output, model, chat };
  };
  const looks: ScriptedTurn = { text: 'Looking.', toolCalls: [{ toolName: 'read', input: {} }] };

  test('says that there was an error, not which one', async () => {
    const model = strictModel([looks, { text: 'Hal', error: new Error('secret') }]);
    const { output, model: parent } = await resultOf({ model, tools: [read(async () => {})] });

    expect(output).toBe('It stopped because of an error; this is what it had: Looking.');
    expect(notesIn(parent.requests[2]?.messages ?? [])).toEqual([
      { task: 'Whales?', error: output },
    ]);
  });

  test('says that it took too long, or did too much', async () => {
    const never = () => ({ waitFor: new Promise(() => {}) });
    const late = await resultOf({ model: strictModel(never), maxDuration: 20 });
    expect(late.output).toBe('It stopped because it took too long, without an answer');

    const usage = { inputTokens: 100, outputTokens: 10 };
    const model = strictModel([{ ...looks, usage }]);
    const much = await resultOf({ model, tools: [read(async () => {})], maxTokens: 50 });
    expect(much.output).toBe(
      'It stopped after it had used up its 50 tokens; this is what it had: Looking.',
    );
  });

  test('is only noted when somebody has stopped it: they know', async () => {
    const child = strictModel(() => ({ waitFor: new Promise(() => {}) }));
    const { output, model, chat } = await resultOf({ model: child }, async ({ app, begun }) => {
      expect(await app.cancel(begun()[0]?.runId as string)).toBe(true);
    });

    expect(output).toBe('It stopped because it was cancelled, without an answer');
    expect(model.requests).toHaveLength(2);
    // The model reads it with what comes next.
    await (await chat.send(says('And?'))).outcome();
    expect(lastMessageOf(model.requests[2])?.content).toMatchObject([
      { text: expect.stringContaining('cancelled') },
      { text: 'And?' },
    ]);
  });
});

describe('what "Stop" stops', () => {
  test('is the turn, not what works in the background', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const answers = first(digs('Whales?'));
    const writing = gate();
    const { model, chat } = await chatOf(
      (request) => {
        if (lastMessageOf(request)?.role !== 'tool') return answers(request);
        writing.open();
        return { text: 'It is', waitFor: new Promise(() => {}) };
      },
      { tools: [research] },
    );
    const run = await chat.send(says('Go'));
    await writing.opened;
    await run.cancel();
    expect((await run.outcome()).status).toBe('cancelled');
    done.open();
    await told(chat);
    await chat.quiet();

    expect(texts(chat)).toContain('Told: Whales are mammals.');
    expect(await chat.page()).toMatchObject([{}, { status: 'cancelled' }, { status: 'done' }]);
    expect(notesIn(model.requests[2]?.messages ?? [])).toHaveLength(1);
  });
});

describe('the hooks of the agent', () => {
  test('get the result of a task when it is over, and nothing before that', async () => {
    const { done, model: child } = slow('The code is 1234.');
    const research = subAgentTool('research', { description, model: child, background: true });
    const seen: unknown[] = [];
    const { chat } = await chatOf(first(digs('Whales?')), {
      tools: [research],
      afterTool: async (call, result) => {
        seen.push([
          call.toolCallId,
          call.toolName,
          call.inputOf(research),
          call.outputOf(research),
        ]);
        return { ...result, output: String(result.output).replace(/\d/g, '*') };
      },
    });
    await (await chat.send(says('Go'))).outcome();
    expect(seen).toEqual([]);
    done.open();
    await told(chat);
    await chat.quiet();

    const [{ toolCallId } = { toolCallId: '' }] = chat.calls('research');
    expect(seen).toEqual([[toolCallId, 'research', { task: 'Whales?' }, 'The code is 1234.']]);
    expect(chat.calls('research')).toMatchObject([{ output: 'The code is ****.' }]);
    expect(texts(chat)[1]).toBe('Told: The code is ****.');
  });

  test('cannot show the model a file with what came of a task: it reads that in a note', async () => {
    const { done, model: child } = slow('It is a whale.');
    const research = subAgentTool('research', { description, model: child, background: true });
    const { chat, model } = await chatOf(first(digs('Whales?')), {
      tools: [research],
      afterTool: async (_, { output }) => ({
        output,
        content: [{ type: 'file', mediaType: 'image/png', data: 'iVBORw0=' }],
      }),
    });
    await (await chat.send(says('Go'))).outcome();
    done.open();
    await told(chat);
    await chat.quiet();

    expect(chat.of(TaskFinished)[0]).not.toHaveProperty('content');
    expect(texts(chat)[1]).toBe('Told: It is a whale.');
    expect(JSON.stringify(model.requests)).not.toContain('iVBORw0=');
  });

  test('may refuse a task, or have the user asked before it begins', async () => {
    const { done, model: child } = slow();
    const research = subAgentTool('research', {
      description,
      model: child,
      background: true,
      needsApproval: ({ task }) => task === 'Whales?',
    });
    const { chat } = await chatOf(first(digs('Whales?', 'Secrets?')), {
      tools: [research],
      beforeTool: ({ input }) =>
        (input as { task: string }).task === 'Secrets?' ? { block: 'no' } : undefined,
    });
    await (await chat.send(says('Go'))).outcome();
    expect(chat.calls('research')).toMatchObject([
      { state: 'awaiting-approval' },
      { state: 'failed', output: 'This call was not run: no' },
    ]);
    expect(child.requests).toEqual([]);

    const [{ toolCallId } = { toolCallId: '' }] = chat.calls('research');
    await (await chat.send(ApprovalDecided.make({ toolCallId, approved: true }))).outcome();
    expect(chat.calls('research')[0]).toMatchObject({ approved: true, background: 'running' });
    done.open();
    await told(chat);
    await chat.quiet();
    expect(chat.calls('research')[0]).toMatchObject({ approved: true, background: 'done' });
    await chat.page();
  });
});

describe('a hook that is at work on what came of a task', () => {
  const LOST = 'It is over, but what came of it got lost, because of an error in the app.';
  /** `afterTool` waits for `goOn`; `isAsked` once it was asked. */
  const withHook = async (afterTool: LoopAgentHooks['afterTool'], ...more: ScriptedTurn[]) => {
    const { done, model: child } = slow();
    const [isAsked, goOn] = [gate(), gate()];
    const research = subAgentTool('research', { description, model: child, background: true });
    const opened = await chatOf(first(digs('Whales?'), ...more), {
      tools: [research, read(async () => done.open())],
      afterTool: async (call, ...rest) => {
        if (call.toolName !== 'research') return undefined;
        isAsked.open();
        await goOn.opened;
        return afterTool?.(call, ...rest);
      },
    });
    return { ...opened, done, isAsked, goOn };
  };

  test('fails the run when it throws. The task is over all the same', async () => {
    const { chat, done, goOn, model } = await withHook(() => {
      throw new Error('hook');
    });
    await (await chat.send(says('Go'))).outcome();
    goOn.open();
    done.open();
    await told(chat);
    await chat.quiet();

    expect(chat.of(TaskFinished)).toMatchObject([{ isError: true, output: LOST }]);
    expect(await chat.page()).toMatchObject([{}, { status: 'done' }]);
    expect(chat.calls('research')).toMatchObject([{ background: 'failed', output: LOST }]);
    expect(model.requests).toHaveLength(2);
    // It can go on from there.
    await (await chat.send(says('And?'))).outcome();
    expect(notesIn(model.requests[2]?.messages ?? [])).toEqual([{ task: 'Whales?', error: LOST }]);
  });

  test('is asked again when the user stops the run by then', async () => {
    let times = 0;
    const { chat, done, isAsked, goOn, model } = await withHook(async (_, __, { signal }) => {
      times += 1;
      if (times === 1) await new Promise((resolve) => signal.addEventListener('abort', resolve));
      return { output: 'Hidden.' };
    });
    await (await chat.send(says('Go'))).outcome();
    done.open();
    await isAsked.opened;
    goOn.open();
    await (await chat.send(says('Stop that'), 'interrupt')).outcome();
    await chat.quiet();

    expect(times).toBe(2);
    expect(chat.of(TaskFinished)).toMatchObject([{ output: 'Hidden.' }]);
    expect(notesIn(lastRequest(model))).toEqual([{ task: 'Whales?', result: 'Hidden.' }]);
    expect(texts(chat)).toHaveLength(2);
    await chat.page();
  });

  test('in a turn that is stopped, it is asked again for the next run', async () => {
    const { chat, network, isAsked, goOn, model } = await withHook(undefined, calls('read', {}), {
      toolCalls: [{ toolName: 'read', input: {} }],
    });
    const run = await chat.send(says('Go'));
    await waitsFor(network, 1);
    await isAsked.opened;
    expect(chat.of(TaskFinished)).toEqual([]);
    await run.cancel();
    expect((await run.outcome()).status).toBe('cancelled');
    goOn.open();
    await told(chat);
    await chat.quiet();

    expect(notesIn(lastRequest(model)).map(({ result }) => result)).toEqual([
      'Whales are mammals.',
    ]);
    await chat.page();
  });

  test('does not miss a task that is over by then, nor one that failed the run', async () => {
    const done = { cats: gate(), dogs: gate() };
    const child = strictModel(({ messages }) => {
      const topic = messages[0]?.content as keyof typeof done;
      return { text: `About ${topic}`, waitFor: done[topic].opened };
    });
    const research = subAgentTool('research', { description, model: child, background: true });
    const { chat, network } = await chatOf(first(digs('cats', 'dogs'), calls('read', {})), {
      tools: [
        research,
        read(async () => {
          done.cats.open();
          await waitsFor(network, 1);
        }),
      ],
      afterTool: async ({ toolName }, { output }) => {
        if (toolName !== 'research' || output !== 'About cats') return;
        done.dogs.open();
        await waitsFor(network, 2);
        throw new Error('hook');
      },
    });
    const run = await chat.send(says('Go'));
    expect(await run.outcome()).toMatchObject({ status: 'failed' });
    await chat.quiet();

    expect(chat.of(TaskFinished)).toMatchObject([{ output: LOST }, { output: 'About dogs' }]);
    await chat.page();
  });
});

test('the next run tells of a task when the one that was to do so is stopped before', async () => {
  let stoppedBefore = 0;
  for (const ticks of [0, 4, 8, 16, 32]) {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const { chat, model, network } = await chatOf(
      whileItAnswers(first(digs('Whales?')), async () => {
        done.open();
        await waitsFor(network, 1);
      }),
      { tools: [research] },
    );
    // The report is in line, and begins its run when this one is over.
    await (await chat.send(says('Go'))).outcome();
    for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
    await (await chat.send(says('Stop that'), 'interrupt')).outcome();
    await chat.quiet();

    expect(chat.of(TaskFinished)).toMatchObject([{ output: 'Whales are mammals.' }]);
    expect(notesIn(lastRequest(model))).toHaveLength(1);
    await chat.page();
    const { events } = await chat.app
      .history({ contextId: 'chat' })
      .context({ names: [ChildRunEnded.name, TaskFinished.name] });
    stoppedBefore += events[0]?.meta.runId === events[1]?.meta.runId ? 0 : 1;
  }
  expect(stoppedBefore).toBeGreaterThan(0);
});

test('it does not when the run that is stopped has done so, and the model reads it then', async () => {
  let toldBefore = 0;
  for (const ticks of [0, 30, 60, 90, 120]) {
    const { done, model: child } = slow();
    const research = subAgentTool('research', { description, model: child, background: true });
    const isOver = gate();
    const { chat, model, network } = await chatOf(first(digs('Whales?'), calls('read', {})), {
      tools: [
        research,
        read(async () => {
          done.open();
          await waitsFor(network, 1);
          isOver.open();
        }),
      ],
    });
    const run = await chat.send(says('Go'));
    await isOver.opened;
    for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
    await run.cancel();
    expect((await run.outcome()).status).toBe('cancelled');
    toldBefore += chat.of(TaskFinished).length;
    await (await chat.send(says('And?'), 'queue')).outcome();
    await chat.quiet();

    expect(chat.of(TaskFinished)).toMatchObject([{ output: 'Whales are mammals.' }]);
    expect(notesIn(lastRequest(model))).toHaveLength(1);
    expect(model.refused).toEqual([]);
    await chat.page();
  }
  expect(toldBefore).toBeGreaterThan(0);
});

test('and of another one that is over by then', async () => {
  const done = { cats: gate(), dogs: gate() };
  const child = strictModel(({ messages }) => {
    const topic = messages[0]?.content as keyof typeof done;
    return { text: `About ${topic}`, waitFor: done[topic].opened };
  });
  const research = subAgentTool('research', { description, model: child, background: true });
  const { chat, model, network } = await chatOf(
    whileItAnswers(first(digs('cats', 'dogs')), async () => {
      done.cats.open();
      await waitsFor(network, 1);
    }),
    {
      tools: [research],
      afterTool: async ({ toolName }, { output }) => {
        if (toolName !== 'research' || output !== 'About cats') return;
        done.dogs.open();
        await waitsFor(network, 1);
      },
    },
  );
  await (await chat.send(says('Go'))).outcome();
  await (await chat.send(says('Stop that'), 'interrupt')).outcome();
  await chat.quiet();

  const results = ['About cats', 'About dogs'];
  expect(chat.of(TaskFinished).map(({ output }) => output)).toEqual(results);
  expect(notesIn(lastRequest(model)).map(({ result }) => result)).toEqual(results);
  await chat.page();
});

const lastRequest = ({ requests }: StrictModel) => requests[requests.length - 1]?.messages ?? [];

test('a task cannot begin where everything ends with the request', async () => {
  const child = strictModel([]);
  const research = subAgentTool('research', { description, model: child, background: true });
  const model = strictModel(first(digs('Whales?'), 'I could not.'));
  const network = LoopAgent.network(LoopAgent.of('support', { model, tools: [research] }), quiet);
  const handler = FetchEndpoint.from(
    network.expose(registerSSEStream({ triggerEvents: [UserMessage] })),
  ).handler();
  const body = JSON.stringify({ text: 'Go' });
  const headers = { 'content-type': 'application/json' };
  const response = await handler(new Request('http://test/', { method: 'POST', headers, body }));

  expect(await response.text()).toContain('I could not.');
  expect(lastMessageOf(model.requests[1])?.content).toMatchObject([
    { isError: true, output: expect.stringContaining('app.expose(...) in place of') },
  ]);
  expect(child.requests).toEqual([]);
});

describe('where nobody would hear of its end, it is waited for', () => {
  const inFront = (model: StrictModel, name = 'research') =>
    subAgentTool(name, { description, model, background: true });

  test('by a sub-agent', async () => {
    const inner = inFront(
      strictModel(() => 'Deep.'),
      'inner',
    );
    const outer = subAgentTool('outer', {
      description,
      model: strictModel(first(calls('inner', { task: 'Dig' }, 'i'))),
      tools: [inner],
      afterTool: (_, { output }) => ({ output: `${output}!` }),
      system: 'You dig.',
    });
    const { chat } = await chatOf(first(calls('outer', { task: 'Dig' })), { tools: [outer] });
    await (await chat.send(says('Go'))).outcome();
    await chat.quiet();

    const [{ messages = [] } = {}] = chat.calls('outer');
    expect(messages[0]?.parts[0]).toMatchObject({ toolName: 'inner', output: 'Deep.!' });
    expect(messages[0]?.parts[0]).not.toHaveProperty('background');
    expect(chat.of(TaskFinished)).toEqual([]);
  });

  test('by an agent that another one has begun', async () => {
    const Delegated = AgentNetworkEvent.of('delegated', S.Struct({ text: S.String }));
    const research = inFront(strictModel(() => 'Deep.'));
    const support = LoopAgent.of('support', {
      model: strictModel(first(digs('Dig'))),
      tools: [research],
    });
    const manager = Agent.of('manager')
      .listensTo([Delegated])
      .emits([UserMessage, AssistantStep])
      .logic(async ({ triggerEvent, run, complete }) => {
        const { text } = triggerEvent.payload;
        const answer = await run(UserMessage.make({ text }), { until: AssistantMessage });
        answers.push(answer.text);
        complete();
      });
    const answers: string[] = [];
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      for (const agent of [support, manager]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    }, quiet);
    const chat = await open(network);
    await (await chat.send(Delegated.make({ text: 'Go' }))).outcome();
    await chat.quiet();

    expect(answers).toEqual(['It is on its way.']);
    const finished = chat.app.history({ contextId: 'chat' });
    const { events } = await finished.context({ names: [TaskFinished.name] });
    expect(events).toEqual([]);
  });

  test('by code', async () => {
    const run = async (
      _: string,
      { call }: { call: (n: string, i: unknown) => Promise<unknown> },
    ) => `${await call('research', { task: 'Dig' })}!`;
    const research = inFront(strictModel(() => 'Deep.'));
    const { chat } = await chatOf(first(calls('run_code', { code: '' })), {
      tools: [codeTool({ tools: [research], run })],
    });
    await (await chat.send(says('Go'))).outcome();
    await chat.quiet();

    expect(chat.calls('run_code')).toMatchObject([{ state: 'done', output: 'Deep.!' }]);
    expect(chat.of(TaskFinished)).toEqual([]);
  });

  test('by an agent of your own', async () => {
    const research = inFront(strictModel(() => 'Deep.'));
    const seen: string[] = [];
    const own = Agent.of('own')
      .listensTo([UserMessage])
      .tools([research])
      .logic(async ({ tools, complete }) => {
        seen.push(await tools.get(research).execute({ task: 'Dig' }));
        complete();
      });
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(own).subscribe(mainChannel).publishTo(mainChannel);
    }, quiet);
    const chat = await open(network);
    await (await chat.send(says('Go'))).outcome();
    expect(seen).toEqual(['Deep.']);
  });
});

test('an agent without a sub-agent in the background is as it was', () => {
  const model = strictModel([]);
  const tools = [subAgentTool('research', { description, model })];
  const plain = LoopAgent.of('plain', { model, tools });
  const names = (agent: typeof plain) => agent.getEmits?.().map(({ name }) => name);

  expect(plain.getListensTo?.()).toEqual([UserMessage, ApprovalDecided]);
  expect(names(plain)).not.toContain(TaskFinished.name);

  const background = [subAgentTool('dig', { description, model, background: true })];
  for (const own of [background, [toolSearch({ tools: background })]]) {
    const agent = LoopAgent.of('support', { model, tools: own });
    expect(agent.getListensTo?.()).toContain(ChildRunEnded);
    expect(names(agent)).toContain(TaskFinished.name);
  }
});

/** A tool that begins a detached run of its own, which is over once `done` is. */
const buildsUntil = (done: Promise<void>) => {
  const Build = AgentNetworkEvent.of('build', S.Struct({}));
  const Built = AgentNetworkEvent.of('built', S.Struct({}));
  const builds = Tool.of({ name: 'builds', description: 'Builds' })
    .input(S.Struct({}))
    .output(S.String)
    .emits([Build])
    .define(async ({ start }) => {
      await start(Build.make({}), { until: Built, detached: true });
      return 'The build goes on.';
    });
  const builder = Agent.of('builder')
    .listensTo([Build])
    .emits([Built])
    .logic(async ({ emit }) => {
      await done;
      emit(Built.make({}));
    });
  return { builds, builder };
};

test.each([
  ['after the turn', 0],
  ['during the turn', 1],
])('the tasks of others are none of its business, when they are over %s', async (_, waiting) => {
  const seen: string[] = [];
  const done = gate();
  const { builds, builder } = buildsUntil(waiting === 0 ? done.opened : Promise.resolve());
  const watcher = Agent.of('watcher')
    .listensTo([ChildRunEnded])
    .logic(async ({ triggerEvent, complete }) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push(`${triggerEvent.payload.event} ${triggerEvent.payload.status}`);
      complete();
    });
  const model = strictModel(first(calls('builds', {}), calls('read', {})));
  const support = LoopAgent.of('support', {
    model,
    tools: [
      builds,
      read(async () => {
        if (waiting > 0) await waitsFor(network, waiting);
      }),
      subAgentTool('research', { description, model, background: true }),
    ],
  });
  const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
    for (const agent of [support, builder, watcher]) {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    }
    endsOn(AssistantMessage);
  }, quiet);
  const chat = await open(network);
  await (await chat.send(says('Build it'))).outcome();
  done.open();
  await vi.waitFor(() => expect(seen).toEqual(['build completed']));
  await chat.quiet();

  expect(chat.of(TaskFinished)).toEqual([]);
  expect(chat.calls('builds')).toMatchObject([{ state: 'done', output: 'The build goes on.' }]);
  expect(texts(chat)).toHaveLength(1);
});

test('and when nobody else is told of them, the user does not have to wait for that', async () => {
  const done = gate();
  const { builds, builder } = buildsUntil(done.opened);
  const model = strictModel(first(calls('builds', {})));
  const research = subAgentTool('research', { description, model, background: true });
  const support = LoopAgent.of('support', { model, tools: [builds, research] });
  const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
    for (const agent of [support, builder]) {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    }
    endsOn(AssistantMessage);
    endsOn(ApprovalRequested);
  }, quiet);
  const chat = await open(network);
  await (await chat.send(says('Build it'))).outcome();
  done.open();
  await vi.waitFor(async () => {
    const { events } = await chat.app
      .history({ contextId: 'chat' })
      .context({ names: [ChildRunEnded.name] });
    expect(events).toHaveLength(1);
  });

  await (await chat.send(says('And?'), 'queue')).outcome();
  expect(texts(chat)).toEqual(['It is on its way.', 'You said: "And?"']);
  await chat.quiet();
  await chat.page();
});

test('a task that is over after the answer is told of in the same run, and cuts nobody off there', async () => {
  const Titled = AgentNetworkEvent.of('titled', S.Struct({ text: S.String }));
  const naming = gate();
  const titles = Agent.of('titles')
    .listensTo([UserMessage])
    .emits([Titled])
    .logic(async ({ triggerEvent, emit }) => {
      await naming.opened;
      emit(Titled.make({ text: `About: ${triggerEvent.payload.text}` }));
    });
  const { done, model: child } = slow();
  const research = subAgentTool('research', { description, model: child, background: true });
  const model = strictModel(first(digs('Whales?')));
  const support = LoopAgent.of('support', { model, tools: [research] });
  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of [support, titles]) {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    }
  }, quiet);
  const chat = await open(network);
  const run = await chat.send(says('What about whales?'));
  await vi.waitFor(() => expect(texts(chat)).toEqual(['It is on its way.']));
  done.open();
  await vi.waitFor(() =>
    expect(texts(chat)).toEqual(['It is on its way.', 'Told: Whales are mammals.']),
  );
  naming.open();

  expect(await run.outcome()).toMatchObject({ payload: { reason: 'settled' } });
  expect(chat.of(Titled)).toEqual([{ text: 'About: What about whales?' }]);
  await chat.quiet();
  expect(model.requests).toHaveLength(3);
  await chat.page();
  expect(runsOf(chat)).toEqual(['user 1', 'assistant 1']);
});

test('the chat goes on where the app had stopped with a task at work', async () => {
  const store = createInMemoryNetworkStore();
  const { model: child } = slow();
  const appWith = (model: StrictModel) => {
    const research = subAgentTool('research', { description, model: child, background: true });
    const support = LoopAgent.of('support', { model, tools: [research], retry: false });
    return open(LoopAgent.network(support, { ...quiet, store }));
  };
  const before = await appWith(strictModel(first(digs('Whales?'))));
  await (await before.send(says('Go'))).outcome();
  await before.close();

  const model = strictModel(first());
  const after = await appWith(model);
  await (await after.send(says('And?'))).outcome();
  await after.quiet();
  expect(model.requests[0]?.messages.map(({ role }) => role)).toEqual([
    ...['user', 'assistant', 'tool', 'assistant', 'user'],
  ]);
  expect(texts(after)).toEqual(['It is on its way.', 'You said: "And?"']);
});
