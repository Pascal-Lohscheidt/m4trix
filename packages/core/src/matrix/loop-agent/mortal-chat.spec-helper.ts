import { expect } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import type { AgentNetwork, AgentNetworkSetupOptions } from '../agent-network/agent-network.js';
import { soon } from '../agent-network/processes.spec-helper.js';
import {
  type DieAt,
  deployment,
  SECOND,
  type StoreCall,
} from '../agent-network/recovery.spec-helper.js';
import type { RunData } from '../agent-network/run-data.js';
import type { RunOutcome } from '../agent-network/run-lifecycle.js';
import type { OpenRun } from '../agent-network/stores/run-ledger.js';
import type { BusyPolicy } from '../agent-network/when-busy.js';
import { applyChatEvent } from '../chat/apply-chat-event.js';
import {
  conversationOf,
  type StoredChatEvent,
  type Unbound,
  withoutSubAgents,
} from '../chat/chat-history.spec-helper.js';
import type { ChatMessage, ChatToolPart } from '../chat/chat-message.js';
import { chatMessages } from '../chat/chat-messages.js';
import type { ConversationState } from '../chat/conversation.js';
import { ChatEventName, RUN_QUEUED, RUN_RECOVERED } from '../chat/event-names.js';
import {
  ConversationSummarized,
  MessageDiscarded,
  ModelRetried,
  ReasoningDelta,
  TextDelta,
} from '../chat/events.js';
import type { ModelRequest } from '../model/chat-model.js';
import { LoopAgent } from './loop-agent.js';
import { IN_FULL } from './open-chat.spec-helper.js';
import { type StrictModel, strictModel } from './strict-model.spec-helper.js';

/**
 * A chat whose server is killed at any moment, and has another one take its place. All of it happens
 * in `soon(…)`, which lets time pass, with `useFakeProcesses()`.
 */

/** The network of one process. */
export type NetworkFor = (options: AgentNetworkSetupOptions) => AgentNetwork<never>;
/** A process, and when it dies, or is stopped as for a deploy. */
export type Mortal = {
  readonly network: NetworkFor;
  readonly dieAt?: DieAt | undefined;
  readonly stopAt?: ((call: StoreCall) => boolean) | undefined;
};

const scope = { contextId: 'chat' };
const LEASE = 5 * SECOND;

export type Sent = { readonly runId: string; readonly outcome: RunOutcome };

const pause = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves once `check` does not throw any more. */
export async function until<T>(check: () => T | Promise<T>): Promise<T> {
  for (let left = 5_000; ; left--) {
    try {
      return await check();
    } catch (error) {
      if (left === 0) throw error;
    }
    await pause();
  }
}

/** What no store has: there is nothing after it to go on with. */
const isTransient = (name: string): boolean =>
  name === RUN_QUEUED || transient.some((event) => event.name === name);
const transient = [
  TextDelta,
  ReasoningDelta,
  MessageDiscarded,
  ModelRetried,
  ConversationSummarized,
];

const isEnd = ({ name }: { readonly name: string }): boolean =>
  /^m4trix:run\.(completed|failed|cancelled)$/.test(name);

const isHalf = (part: ChatMessage['parts'][number]): boolean => 'streaming' in part;

const isThere = (value: unknown, what: string): void => {
  if (!value) throw new Error(what);
};

