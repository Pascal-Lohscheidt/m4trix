/**
 * What a loop agent does with the messages that other agents of its run `ask` it, several at once:
 * each of them waits for an answer of its own.
 */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { onEachWrite } from '../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { gate } from '../chat/support-chat.spec-helper.js';
import type { ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import { strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const Go = AgentNetworkEvent.of('go', S.Struct({ questions: S.Array(S.String) }));
const go = (...questions: string[]) => Go.make({ questions });

/** What a request says, a message a line. */
const linesOf = ({ messages }: ModelRequest): string[] =>
  messages.map(({ role, content }) => {
    if (typeof content === 'string') return `${role}: ${content}`;
    const parts = content.flatMap((part) => {
      if (part.type === 'text') return part.text;
      return part.type === 'reasoning' ? [] : `[${part.type}]`;
    });
    return `${role}: ${parts.join(' ')}`;
  });

/** Answers what it was asked last. */
const answerTo = (request: ModelRequest): string =>
  `Re ${linesOf(request)
    .pop()
    ?.replace(/^user: /, '')}`;

const textsOf = (chat: { messages(): ReadonlyArray<unknown> }): string[] =>
  (chat.messages() as ReadonlyArray<Record<string, unknown>>).map(({ role, parts }) => {
    const said = (parts as ReadonlyArray<Record<string, unknown>>).map((part) =>
      part.type === 'tool-call' ? `[${part.toolName} ${part.state}]` : part.text,
    );
    return `${role}: ${said.filter((text) => text !== 'Hm.').join(' ')}`;
  });

const later = () => new Promise((resolve) => setTimeout(resolve, 3));
const writesLate = () =>
  onEachWrite(createInMemoryNetworkStore(), async (_event, goOn) => {
    await later();
    await goOn();
  });
const saysSoLate = () =>
  onEachWrite(createInMemoryNetworkStore(), async (_event, goOn) => {
    await goOn();
    await later();
  });

/** Asks all of the questions of a `go` at once, and keeps the answers by question. */
const createRouter = (answers: Record<string, unknown>) =>
  Agent.of('router')
    .listensTo([Go])
    .emits([UserMessage])
    .logic(async ({ triggerEvent, ask }) => {
      const { questions } = triggerEvent.payload;
      const asked = questions.map(async (text) => {
        const answer = ask(says(text), AssistantMessage, { timeout: 5_000 });
        answers[text] = await answer.then((it) => it.text, String);
      });
      await Promise.all(asked);
    });

type Options = {
  readonly store?: AgentNetworkStore;
  readonly tools?: ReadonlyArray<unknown>;
};

/** A chat in which an agent asks the loop agent. Its model answers once `thinks` is open. */
async function openWith(
  script: (request: ModelRequest) => ScriptedTurn,
  { store = createInMemoryNetworkStore(), tools = [] }: Options = {},
) {
  const answers: Record<string, unknown> = {};
  const thinks = gate();
  const strict = strictModel(script);
  const model = {
    ...strict,
    async *stream(...args: Parameters<typeof strict.stream>) {
      await thinks.opened;
      yield* strict.stream(...args);
    },
  };
  const support = LoopAgent.of('support', { model, tools: tools as [], retry: false });
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(createRouter(answers)).subscribe(mainChannel).publishTo(mainChannel);
    },
    { store },
  );
  const chat = await open(network);
  return {
    chat,
    model,
    answers,
    thinks,
    /** Has all of the questions in the chat before the model answers the first one. */
    ask: async (...questions: string[]) => {
      const asking = chat.start(go(...questions));
      await vi.waitFor(() => expect(chat.live()).toHaveLength(questions.length));
      thinks.open();
      return asking.ended;
    },
  };
}

const inOrder = [
  ...['user: One?', 'assistant: Re One?'],
  ...['user: Two?', 'assistant: Re Two?'],
  ...['user: Three?', 'assistant: Re Three?'],
];

