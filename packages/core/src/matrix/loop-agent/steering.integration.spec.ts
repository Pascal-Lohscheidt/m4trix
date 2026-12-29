/**
 * What a loop agent does with a message that comes while it is at work (`whenBusy: 'steer'`): it
 * reads it before it asks its model again, and never between a call and its result.
 */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type ModelScript,
  type ScriptedTurn,
  scriptedModel,
} from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../agent-network/agent-network.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { gate } from '../chat/support-chat.spec-helper.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentOptions } from './options.js';
import { lastMessageOf, resultsIn, strictModel } from './strict-model.spec-helper.js';
import { outputOf } from './typed-answer.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });
const steer = { whenBusy: 'steer' } as const;

/** What a request says, a message a line. */
const linesOf = (request: ModelRequest | undefined): string[] =>
  (request?.messages ?? []).map(({ role, content }) => {
    if (typeof content === 'string') return `${role}: ${content}`;
    const parts = content.map((part) => {
      if (part.type === 'tool-call') return `[${part.toolCallId}]`;
      if (part.type === 'tool-result')
        return `[${part.toolCallId}: ${JSON.stringify(part.output)}]`;
      return part.type === 'text' ? part.text : `(${part.type})`;
    });
    return `${role}: ${parts.filter((part) => part !== '(reasoning)').join(' | ')}`;
  });

/** What is shown, a message a line: the state of each call, and that of a turn that is not done. */
const shownIn = (chat: { messages(): ReadonlyArray<unknown> }): string[] =>
  (chat.messages() as ReadonlyArray<Record<string, unknown>>).map(({ role, parts, status }) => {
    const said = (parts as ReadonlyArray<Record<string, unknown>>).flatMap((part) => {
      if (part.type === 'tool-call') return `[${part.toolName} ${part.state}]`;
      return part.type === 'text' ? String(part.text) : [];
    });
    if (role === 'assistant' && status !== 'done') said.push(`(${status})`);
    return `${role}: ${said.join(' ')}`;
  });

const NOT_APPROVED =
  'This call was not run: it needed the approval of the user, who wrote a new message instead.';

type Settings = Pick<AgentNetworkSetupOptions, 'maxTokens'> & {
  readonly agent?: Partial<LoopAgentOptions<never, [], never>>;
  /**
   * Whether another agent listens to messages, too, in a network without an end event. It has time
   * for them, so they are stored at once, whatever the loop agent is doing.
   */
  readonly hasListener?: boolean;
  /** What that one does with a message, once it has it. */
  readonly names?: (text: string) => Promise<unknown>;
};

/** A chat with an agent that has a tool that takes its time, and one that needs an approval. */
async function openWith(
  script: ModelScript,
  { agent, hasListener, names, ...limits }: Settings = {},
) {
  const look = { ...gate(), begun: gate() };
  const refunded = vi.fn();
  const lookUp = Tool.of({ name: 'look', description: 'Looks something up' })
    .input(S.Struct({}))
    .output(S.String)
    .define(async () => {
      look.begun.open();
      await look.opened;
      return 'whales';
    });
  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({}))
    .output(S.String)
    .needsApproval()
    .define(() => {
      refunded();
      return 'refunded';
    });
  const model = strictModel(script);
  const support = LoopAgent.of('support', {
    model,
    tools: [lookUp, refund],
    retry: false,
    ...agent,
  } as LoopAgentOptions<never, [], never>);
  const heard: string[] = [];
  /** What it was at when the run ended. */
  const cutOff: string[] = [];
  const titles = Agent.of('titles')
    .listensTo([UserMessage])
    .logic(async ({ triggerEvent, signal }) => {
      const { text } = triggerEvent.payload;
      heard.push(text);
      await names?.(text);
      if (signal.aborted) cutOff.push(text);
    });
  const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
    // With an end event the message would wait until the loop agent looks for it.
    if (hasListener) return void registerAgent(titles).subscribe(mainChannel);
    endsOn(AssistantMessage);
    endsOn(ApprovalRequested);
  }, limits);
  const chat = await open(network);
  return {
    chat,
    model,
    support,
    look,
    refunded,
    cutOff,
    /** Writes while the agent is at work, and resolves once that is where it could read it. */
    steer: async (event: Parameters<typeof chat.start>[0]) => {
      const sent = chat.start(event, steer);
      const { text } = event.payload as { text?: string };
      if (hasListener && text !== undefined) {
        await vi.waitFor(() => expect(heard).toContain(text));
      } else await chat.inLine(1);
      return sent;
    },
  };
}