/** A chat of processes that share a store, one after the other: `processOf` gives the `n`th, from 0. */
export async function mortalChat(processOf: (n: number) => Mortal) {
  const servers = deployment();
  type Server = Awaited<ReturnType<typeof servers.start>> & {
    /** Whether it takes nothing new, as it is dead or stops. */
    readonly isGone: () => boolean;
    /** Whether nothing is to be heard from it any more, as it is dead or has stopped. */
    readonly isSilent: () => boolean;
    /** Resolves when the page has all from it that there will be. */
    readonly left: Promise<unknown>;
  };
  const all: Server[] = [];
  let started = 0;
  /** Every run that somebody wanted to begin, in whichever conversation. */
  const begun: OpenRun[] = [];
  let live: ReadonlyArray<ChatMessage> = [];
  let last: StoredChatEvent | undefined;
  /** Why the page could not go on with a server that is alive. */
  const broken: unknown[] = [];
  /** The runs that the page has seen something of that is stored. */
  const seen = new Set<unknown>();
  const see = (event: StoredChatEvent): void => {
    const { contextId, runId } = event.meta;
    // The end of a run that never began is not stored either.
    if (!isTransient(event.name) && contextId === 'chat' && (seen.has(runId) || !isEnd(event))) {
      last = event;
      seen.add(runId);
    }
    live = applyChatEvent(live, event);
    const half = live.find(({ runId, parts }) => runId === event.meta.runId && parts.some(isHalf));
    if (event.name === RUN_RECOVERED && half) broken.push(new Error('half a text is left'));
  };
  /**
   * A page that goes on after what it has seen, as one does that has lost its server. Resolves when
   * the stream has ended.
   */
  const follow = ({ app, isDead }: Pick<Server, 'app' | 'isDead'>): Promise<void> =>
    (async () => {
      const from = last ? { after: last.meta as never } : {};
      for await (const event of app.events(scope, { children: true, ...from })) {
        // It is gone, although it still runs here.
        if (isDead()) return;
        see(event as never);
      }
    })().catch((error: unknown) => {
      if (!isDead()) broken.push(error);
    });
  const next = async (): Promise<Server> => {
    const { network, dieAt, stopAt } = processOf(started++);
    // It has seen nothing yet: so it begins with what is there.
    if (!last) for (const event of await servers.events('chat')) see(event as never);
    let [isStopping, hasStopped] = [false, false];
    let isDead = (): boolean => false;
    let stop = (): void => {};
    const isGone = (): boolean => isStopping || isDead();
    const process = await servers.start(network, {
      dieAt: (call) => {
        if (call.name === 'runs.open') begun.push(call.args[0] as OpenRun);
        if (!isGone() && stopAt?.(call)) {
          isStopping = true;
          stop();
        }
        return dieAt?.(call);
      },
      lease: LEASE,
      // Some chats lose one server after the other, on purpose.
      start: { recovery: { maxCrashes: Number.MAX_SAFE_INTEGER } },
    });
    stop = () => {
      void process.app.stop().then(() => {
        hasStopped = true;
      });
    };
    if (isStopping) stop();
    isDead = process.isDead;
    // Whoever is stopped tells its pages what it has, and these come to the next one after that.
    const previous = all.at(-1);
    if (previous && !previous.isDead()) await previous.left;
    const isSilent = (): boolean => hasStopped || isDead();
    const one: Server = { ...process, isGone, isSilent, left: follow(process) };
    all.push(one);
    return one;
  };
  let server = next();
  /** The server of now: where that is dead or stops, another one. */
  const alive = async (): Promise<Server> => {
    const current = server;
    const one = await current;
    if (!one.isGone()) return one;
    if (server === current) server = next();
    return alive();
  };
  const events = async () => (await servers.events('chat')) as ReadonlyArray<StoredChatEvent>;
  const conversation = async (): Promise<ConversationState> => conversationOf(await events());
  const records = async () => {
    const { runs } = servers.store;
    const all = await Promise.all(begun.map(({ key, runId }) => runs?.get(key, runId)));
    const known = all.filter((run) => run !== undefined);
    return [...new Map(known.map((run) => [run.runId, run])).values()];
  };
  let messages = 0;

  return {
    servers,
    alive,
    /**
     * Sends the event as a page does: to the next server when nobody knows whether the last one had
     * it, under the same key. Resolves when the run that has it is over. One that is not `isPatient`
     * is gone with its server, and gets `undefined`.
     */
    async send(
      event: Unbound,
      whenBusy: BusyPolicy = 'queue',
      isPatient = true,
    ): Promise<Sent | undefined> {
      const idempotencyKey = `message-${++messages}`;
      while (true) {
        const { app, isSilent, isGone } = await alive();
        let sent: Sent | undefined;
        let failure: { readonly error: unknown } | undefined;
        void (async () => {
          const run = await app.start(event, { ...scope, idempotencyKey, whenBusy });
          sent = { runId: run.runId, outcome: await run.outcome() };
        })().catch((error: unknown) => {
          failure = { error };
        });
        while (!sent && !failure && !isSilent()) await pause();
        if (failure && !isGone()) throw failure.error;
        if (sent || !isPatient) return sent;
      }
    },
    /** Stops a run, on the next server when nobody knows whether the last one had heard of it. */
    async stop(runId: string): Promise<void> {
      while (true) {
        const { app, isSilent, isGone } = await alive();
        let isDone = false;
        let failure: { readonly error: unknown } | undefined;
        app.cancel(runId).then(
          () => {
            isDone = true;
          },
          (error: unknown) => {
            failure = { error };
          },
        );
        while (!isDone && !failure && !isSilent()) await pause();
        if (failure && !isGone()) throw failure.error;
        if (isDone && !isGone()) return;
      }
    },
    /** All that the conversation has. */
    events,
    of: async <P>({
      name,
    }: {
      readonly name: string;
      readonly make: (payload: never) => { payload: P };
    }): Promise<P[]> =>
      (await events()).flatMap((event) => (event.name === name ? [event.payload as P] : [])),
    conversation,
    /** What the page shows, once that is what one shows that is loaded now. */
    async page(): Promise<ReadonlyArray<ChatMessage>> {
      return until(async () => {
        await alive();
        if (broken.length > 0) throw broken[0];
        const loaded = JSON.stringify(sorted(chatMessages(await conversation(), IN_FULL)));
        const followed = JSON.stringify(sorted(withoutSubAgents(live)));
        isThere(loaded === followed, `the page shows ${followed}, and loaded again ${loaded}`);
        return live;
      });
    },
    /** What the page shows now. */
    live: () => live,
    /** Resolves once no run of any conversation is under way. */
    async quiet(): Promise<void> {
      await until(async () => {
        const { network } = await alive();
        const open = (await records()).flatMap((run) => (run.open ? [run.runId] : []));
        isThere(open.length === 0, `still at work: ${open}`);
        const { inLine } = await network.getRunPlaces().inspect();
        isThere(inLine === 0, `${inLine} wait in line`);
      });
    },
    /** How many runs there were, in all conversations. */
    begun: async (): Promise<number> => (await records()).length,
    /** How many tasks the sub-agent `name` was given: runs that began, whatever became of them. */
    async tasksOf(name: string): Promise<number> {
      const events = (await records()).map(({ data }) => (data as RunData).start.name);
      return events.filter((event) => event === `chat.task.${name}`).length;
    },
    /** How many processes there were. */
    started: () => started,
    /** Stops all of them, also those that are dead, so that nothing goes on. */
    async close(): Promise<void> {
      for (const { resume } of all) resume();
      await Promise.all(all.map(({ app }) => app.stop()));
    },
  };
}
export type MortalChat = Awaited<ReturnType<typeof mortalChat>>;

