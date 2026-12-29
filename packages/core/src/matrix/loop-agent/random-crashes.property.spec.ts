/**
 * Whole chats whose servers are killed, or stopped as for a deploy, one after the other, between any
 * two calls of the store. The user writes, decides and stops turns meanwhile. The model is a function of what it is asked, so
 * each of its answers in the end shows whether the conversation before it was right. Fixed seeds of a
 * fixed generator, and time that passes when the spec says so.
 */
import { Schema as S } from 'effect';
import { expect, test } from 'vitest';
import type { ScriptedToolCall, ScriptedTurn } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { soon, useFakeProcesses } from '../agent-network/processes.spec-helper.js';
import type { DieAt } from '../agent-network/recovery.spec-helper.js';
import type { BusyPolicy } from '../agent-network/when-busy.js';
import { type ConversationEntry, toolCallsOf } from '../chat/conversation.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  TaskFinished,
  UserMessage,
} from '../chat/events.js';
import { modelMessages } from '../chat/model-messages.js';
import { generator } from '../chat/random-history.spec-helper.js';
import type { ModelMessage, ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { LoopAgent } from './loop-agent.js';
import { textOf } from './model-step.js';
import {
  callsOn,
  isRoutine,
  type Mortal,
  type MortalChat,
  mortalChat,
  type NetworkFor,
  type Sent,
  twiceIn,
} from './mortal-chat.spec-helper.js';
import { type StrictModel, strictModel } from './strict-model.spec-helper.js';
import { subAgentTool } from './sub-agent-tool.js';

useFakeProcesses();

const after = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A short name for what the model is asked. */
const nameOf = (text: string): string => {
  let hash = 0x811c9dc5;
  for (const character of text) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 0x01000193) >>> 0;
  }
  return hash.toString(36);
};
/** Messages without what the model thought: some requests have that and others do not. */
const plain = (messages: ReadonlyArray<ModelMessage>): string =>
  JSON.stringify(
    messages.map(({ role, content }) => [
      role,
      typeof content === 'string'
        ? [{ type: 'text', text: content }]
        : content.filter(({ type }) => type !== 'reasoning'),
    ]),
  );

const SEEDS = 25;

type Options = {
  readonly hasListener: boolean;
  /** How often a server is stopped and not killed, from 0 to 1. */
  readonly stops?: number;
};