describe('questions that come at once', () => {
  test.each([
    ['at once', createInMemoryNetworkStore],
    ['after a while', writesLate],
    ['and says so late', saysSoLate],
  ])('have an answer each, one after the other, with a store that writes %s', async (_, make) => {
    const { chat, model, answers, ask } = await openWith(answerTo, { store: make() });
    const run = await ask('One?', 'Two?', 'Three?');

    expect(answers).toEqual({ 'One?': 'Re One?', 'Two?': 'Re Two?', 'Three?': 'Re Three?' });
    expect(model.requests.map(linesOf)).toEqual([1, 3, 5].map((end) => inOrder.slice(0, end)));
    expect(model.refused).toEqual([]);
    expect(run.outcome).toMatchObject({ status: 'completed' });
    expect(textsOf(chat)).toEqual(inOrder);
  });

  test('have one also when the agent answers the first before it can know of the next', async () => {
    const { chat, model, answers, thinks } = await openWith(answerTo, { store: writesLate() });
    thinks.open();
    const run = await chat.send(go('One?', 'Two?', 'Three?'));

    // The answer to the first one is behind the others in the store.
    for (const [question, answer] of Object.entries(answers)) {
      expect(answer).toMatch(new RegExp(`^Re .*${question.replace('?', '[?]')}$`));
    }
    expect(Object.keys(answers)).toEqual(['One?', 'Two?', 'Three?']);
    expect(run.of(AssistantMessage)).toHaveLength(3);
    expect(model.refused).toEqual([]);
    expect(run.outcome).toMatchObject({ status: 'completed' });
    chat.messages();
  });

  test('wait for the whole turn of the one before, with its calls', async () => {
    const look = Tool.of({ name: 'look', description: 'Looks something up' })
      .input(S.Struct({}))
      .output(S.String)
      .define(async () => 'whales');
    const script = (request: ModelRequest): ScriptedTurn => {
      const last = request.messages[request.messages.length - 1];
      if (last?.role === 'tool') return 'Whales.';
      return { reasoning: 'Hm.', toolCalls: [{ toolName: 'look' }] };
    };
    const { chat, model, answers, ask } = await openWith(script, { tools: [look] });
    const run = await ask('One?', 'Two?');

    expect(answers).toEqual({ 'One?': 'Whales.', 'Two?': 'Whales.' });
    const turn = ['assistant: [tool-call]', 'tool: [tool-result]', 'assistant: Whales.'];
    const whole = ['user: One?', ...turn, 'user: Two?', ...turn];
    expect(model.requests.map(linesOf)).toEqual([1, 3, 5, 7].map((end) => whole.slice(0, end)));
    expect(model.refused).toEqual([]);
    expect(run.of(AssistantStep)).toHaveLength(2);
    const shown = 'assistant: [look done] Whales.';
    expect(textsOf(chat)).toEqual(['user: One?', shown, 'user: Two?', shown]);
  });

  test('are no reason to wait for an approval that nobody can give any more', async () => {
    const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
      .input(S.Struct({}))
      .output(S.String)
      .needsApproval()
      .define(() => 'refunded');
    const script = (request: ModelRequest): ScriptedTurn => {
      const last = request.messages[request.messages.length - 1];
      if (last?.role === 'tool' || linesOf(request).pop() !== 'user: One?') return 'Not now.';
      return { reasoning: 'Hm.', toolCalls: [{ toolName: 'refund' }] };
    };
    const { chat, answers, ask } = await openWith(script, { tools: [refund] });
    const run = await ask('One?', 'Two?');

    expect(answers).toEqual({ 'One?': 'Not now.', 'Two?': 'Not now.' });
    expect(run.of(ToolFinished)).toMatchObject([{ refused: true }]);
    const first = 'assistant: [refund refused] Not now.';
    expect(textsOf(chat)).toEqual(['user: One?', first, 'user: Two?', 'assistant: Not now.']);
  });

  test('do not end a turn that a message of the user goes into', async () => {
    const { chat, model, answers, thinks } = await openWith(answerTo);
    const asking = chat.start(go('One?', 'Two?'));
    await vi.waitFor(() => expect(chat.live()).toHaveLength(2));
    const steered = chat.start(says('Be brief'), { whenBusy: 'steer' });
    await chat.inLine(1);
    thinks.open();
    expect((await steered.ended).runId).toBe((await asking.ended).runId);

    expect(answers['One?']).toBe('Re Be brief');
    expect(answers['Two?']).toMatch(/^Re /);
    expect(linesOf(model.requests[1] as ModelRequest)).toEqual([
      ...['user: One?', 'assistant: Re One?', 'user: Be brief'],
    ]);
    chat.messages();
  });
});