/** The same with the fields of each object in order. */
const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== 'object' || value === null) return value;
  const fields = Object.entries(value).filter(([, field]) => field !== undefined);
  return Object.fromEntries(
    fields.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]),
  );
};

/** The calls of tools on a page. */
export const callsOn = (messages: ReadonlyArray<ChatMessage>): ChatToolPart[] =>
  messages
    .flatMap(({ parts }) => [...parts])
    .filter((part): part is ChatToolPart => part.type === 'tool-call');

const onceFor: Readonly<Record<string, string>> = {
  [ChatEventName.toolStarted]: 'toolCallId',
  [ChatEventName.toolFinished]: 'toolCallId',
  [ChatEventName.taskFinished]: 'toolCallId',
  [ChatEventName.assistantStep]: 'messageId',
  [ChatEventName.assistantMessage]: 'messageId',
};

/** What a log has twice that it is to have once: what became of a call, a message, an end. */
export function twiceIn(events: ReadonlyArray<StoredChatEvent>): string[] {
  const seen = new Set<string>();
  return events.flatMap((event) => {
    const { name, payload, meta } = event;
    const field = onceFor[name];
    const id = field
      ? (payload as Record<string, unknown>)[field]
      : isEnd(event)
        ? meta.runId
        : name === ChatEventName.approvalRequested
          ? meta.causationId
          : undefined;
    if (id === undefined) return [];
    const key = `${isEnd(event) ? 'end' : name} ${String(id)}`;
    if (seen.has(key)) return [key];
    seen.add(key);
    return [];
  });
}