async function randomChat(seed: number, { hasListener, stops: share = 0 }: Options) {
  const [users, deaths] = [generator(seed), generator(seed * 13 + 5)];
  const upTo = (count: number): number => Math.floor(users() * (count + 1));
  const oneOf = <T>(items: ReadonlyArray<T>): T => items[upTo(items.length - 1)] as T;
  const models: StrictModel[] = [];
  /** What the model was asked, by the name that is in its answer. */
  const asked = new Map<string, string>();
  /** How often each tool began to work on a call, by the number in that. */
  const ran = new Map<string, number>();
  /** How often each step of `ctx.once` was taken to its end, by the call and its name. */
  const steps = new Map<string, number>();
  const allowed = new Set<number>();
  let isHealthy = false;
  /** How often a server came to its end. */
  let ends = 0;

  const nr = S.Struct({ nr: S.Number });
  const works = (name: string) => async (input: { readonly nr: number }) => {
    const call = `${name} ${input.nr}`;
    ran.set(call, (ran.get(call) ?? 0) + 1);
    await after((input.nr % 4) * 400);
    if (name === 'read' && input.nr % 7 === 0) throw new Error(`${call}: out of order`);
    return `${call}: done`;
  };
  const toolOf = (name: string) =>
    Tool.of({ name, description: `Can ${name}` })
      .input(nr)
      .output(S.String);
  const read = toolOf('read').define(({ input }) => works('read')(input));
  const pay = toolOf('pay')
    .rerunAfterCrash(false)
    .define(({ input }) => works('pay')(input));
  const ask = toolOf('ask')
    .needsApproval()
    .define(({ input }) => works('ask')(input));
  const wire = toolOf('wire')
    .needsApproval()
    .rerunAfterCrash(true)
    .define(({ input }) => works('wire')(input));
  /** Its steps take longer together than a tool has when its server is stopped. */
  const order = toolOf('order').define(async ({ input, toolCallId, once }) => {
    for (const step of ['charge', 'ship', 'mail']) {
      await after((input.nr % 5) * 300);
      await once(step, async () => {
        await after(1_500);
        const taken = `${toolCallId} ${step}`;
        steps.set(taken, (steps.get(taken) ?? 0) + 1);
      });
    }
    return `order ${input.nr}: done`;
  });

  /** A model that says the same whenever it is asked the same. */
  const modelWith = (callsOf: (nr: number) => ReadonlyArray<ScriptedToolCall>, most: number) => {
    const model = strictModel(
      (request: ModelRequest): ScriptedTurn => {
        const name = nameOf(plain(request.messages));
        asked.set(name, plain(request.messages));
        const random = generator(Number.parseInt(name, 36) + seed);
        const waitFor = after(Math.floor(random() * 5) * 300);
        const text = ['Answer', ` ${name}.`];
        if (!isHealthy && random() < 0.05) return { text, waitFor, error: new Error('is down') };
        const from = request.messages.map(({ role }) => role).lastIndexOf('user');
        if (isHealthy || random() < 0.3 || request.messages.length - from > most) {
          return { reasoning: 'Hm.', text, waitFor };
        }
        const toolCalls = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, index) => {
          const all = callsOf((Number.parseInt(name, 36) % 1_000_000) * 10 + index);
          const call = all[Math.floor(random() * all.length)] as ScriptedToolCall;
          return { ...call, toolCallId: `c-${name}-${index}` };
        });
        return { reasoning: 'Hm.', text, waitFor, toolCalls };
      },
      seed % 2 === 0 ? 'checks' : 'needs',
    );
    models.push(model);
    return model;
  };
  const plainCalls = (nr: number): ScriptedToolCall[] => [
    { toolName: 'read', input: { nr } },
    { toolName: 'pay', input: { nr } },
  ];
  const network = (): NetworkFor => {
    const worker = (name: string, background: boolean) =>
      subAgentTool(name, {
        description: 'Works on a task',
        model: modelWith(plainCalls, 3),
        tools: [read, pay],
        maxSteps: 3,
        retry: false,
        background,
      });
    const code = codeTool({
      tools: [read],
      run: async (_, { call }) => {
        const first = await call('read', { nr: 1 });
        return [first, await call('read', { nr: 2 })];
      },
    });
    const support = LoopAgent.of('support', {
      model: modelWith(
        (nr) => [
          ...plainCalls(nr),
          ...plainCalls(nr),
          { toolName: 'ask', input: { nr } },
          { toolName: 'wire', input: { nr } },
          { toolName: 'order', input: { nr } },
          { toolName: 'call_tool', input: { name: 'hidden', input: { nr } } },
          { toolName: 'run_code', input: { code: '…' } },
          { toolName: 'help', input: { task: `Task ${nr}` } },
          { toolName: 'dig', input: { task: `Task ${nr}` } },
        ],
        5,
      ),
      tools: [
        read,
        pay,
        ask,
        wire,
        order,
        code,
        toolSearch({
          tools: [
            toolOf('hidden')
              .rerunAfterCrash(false)
              .define(({ input }) => works('hidden')(input)),
          ],
        }),
        worker('help', false),
        worker('dig', true),
      ],
      maxSteps: 6,
      retry: false,
    });
    const listener = Agent.of('listener')
      .listensTo([UserMessage, ApprovalDecided])
      .logic(async () => {});
    return (options) =>
      AgentNetwork.setup(
        ({ mainChannel, registerAgent, endsOn }) => {
          registerAgent(support).subscribe(mainChannel).publishTo(mainChannel);
          if (hasListener) return void registerAgent(listener).subscribe(mainChannel);
          endsOn(AssistantMessage);
          endsOn(ApprovalRequested);
        },
        { ...options, maxEvents: Number.POSITIVE_INFINITY },
      );
  };
  const ending = (): Pick<Mortal, 'dieAt' | 'stopAt'> => {
    const dieAt = mortal();
    if (share === 0 || deaths() >= share) return { dieAt };
    return { stopAt: (call) => dieAt(call) !== undefined };
  };
  const mortal = (): DieAt => {
    let left = Math.floor(deaths() ** 2 * 90);
    const when = deaths() < 0.5 ? 'before' : 'after';
    return (call) => {
      if (isHealthy || isRoutine(call) || left-- > 0) return undefined;
      ends += 1;
      return when;
    };
  };
  const chat = await mortalChat(() => ({ network: network(), ...ending() }));

  /** What the user has written, and the run that has it. */
  const texts = new Map<string, Promise<Sent | undefined>>();
  const sent: Array<Promise<Sent | undefined>> = [];
  const send = (...args: Parameters<MortalChat['send']>): Promise<Sent | undefined> => {
    const sending = chat.send(...args);
    sent.push(sending);
    return sending;
  };
  const says = (): void => {
    const policy: BusyPolicy = users() < 0.1 ? 'interrupt' : users() < 0.2 ? 'queue' : 'steer';
    const text = `Message ${texts.size + 1}.`;
    texts.set(text, send(UserMessage.make({ text }), policy));
  };
  const waiting = () => callsOn(chat.live()).filter(({ state }) => state === 'awaiting-approval');
  const decides = (): void => {
    const open = waiting();
    if (open.length === 0) {
      says();
      return;
    }
    const { toolCallId, input } = oneOf(open);
    const approved = users() < 0.8;
    if (approved) allowed.add((input as { nr: number }).nr);
    void send(ApprovalDecided.make({ toolCallId, approved }), 'steer');
  };
  const stops = (): void => {
    const running = chat.live().find((one) => one.role === 'assistant' && one.status === 'running');
    if (running?.runId) sent.push(chat.stop(running.runId).then(() => undefined));
  };

  for (let round = 0; round < 8; round++) {
    if (waiting().length > 0 && users() < 0.8) decides();
    else says();
    for (let more = upTo(2); more > 0; more--) {
      await after(upTo(12) * 200);
      const what = users();
      if (what < 0.12) stops();
      else if (what < 0.4) decides();
      else says();
    }
    await Promise.all(sent);
    await chat.page();
  }
  isHealthy = true;
  says();
  await Promise.all(sent);
  await chat.quiet();
  const page = await chat.page();
  const { segments } = await chat.conversation();
  return { chat, page, segments, asked, ran, steps, allowed, texts, sent, ends, models };
}