describe('two loop agents that are asked at once', () => {
  const look = Tool.of({ name: 'look', description: 'Looks something up' })
    .input(S.Struct({}))
    .output(S.String)
    .define(async () => 'whales');

  /** Each has a channel for its question, and answers once its gate is open. */
  async function openTwo(
    script: (request: ModelRequest) => ScriptedTurn,
    store: AgentNetworkStore = createInMemoryNetworkStore(),
  ) {
    const answers: Record<string, string> = {};
    const thinks = { a: gate(), b: gate() };
    const agentOf = (name: 'a' | 'b') => {
      const strict = strictModel(script);
      const model = {
        ...strict,
        async *stream(...args: Parameters<typeof strict.stream>) {
          await thinks[name].opened;
          yield* strict.stream(...args);
        },
      };
      return LoopAgent.of(name, { model, tools: [look], retry: false });
    };
    const askerOf = (name: 'a' | 'b') =>
      Agent.of(`asks-${name}`)
        .listensTo([Go])
        .emits([UserMessage])
        .logic(async ({ ask }) => {
          answers[name] = (await ask(says(`${name}?`), AssistantMessage, { timeout: 5_000 })).text;
        });
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, registerAgent }) => {
        for (const name of ['a', 'b'] as const) {
          const own = createChannel(name);
          registerAgent(agentOf(name)).subscribe(own).publishTo(own);
          registerAgent(askerOf(name)).subscribe(mainChannel).publishTo(own);
        }
      },
      { store },
    );
    const chat = await open(network);
    const run = chat.start(go());
    await vi.waitFor(() =>
      expect(textsOf({ messages: chat.live })).toEqual(['user: a?', 'user: b?']),
    );
    return { chat, run, answers, thinks };
  }

  test('each answer their own question, also when the last one is the first to answer', async () => {
    const { chat, run, answers, thinks } = await openTwo(answerTo);
    thinks.b.open();
    await vi.waitFor(() => expect(answers).toHaveProperty('b'));
    thinks.a.open();

    expect((await run.ended).outcome).toMatchObject({ status: 'completed' });
    expect(answers).toEqual({ a: 'Re a?', b: expect.stringMatching(/^Re .*b\?$/) });
    // What was answered stays where it is.
    const both = `assistant: ${answers.b} ${answers.a}`;
    expect(textsOf(chat)).toEqual(['user: a?', 'user: b?', both]);
  });

  test('say what they have to say before the question that they have not read', async () => {
    const script = (request: ModelRequest): ScriptedTurn => {
      const last = request.messages[request.messages.length - 1];
      if (last?.role === 'tool') return 'Whales.';
      return { reasoning: 'Hm.', toolCalls: [{ toolName: 'look' }] };
    };
    // Both questions are in the chat before the first agent hears of its own.
    const store = onEachWrite(createInMemoryNetworkStore(), async ({ payload }, goOn) => {
      await goOn();
      if ((payload as { text?: string }).text === 'a?') await later();
    });
    const { chat, run, thinks } = await openTwo(script, store);
    thinks.a.open();
    const said = 'assistant: [look done] Whales.';
    await vi.waitFor(() => expect(textsOf(chat)).toEqual(['user: a?', said, 'user: b?']));
    thinks.b.open();

    expect((await run.ended).outcome).toMatchObject({ status: 'completed' });
    expect(textsOf(chat)).toEqual(['user: a?', said, 'user: b?', said]);
  });
});

describe('a question that needs an approval', () => {
  test('has the request for it as its answer, for an agent that waits for either', async () => {
    const refunded = vi.fn(() => 'refunded');
    const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
      .input(S.Struct({}))
      .output(S.String)
      .needsApproval()
      .define(refunded);
    const model = strictModel((request) => {
      const isAsked = linesOf(request).pop() === 'user: Two?';
      return isAsked
        ? { reasoning: 'Hm.', toolCalls: [{ toolName: 'refund' }] }
        : answerTo(request);
    });
    const support = LoopAgent.of('support', { model, tools: [refund] });
    const replies: Record<string, string> = {};
    const heard: string[] = [];
    const router = Agent.of('router')
      .listensTo([Go])
      .emits([UserMessage])
      .logic(async ({ triggerEvent, ask }) => {
        const asked = triggerEvent.payload.questions.map(async (text) => {
          const reply = await ask(says(text), [AssistantMessage, ApprovalRequested], {
            timeout: 5_000,
          });
          replies[text] =
            reply.name === ApprovalRequested.name
              ? `May I ${reply.payload.calls.map(({ toolName }) => toolName)}?`
              : reply.payload.text;
        });
        await Promise.all(asked);
      });
    // Whoever goes on with the answer hears it in the run of the decision.
    const clerk = Agent.of('clerk')
      .listensTo([AssistantMessage])
      .logic(async ({ triggerEvent }) => void heard.push(triggerEvent.payload.text));
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(router).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(clerk).subscribe(mainChannel);
    });
    const chat = await open(network);
    const run = await chat.send(go('One?', 'Two?'));
    expect(run.outcome.status).toBe('completed');
    expect(replies).toEqual({ 'One?': 'Re One?', 'Two?': 'May I refund?' });
    expect(heard).toEqual(['Re One?']);

    const [asked] = run.of(ApprovalRequested).flatMap(({ calls }) => calls);
    await chat.send(ApprovalDecided.make({ toolCallId: asked?.toolCallId ?? '', approved: true }));
    expect(refunded).toHaveBeenCalledTimes(1);
    expect(heard).toHaveLength(2);
  });
});