/** What a process asks for from time to time, whatever it is at. */
export const isRoutine = ({ name }: StoreCall): boolean =>
  ['runs.claim', 'runs.heartbeat'].includes(name);

/**
 * Plays a chat once, and then again for each call of the store that its first process makes: that is
 * killed right before the call, or right after it. Returns how often. `play` opens the chat, with the
 * network of a process, and is told what happens in it.
 */
export async function killedAtEachCall(
  play: (open: (network: () => NetworkFor) => Promise<MortalChat>, what: string) => Promise<void>,
): Promise<number> {
  const playWith = async (dieAt: DieAt, what: string): Promise<void> => {
    let chat: MortalChat | undefined;
    const open = async (network: () => NetworkFor): Promise<MortalChat> => {
      chat = await mortalChat((n) => ({ network: network(), ...(n === 0 && { dieAt }) }));
      return chat;
    };
    try {
      await soon(play(open, what));
    } catch (error) {
      throw Object.assign(new Error(what), { cause: error });
    } finally {
      await soon(chat?.close() ?? Promise.resolve());
    }
  };
  const calls: StoreCall[] = [];
  const count: DieAt = (call) => {
    if (!isRoutine(call)) calls.push(call);
    return undefined;
  };
  await playWith(count, 'without a crash');
  for (const [at, { name, event = '' }] of calls.entries()) {
    for (const when of ['before', 'after'] as const) {
      let seen = 0;
      const dieAt: DieAt = (call) => (!isRoutine(call) && seen++ === at ? when : undefined);
      await playWith(dieAt, `killed ${when} call ${at}: ${name} ${event}`);
    }
  }
  return calls.length * 2;
}

/** Long enough for all else that goes on: time passes in steps of 100 ms here. */
export const moment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 500));

/** Models that all answer the same: `answer` says what, by the request. */
export const models = (answer: (request: ModelRequest, step: number) => ScriptedTurn) => {
  const all: StrictModel[] = [];
  return {
    make: () => {
      const model = strictModel((request) => {
        const { messages } = request;
        const from = messages.map(({ role }) => role).lastIndexOf('user');
        const steps = messages.slice(from).filter(({ role }) => role === 'assistant');
        return answer(request, steps.length);
      });
      all.push(model);
      return model;
    },
    refused: () => all.flatMap(({ refused }) => [...refused]),
  };
};

/** A play whose agents all have the same `options`, but models of their own. */
export const agents = (
  { make }: ReturnType<typeof models>,
  options: Omit<Parameters<typeof LoopAgent.of>[1], 'model'>,
): NetworkFor => {
  const agent = LoopAgent.of('support', { ...options, model: make() });
  return (setup) => LoopAgent.network(agent as never, setup);
};

/** What is true of every chat: nothing is twice in the log, and every request was valid. */
export const expectWhole = async (chat: MortalChat, { refused }: ReturnType<typeof models>) => {
  expect(refused()).toEqual([]);
  expect(twiceIn(await chat.events())).toEqual([]);
};
/** What came of each call, as the page shows it. */
export const outputsOn = async (chat: MortalChat) =>
  callsOn(await chat.page()).map(({ state, output }) =>
    state === 'outcome-unknown' ? state : output,
  );