/** A model that writes summaries, each once `writes` is open. */
const slowSummaries = () => {
  const writes = { ...gate(), begun: gate() };
  const summaryModel: ChatModel = {
    id: 'summaries',
    async *stream(...asked) {
      writes.begun.open();
      await writes.opened;
      yield* scriptedModel(['They sent x.']).stream(...asked);
    },
  };
  return { summaryModel, writes };
};

const looks = { toolName: 'look', toolCallId: 'l' };
const refunds = { toolName: 'refund', toolCallId: 'r' };

describe.each([
  ['for this agent only', false],
  ['that another agent has read by then', true],
])('a message to a loop agent at work, %s', (_, hasListener) => {
  test('is read after the results of the tools that run, in the same run', async () => {
    const { chat, model, look, steer } = await openWith(
      [{ reasoning: 'Hm.', text: 'I look.', toolCalls: [looks] }, 'Whales, in the morning.'],
      { hasListener },
    );
    const first = chat.start(says('What was it?'));
    await look.begun.opened;
    const second = await steer(says('And when?'));
    look.open();
    const run = await first.ended;

    expect(await second.ended).toBe(run);
    expect(run.outcome.status).toBe('completed');
    expect(model.requests.map(linesOf)).toEqual([
      ['user: What was it?'],
      ['user: What was it?', 'assistant: I look. | [l]', 'tool: [l: "whales"]', 'user: And when?'],
    ]);
    expect(run.of(AssistantMessage)).toHaveLength(1);
    expect(shownIn(chat)).toEqual([
      'user: What was it?',
      'assistant: I look. [look done]',
      'user: And when?',
      'assistant: Whales, in the morning.',
    ]);
  });

  test('is read once the model has answered without a tool: the run goes on with it', async () => {
    const answer = gate();
    const { chat, model, steer } = await openWith(
      [{ reasoning: 'Hm.', text: 'Hello!', waitFor: answer.opened }, 'Fine.'],
      { hasListener },
    );
    const first = chat.start(says('Hi'));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await steer(says('How are you?'));
    answer.open();
    const run = await first.ended;

    expect(model.requests.map(linesOf)[1]).toEqual([
      'user: Hi',
      'assistant: Hello!',
      'user: How are you?',
    ]);
    expect(run.of(AssistantStep)).toMatchObject([{ message: { role: 'assistant' } }]);
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Fine.' }]);
    expect(shownIn(chat)).toEqual([
      'user: Hi',
      'assistant: Hello!',
      'user: How are you?',
      'assistant: Fine.',
    ]);
    // The next turn begins with all of it.
    await chat.send(says('Bye')).catch(() => {});
    expect((await chat.stored()).segments.map(({ data }) => data.kind)).toEqual([
      'user',
      'step',
      'user',
      'answer',
      'user',
    ]);
  });

  test('is in the first request when it comes before that, and so are two at once', async () => {
    const asked = gate();
    const begun = gate();
    const { chat, model, steer } = await openWith(['Yes, both.'], {
      hasListener,
      agent: {
        system: async () => {
          begun.open();
          await asked.opened;
          return 'Be kind.';
        },
      },
    });
    const first = chat.start(says('One?'));
    await begun.opened;
    const others = [await steer(says('Two?'))];
    others.push(chat.start(says('Three?'), { whenBusy: 'steer' }));
    if (!hasListener) await chat.inLine(2);
    asked.open();
    const run = await first.ended;

    for (const { ended } of others) expect(await ended).toBe(run);
    // The prompt was being written when they came. They are in the request after this one then.
    expect(model.requests.map(linesOf).at(-1)?.at(-1)).toContain('Three?');
  });

  test('takes the place of a decision: calls that would ask now are refused', async () => {
    const { chat, model, look, refunded, steer } = await openWith(
      [{ toolCalls: [looks, refunds] }, 'All right, no refund.'],
      { hasListener },
    );
    const first = chat.start(says('Refund it'));
    await look.begun.opened;
    await steer(says('Wait, do not'));
    look.open();
    const run = await first.ended;

    expect(run.outcome.status).toBe('completed');
    expect(run.of(ApprovalRequested)).toEqual([]);
    expect(resultsIn(model.requests[1])).toEqual({ l: 'whales', r: NOT_APPROVED });
    expect(linesOf(model.requests[1]).at(-1)).toBe('user: Wait, do not');
    expect(refunded).not.toHaveBeenCalled();
    expect(shownIn(chat)).toEqual([
      'user: Refund it',
      'assistant: [look done] [refund refused]',
      'user: Wait, do not',
      'assistant: All right, no refund.',
    ]);
    // It looks like one that is refused because the message came later.
    expect(chat.calls().r).not.toHaveProperty('output');
  });

  test('gives the turn all of its steps again', async () => {
    let calls = 0;
    const { chat, model, look, steer } = await openWith(
      ({ toolChoice }) => {
        calls += 1;
        if (toolChoice === 'none') return `Enough after ${calls}.`;
        return { text: `Step ${calls}`, toolCalls: [{ ...looks, toolCallId: `l${calls}` }] };
      },
      { hasListener, agent: { maxSteps: 3 } },
    );
    const first = chat.start(says('Go'));
    await look.begun.opened;
    await steer(says('Go on'));
    look.open();
    const run = await first.ended;

    // One step for the first message, three for the second.
    expect(model.requests).toHaveLength(4);
    expect(run.of(AssistantMessage)).toMatchObject([
      { text: 'Enough after 4.', stopped: 'max-steps' },
    ]);
  });

  test('is read in the place of a typed answer that is not sent any more', async () => {
    const Output = S.Struct({ hours: S.Number });
    const answer = gate();
    const gives = (hours: number, waitFor?: Promise<unknown>): ScriptedTurn => ({
      waitFor,
      toolCalls: [{ toolName: ANSWER_TOOL_NAME, toolCallId: `a${hours}`, input: { hours } }],
    });
    const { chat, model, support, steer } = await openWith([gives(7, answer.opened), gives(2)], {
      hasListener,
      agent: { output: Output as never, tools: [] },
    });
    const first = chat.start(says('How long do whales sleep?'));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await steer(says('Giraffes, I mean'));
    answer.open();
    const run = await first.ended;

    expect(resultsIn(model.requests[1]).a7).toContain('wrote');
    expect(linesOf(model.requests[1]).at(-1)).toBe('user: Giraffes, I mean');
    const answers = run.of(AssistantMessage);
    expect(answers.map((message) => outputOf(support, message))).toEqual([{ hours: 2 }]);
    expect(chat.messages().at(-1)).toMatchObject({ status: 'done', output: { hours: 2 } });
    expect(run.of(ToolFinished)).toHaveLength(1);
  });

  test('is answered in the place of one that the model declines', async () => {
    const answer = gate();
    const { chat, model, steer } = await openWith(
      [
        { text: 'Well', waitFor: answer.opened, finishReason: 'content-filter' },
        'Sleep is fine.',
        'Good night.',
      ],
      { hasListener },
    );
    const first = chat.start(says('Something bad'));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await steer(says('About sleep, then'));
    answer.open();
    const run = await first.ended;

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Sleep is fine.' }]);
    expect(JSON.stringify(model.requests[1])).not.toContain('Something bad');
    expect(linesOf(model.requests[1]).at(-1)).toContain('About sleep, then');
    await chat.send(says('Night'));
    expect(JSON.stringify(model.requests[2])).not.toContain('Something bad');
    expect(JSON.stringify(model.requests[2])).toContain('About sleep, then');
  });

  test('goes to the model after what a hook has answered in its place', async () => {
    const { chat, model, steer } = await openWith(['It is noon.'], {
      hasListener,
      agent: {
        beforeModel: async ({ messages }) => {
          if (messages.length > 1) return undefined;
          await steer(says('What time is it?'));
          return { answer: 'Hello from the hook.' };
        },
      },
    });
    const run = await chat.send(says('Hi'));

    expect(run.outcome.status).toBe('completed');
    expect(model.requests.map(linesOf)).toEqual([
      ['user: Hi', 'assistant: Hello from the hook.', 'user: What time is it?'],
    ]);
  });

  test('is answered once when it comes while a summary is written', async () => {
    const { summaryModel, writes } = slowSummaries();
    const reads = (request: ModelRequest) => `Re ${linesOf(request).pop()?.slice(6, 40)}`;
    const named = gate();
    const { chat, model, steer, cutOff } = await openWith(reads, {
      hasListener,
      names: async (text) => text === 'Three?' && named.opened,
      agent: { contextTokens: 1_000, summaryModel },
    });
    await chat.send(says('x'.repeat(5_000)));
    const second = chat.start(says('Two?'));
    await writes.begun.opened;
    await steer(says('Three?'));
    writes.open();
    await vi.waitFor(() => expect(JSON.stringify(chat.live())).toMatch(/Re [^"]*Three/));
    // The agent has nothing more to do, and leaves the run to the other one.
    await new Promise((resolve) => setTimeout(resolve, 20));
    named.open();
    await second.ended;

    // The summary was made of what is in the chat by then: another agent may have it read that.
    const answered = hasListener
      ? ['user: Two?', 'user: Three?', 'assistant: Re Two? | Three?']
      : ['user: Two?', 'assistant: Re Two?', 'user: Three?', 'assistant: Re Three?'];
    expect(shownIn(chat).slice(2)).toEqual(answered);
    expect(model.requests).toHaveLength(hasListener ? 2 : 3);
    expect(cutOff).toEqual([]);
  });

  test('is not answered while the user is asked about what the model wants to do for it', async () => {
    const { summaryModel, writes } = slowSummaries();
    const wants = (request: ModelRequest): ScriptedTurn => {
      const last = linesOf(request).pop() ?? '';
      if (last.startsWith('tool: [r: "refunded"')) return 'Done.';
      return last.includes('Three?') ? { toolCalls: [refunds] } : 'Fine.';
    };
    const { chat, model, steer } = await openWith(wants, {
      hasListener,
      agent: { contextTokens: 1_000, summaryModel },
    });
    await chat.send(says('x'.repeat(5_000)));
    const second = chat.start(says('Two?'));
    await writes.begun.opened;
    await steer(says('Three?'));
    writes.open();
    const run = await second.ended;

    expect(run.of(ApprovalRequested)).toHaveLength(1);
    expect(shownIn(chat).at(-1)).toContain('[refund awaiting-approval]');
    const asked = model.requests.length;
    const yes = ApprovalDecided.make({ toolCallId: chat.idOf('r'), approved: true });
    expect((await chat.send(yes)).of(AssistantMessage)).toMatchObject([{ text: 'Done.' }]);
    expect(model.requests).toHaveLength(asked + 1);
  });

  test('is not answered when the run is stopped, and the page says so', async () => {
    const { chat, model, look, steer } = await openWith([{ toolCalls: [looks] }, 'Good.'], {
      hasListener,
    });
    const first = chat.start(says('Look'));
    await look.begun.opened;
    if (hasListener) {
      await steer(says('And again'));
      await first.cancel();
      await first.ended;
      expect(shownIn(chat)).toEqual([
        'user: Look',
        'assistant: [look outcome-unknown]',
        'user: And again',
        'assistant: (cancelled)',
      ]);
      return;
    }
    // Nobody has read it, so it is not a part of what was stopped: it has a run of its own.
    const second = await steer(says('And again'));
    await first.cancel();
    const [stopped, run] = await Promise.all([first.ended, second.ended]);
    expect([stopped.outcome.status, run.outcome.status]).toEqual(['cancelled', 'completed']);
    expect(model.requests).toHaveLength(2);
    expect(shownIn(chat)).toEqual([
      'user: Look',
      'assistant: [look outcome-unknown] (cancelled)',
      'user: And again',
      'assistant: Good.',
    ]);
  });
});

describe('a decision that comes while the agent is at work', () => {
  test('about the last open call is read before the agent would ask about it again', async () => {
    const twice = [refunds, { ...refunds, toolCallId: 's' }];
    const { chat, model, refunded } = await openWith([{ toolCalls: twice }, 'Both are refunded.']);
    await chat.send(says('Refund both'));
    const decide = (given: string) =>
      ApprovalDecided.make({ toolCallId: chat.idOf(given), approved: true });
    const [first, second] = [chat.start(decide('r')), chat.start(decide('s'), steer)];
    const run = await first.ended;

    expect(await second.ended).toBe(run);
    expect(run.outcome.status).toBe('completed');
    expect(run.of(ApprovalRequested)).toEqual([]);
    expect(refunded).toHaveBeenCalledTimes(2);
    expect(model.requests).toHaveLength(2);
    expect(shownIn(chat).at(-1)).toBe('assistant: [refund done] [refund done] Both are refunded.');
  });

  test('about a call that the user has left changes nothing in the run that goes on', async () => {
    const naming = gate();
    const { chat, model, refunded, cutOff } = await openWith(
      [{ toolCalls: [refunds] }, 'Never mind, then.'],
      { hasListener: true, names: () => naming.opened },
    );
    const first = chat.start(says('Refund'));
    await vi.waitFor(() => expect(shownIn(chat).at(-1)).toContain('awaiting-approval'));
    const toolCallId = chat.idOf('r');
    const others = [chat.start(says('No, leave it'), steer)];
    await vi.waitFor(() => expect(shownIn(chat).at(-1)).toContain('Never mind, then.'));
    others.push(chat.start(ApprovalDecided.make({ toolCallId, approved: true }), steer));
    await chat.inLine(0);
    await new Promise((resolve) => setImmediate(resolve));
    naming.open();
    const run = await first.ended;

    for (const other of others) expect(await other.ended).toBe(run);
    expect(run.outcome).toMatchObject({ status: 'completed', payload: { reason: 'settled' } });
    expect(refunded).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(2);
    expect(cutOff).toEqual([]);
  });

  test('about nothing leaves the message behind it to the model', async () => {
    const { chat, model } = await openWith(['Hello!']);
    const nothing = ApprovalDecided.make({ toolCallId: 'nobody', approved: true });
    const [first, second] = [chat.start(nothing), chat.start(says('Hi'), steer)];

    await first.ended;
    expect((await second.ended).of(AssistantMessage)).toMatchObject([{ text: 'Hello!' }]);
    expect(model.requests).toHaveLength(1);
  });
});

describe('a message that nobody reads in the run', () => {
  test('begins a run of its own when the budget is spent', async () => {
    const answer = gate();
    const usage = { inputTokens: 150, outputTokens: 10 };
    const { chat, model, steer } = await openWith(
      [{ text: 'Hello!', waitFor: answer.opened, usage }, 'Fine.'],
      { maxTokens: 100 },
    );
    const first = chat.start(says('Hi'));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    const second = await steer(says('How are you?'));
    answer.open();
    const [run, next] = await Promise.all([first.ended, second.ended]);

    expect(next.runId).not.toBe(run.runId);
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Hello!' }]);
    expect(next.of(AssistantMessage)).toMatchObject([{ text: 'Fine.' }]);
  });

  test('is shown as not answered when the budget is spent and the run has it already', async () => {
    const answer = gate();
    const usage = { inputTokens: 150, outputTokens: 10 };
    const { chat, model, steer } = await openWith(
      [{ text: 'Hello!', waitFor: answer.opened, usage }, 'Fine.'],
      { maxTokens: 100, hasListener: true },
    );
    const first = chat.start(says('Hi'));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await steer(says('How are you?'));
    answer.open();
    const run = await first.ended;

    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'limit-exceeded' } },
    });
    // The first answer is paid for, so it is there.
    expect(shownIn(chat)).toEqual([
      'user: Hi',
      'assistant: Hello!',
      'user: How are you?',
      'assistant: (failed)',
    ]);
  });

  test("begins a run of its own with whenBusy: 'queue', as before", async () => {
    const answer = gate();
    const { chat, model } = await openWith([{ text: 'Hello!', waitFor: answer.opened }, 'Fine.']);
    const first = chat.start(says('Hi'));
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    const second = chat.start(says('How are you?'));
    await chat.inLine(1);
    answer.open();
    const [run, next] = await Promise.all([first.ended, second.ended]);

    expect(next.runId).not.toBe(run.runId);
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Hello!' }]);
  });
});

test('a long message that steers goes to the model as a whole, whatever that takes', async () => {
  const long = `Read this: ${'whale '.repeat(1_500)}`;
  const { chat, model, look, steer } = await openWith(
    [{ toolCalls: [looks] }, { toolCalls: [{ ...looks, toolCallId: 'm' }] }, 'I have read it.'],
    { agent: { contextTokens: 1_000, summaryModel: strictModel(() => 'Short.') } },
  );
  const first = chat.start(says('Look'));
  await look.begun.opened;
  await steer(says(long));
  look.open();
  const run = await first.ended;

  expect(run.outcome.status).toBe('completed');
  for (const request of model.requests.slice(1)) expect(JSON.stringify(request)).toContain(long);
  expect(lastMessageOf(model.requests[2])?.role).toBe('tool');
});