type Played = Awaited<ReturnType<typeof randomChat>>;
type TaskEntry = Extract<ConversationEntry, { kind: 'task' }>;

/** Throws unless the chat is one that could have come about without a crash. Returns its counts. */
async function check(played: Played, seed: number) {
  const { chat, page, segments, asked, ran, steps, allowed, texts, sent, ends, models } = played;
  const at = `seed ${seed}`;
  const refused = models.flatMap((model) => [...model.refused]);
  expect(refused, at).toEqual([]);
  const events = await chat.events();
  expect(twiceIn(events), at).toEqual([]);
  for (const run of await Promise.all(sent)) {
    if (run?.outcome.status !== 'failed') continue;
    expect(run.outcome.payload.error.message, at).toBe('is down');
  }

  const endedAs = (...ends: string[]) =>
    new Set<unknown>(events.flatMap(({ name, meta }) => (ends.includes(name) ? [meta.runId] : [])));
  const cancelled = endedAs('m4trix:run.cancelled');
  // Each answer is the one that the model gives to what is before it.
  segments.forEach(({ data }, index) => {
    if (data.kind !== 'step' && data.kind !== 'answer') return;
    // It was stopped, maybe in the middle, and comes after all that was said by then.
    if (data.stopped === 'cancelled') return;
    const [, name = ''] = /^Answer (\w+)\.$/.exec(textOf(data.message)) ?? [];
    const before = modelMessages({ segments: segments.slice(0, index) });
    expect(asked.get(name), `${at}, ${name}`).toBe(plain(before));
    // Without calls it is the answer, unless the user had written by then.
    const isStep = data.kind === 'step' && toolCallsOf(data.message).length === 0;
    if (!isStep || cancelled.has(data.runId)) return;
    expect(segments[index + 1]?.data, `${at}, ${name}`).toMatchObject({ runId: data.runId });
  });
  // What the user has allowed is done, once they have decided about all calls of a step.
  const cutOff = endedAs('m4trix:run.cancelled', 'm4trix:run.failed');
  for (const { data } of segments) {
    if (data.kind !== 'step' || cutOff.has(data.decidedIn)) continue;
    if (data.approvals.some(({ decision }) => !decision)) continue;
    const done = data.results.map(({ toolCallId }) => toolCallId);
    for (const { toolCallId, decision } of data.approvals) {
      if (decision?.approved) expect(done, at).toContain(toolCallId);
    }
  }

  // Nothing that the user has written is lost, or there twice. But for what they have stopped
  // before its turn came.
  const written = segments.flatMap(({ data }) => (data.kind === 'user' ? [data.text] : []));
  expect(new Set(written).size, at).toBe(written.length);
  for (const [text, run] of texts) {
    if (written.includes(text)) continue;
    expect((await run)?.outcome.status, `${at}, ${text}`).toBe('cancelled');
  }

  // What must not run twice did not, and nothing that needs a yes ran without it.
  let again = 0;
  for (const [call, times] of ran) {
    const [name = '', nr] = call.split(' ');
    if (name === 'ask' || name === 'wire') expect(allowed, at).toContain(Number(nr));
    if (name === 'read' || name === 'wire') again += times - 1;
    else expect(times, `${at}, ${call}`).toBe(1);
  }
  const calls = callsOn(page);
  expect(
    calls.map(({ state }) => state),
    at,
  ).not.toContain('running');
  const unknown = segments
    .flatMap(({ data }) => (data.kind === 'step' ? data.results : []))
    .filter(({ outcomeUnknown }) => outcomeUnknown);
  for (const { toolName } of unknown) {
    expect(['pay', 'ask', 'hidden', 'call_tool'], at).toContain(toolName);
  }

  // Every task that was begun was told of, once.
  const told = segments
    .map(({ data }) => data)
    .filter((data): data is TaskEntry => data.kind === 'task')
    .map(({ toolCallId }) => toolCallId);
  const tasks = calls.filter(({ background }) => background !== undefined);
  expect(
    tasks.map(({ background }) => background),
    at,
  ).not.toContain('running');
  expect([...told].sort(), at).toEqual(tasks.map(({ toolCallId }) => toolCallId).sort());
  expect(await chat.of(TaskFinished), at).toHaveLength(told.length);

  const isSteered = (index: number): boolean =>
    segments[index]?.data.kind === 'user' &&
    segments[index - 1]?.data.runId === segments[index]?.data.runId;
  return {
    ends,
    unknown: unknown.length,
    again,
    told: told.length,
    steered: segments.filter((_, index) => isSteered(index)).length,
    approved: allowed.size,
    stopped: cancelled.size,
    steps: steps.size,
    stepsAgain: [...steps.values()].reduce((sum, times) => sum + times - 1, 0),
  };
}

test.each<[string, Options]>([
  ['die again and again', { hasListener: false }],
  ['die, where another agent has time for each message', { hasListener: true }],
  ['die or are stopped', { hasListener: false, stops: 0.5 }],
  ['are stopped again and again', { hasListener: true, stops: 1 }],
])(
  'a chat whose servers %s is one that the same model gives',
  async (_, options) => {
    const counts: Array<Awaited<ReturnType<typeof check>>> = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const played = await soon(randomChat(seed, options));
      try {
        counts.push(await check(played, seed));
      } finally {
        await soon(played.chat.close());
      }
    }
    // Each of these has happened often.
    for (const what of Object.keys(counts[0] ?? {}) as Array<keyof (typeof counts)[number]>) {
      const total = counts.reduce((sum, count) => sum + count[what], 0);
      // A server that is stopped knows what its tools have done, and tells the next one.
      const isKnown = what === 'unknown' || what === 'stepsAgain';
      if (isKnown && options.stops === 1) expect(total, what).toBe(0);
      else expect(total, what).toBeGreaterThan(10);
    }
  },
  240_000,
);
