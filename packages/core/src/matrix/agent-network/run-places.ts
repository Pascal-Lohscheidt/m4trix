import { Effect } from 'effect';
import type { NetworkLogger } from '../logger.js';
import {
  type AbandonedRuns,
  abandonedEnd,
  createAbandonedRuns,
  type FoundBy,
} from './abandoned-runs.js';
import { isReport } from './child-ended.js';
import { type ConversationTails, createConversationTails } from './conversation-tail.js';
import type { Envelope, RunMeta } from './envelope.js';
import { storeKeyOf } from './history.js';
import { createOwedReports, type OwedReports } from './owed-reports.js';
import {
  beatOf,
  createOwnership,
  type OnMessage,
  type OwnedRun,
  type Ownership,
} from './ownership.js';
import { createReadersElsewhere, type ReadersElsewhere } from './readers-elsewhere.js';
import {
  isOfRun,
  type RunData,
  type RunResult,
  resultOf,
  startIdOf,
  takerIdOf,
  withdrawnIn,
  withdrawnUnseen,
} from './run-data.js';
import {
  ConversationBusyError,
  DuplicateRunError,
  type EarlierRun,
  RunIdInUseError,
} from './run-errors.js';
import type { RunCancelledPayload } from './run-lifecycle.js';
import { cancelRequest, type StartRequest } from './run-messages.js';
import type { RunInTree } from './run-records.js';
import type { Conversation, RunningRun, RunRegistry } from './run-registry.js';
import { createRunElsewhere, type RunElsewhere } from './runs-elsewhere.js';
import type { Steerer } from './steering.js';
import { askStoreAgain } from './store-attempts.js';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  StoredEvent,
} from './stores/agent-network-store.js';
import { lateAnswerTo } from './stores/bounded-store.js';
import {
  isFencedError,
  type OpenRunResult,
  RunFencedError,
  type RunGuard,
  type RunLedger,
  type RunMessage,
  type RunRecord,
  type RunRef,
  type RunSlot,
} from './stores/run-ledger.js';
import { type ConversationWatch, watchConversation } from './taken-elsewhere.js';
import type { BusyPolicy } from './when-busy.js';

/** How many runs may wait in one conversation. */
export const MAX_WAITING = 100;

/** How often somebody who follows what other processes do looks for that. */
const LOOK_EVERY_MS = 1_000;

/**
 * How often a copy of an event that steers leaves it to the process it came from to begin a run with
 * it, before it does that itself. That process asks for its turn as often as this one looks.
 */
const TURNS_LEFT = 3;

/**
 * Among how many events of a conversation one is looked for that somebody waits for: that is some
 * seconds ago at most, or their client knows more of the run.
 */
const NEWEST_EVENTS = 100;

/** A run that is to begin, and what its place has to know of it. */
export type PlaceRequest = {
  readonly meta: RunMeta;
  readonly principalId: string | undefined;
  /** The event it starts with. */
  readonly event: Envelope;
  /** What the ledger is to know of it. */
  readonly data: RunData;
  /** Whose it is in the ledger. Default: that of the network, for all that have none of their own. */
  readonly ownership?: Ownership | undefined;
  /** The plane of the run. */
  readonly plane?: FoundBy | undefined;
  readonly policy: BusyPolicy;
  /** Its conversation was made for it, so nobody else is there. */
  readonly isAlone: boolean;
  /** Its id was chosen by who starts it, so another run may have it. */
  readonly isIdGiven: boolean;
  /** What the ledger is to know of its `idempotencyKey` (see `ledgerKeyOf`). */
  readonly idempotencyKey?: string | undefined;
  /** The run it is begun in. */
  readonly parent: RunInTree | undefined;
  /**
   * The places of the runs that its request has begun before it in the conversation. They have one
   * turn, all together: it waits for that with them, and goes on next to them then.
   */
  readonly together?: readonly RunPlace[];
  /** Whether it has ended, begun or not. */
  readonly isOver: () => boolean;
  /**
   * Whether it is over here because the app stops, and others go on with it if the ledger has it. That
   * may be so when nobody here believes it: the ledger answers late, or never.
   */
  readonly isLeft?: () => boolean;
  /** Resolves once it has. */
  readonly ended: () => Promise<unknown>;
  /** Told when it has to wait, and then whenever its position (from 1) changes. */
  readonly onWaiting: (position: number) => void;
  /** For an event that steers. While that is on its way into another run, it is not its turn. */
  readonly steerer: Steerer | undefined;
  /** Told when it turns out that another process has the run. */
  readonly onLost: () => void;
  /** For a run that this process has taken over: it has its place already. */
  readonly held?: RunRecord | undefined;
  /** Its end is to be told where it was begun (see `OwedReports`). */
  readonly owesReport?: boolean;
  /** Gets what other processes have sent to the run. */
  readonly onMessage?: OnMessage;
  /** Gets what they have sent and nobody has dealt with, once the run is over. */
  readonly onLeft?: (messages: readonly RunMessage[]) => void;
  /**
   * The event for the run of another process that is in the way: that may take it. `undefined` when it
   * has to stay here.
   */
  readonly toSend?: () => StartRequest | undefined;
  /**
   * For an event that came from another process, which has the same one in line: whoever is first has
   * it.
   */
  readonly copy?:
    | {
        /** Called once it is known who that is. */
        readonly decided: () => void;
        /** Rejects with `ConversationDeletedError` when its conversation was deleted meanwhile. */
        readonly assertWanted: () => Promise<void>;
      }
    | undefined;
};

/** What the ledger says when it is asked for a place, or who knows the answer without it. */
export type PlaceAnswer =
  | OpenRunResult
  /** The run of this process that has the place. */
  | { readonly status: 'busy'; readonly run: RunMeta };

/**
 * The place of a run in its conversation: it is asked for before the run begins, and given back when
 * its end is stored.
 */
export type RunPlace = {
  readonly slot: RunSlot;
  readonly policy: BusyPolicy;
  /**
   * It is for the report of a detached run. That work is done, and nobody sends the report again: no
   * line is too long for it, and no interrupt takes it away before an agent has it.
   */
  readonly isReport: boolean;
  /**
   * Those that came before have a lower one. Runs of one request have the same. It says nothing of
   * runs in other processes: who interrupts those does it to all that are there by then.
   */
  readonly turn: number;
  /** How the ledger knows the run, while it has the place. */
  readonly ref: () => OwnedRun | undefined;
  /** What an event of the run is only stored with: that this process has the run. */
  readonly guard: () => RunGuard;
  /** Whether no other process can have the run by now (see `Ownership`). */
  readonly isHeld: () => true | Promise<boolean>;
  /** Whether it ever had the place; `undefined` while the ledger has not answered. */
  readonly hasBegun: () => boolean | undefined;
  /** A run that goes on here and is in the way of this one: the ledger need not be asked then. */
  readonly busyWith: () => RunMeta | undefined;
  /** Nobody knows yet whether it gets its place: it waits for that, or for the ledger. */
  readonly isPending: () => boolean;
  /** It had to wait, and still does. */
  readonly isWaiting: () => boolean;
  /** When it was told first that it has to wait, in epoch milliseconds. */
  readonly waitingSince: () => number | undefined;
  /**
   * Resolves with `true` once the run has its place, after waiting for it if need be; with `false`
   * when the run was over before. `ask` calls `open`, however often it takes to get an answer.
   * Rejects with `ConversationBusyError`, `RunIdInUseError` or `DuplicateRunError` when it gets none,
   * and with what `ask` rejects with.
   */
  readonly take: (ask: () => Promise<PlaceAnswer>) => Promise<boolean>;
  /** Asks the ledger once, which stores `start` when it opens the run. A transient one is left out. */
  readonly open: (start?: StoredEvent) => Promise<OpenRunResult>;
  /**
   * Gives the place back, and has the ledger store `end`, the run-end event, with that. Rejects when
   * the ledger does, with `RunFencedError` when the run is not this process's any more. Whoever is
   * next in line has its turn once `passOn` is called.
   */
  readonly close: (end: StoredEvent) => Promise<void>;
  readonly passOn: () => void;
  /**
   * Gives the place back, whether the run has it or waits for it: when its end could not be stored, or
   * nobody is left to end it. What other processes have to know of its end is tried again until the
   * store takes it. Resolves after the first time, and never rejects.
   */
  readonly abandon: () => Promise<void>;
  /**
   * Keeps a fact about the run in the ledger. Resolves with what that has under `id`: the first one
   * counts, whichever process it came from. Rejects with `RunFencedError` when this one does not have
   * the run any more.
   */
  readonly note: (id: string, value: unknown) => Promise<unknown>;
  /** Resolves once the ledger has the end of the run, if others have to know of it. */
  readonly settled: () => Promise<void>;
  /**
   * Whether the conversation of the run was deleted, and the run with it: for one that the ledger
   * refuses to write to. If not, another process has it.
   */
  readonly isDeleted: () => Promise<boolean>;
  /** Lets go of the place without a word to the ledger, for which it is not this process's any more. */
  readonly lose: () => void;
  /**
   * Has the ledger store `event` in this run, which has taken it from the one that has the place
   * `from`, and keep in the same step that it did: who starts that one again gets to this one then. A
   * transient event is left out. Rejects with `RunFencedError` when this process does not have the run
   * any more, and with `DuplicateRunError` or `RunIdInUseError` when `from` has the key or the id of
   * another one. Nothing is stored then.
   */
  readonly takeFrom: (from: RunPlace, event?: StoredEvent) => Promise<void>;
  /** Another process has the event as well, or had: its run may take it, and may begin with it. */
  readonly isShared: () => boolean;
  /** This process has sent it there. */
  readonly isSent: () => boolean;
  /** This is what another process has sent (see `PlaceRequest.copy`). */
  readonly isCopy: boolean;
  /** That may still be, so nobody can say here that the run does not begin (see `withdraw`). */
  readonly mayBeTaken: () => boolean;
  /**
   * Has nobody begin the run any more, nor take its event, for the reason given. Resolves with who was
   * faster, if somebody was: the processes that have the event as well say so within three beats. When
   * the store fails it is tried again, and nobody waits for that.
   */
  readonly withdraw: (reason: RunCancelledPayload['reason']) => Promise<EarlierRun | undefined>;
  readonly isBeingWithdrawn: () => boolean;
};

/** A run as somebody asks for it who may know no more than its id. */
export type RunNamed = {
  readonly runId: string;
  readonly principalId?: string | undefined;
  /** Only in this conversation. */
  readonly contextId?: string | undefined;
};

/** The app that asks for a run of another process. */
type AskingApp = {
  readonly ownership?: Ownership | undefined;
  readonly plane?: FoundBy | undefined;
  readonly isStopped: () => boolean;
};

/**
 * Who is in which conversation of a network, and who waits there, on all of its planes. Every run
 * has a place, whoever begins it.
 *
 * Which runs are open is the ledger's to know. This keeps those that wait, one line for each
 * conversation, in the order they came: only the first in line asks the ledger for the place, and it
 * asks again when a run of the conversation is over. So what comes next is decided in one place
 * (`goOnWith`). For a run that goes on in another process it asks again every now and then.
 */
export type RunPlaces = {
  /** A place for a run that is to begin. From here on it has its turn, before all that come later. */
  readonly claim: (request: PlaceRequest) => RunPlace;
  /** The run that was begun with the key, wherever that was. */
  readonly findStarted: (
    idempotencyKey: string,
    principalId: string | undefined,
  ) => Promise<EarlierRun | undefined>;
  /** The events with which the runs would begin that wait in the conversation, in their order. */
  readonly waitingIn: (key: AgentNetworkStoreKey) => readonly Envelope[];
  /**
   * Those of them that a run in the conversation may take instead (see `Steerer`), in their order:
   * none that came after one of which it is not known yet whether it waits.
   */
  readonly steerersIn: (key: AgentNetworkStoreKey) => readonly Steerer[];
  /** Whether there are any in line, in whichever conversation. */
  readonly areSteered: () => boolean;
  /**
   * Cancels what goes on or waits in the conversation, as a run of another process wants it that
   * interrupts. A report that waits is spared (see `RunPlace.isReport`).
   */
  readonly interrupt: (conversation: Conversation) => void;
  /** For the runs of one started app, which stay together when the process is gone. */
  readonly createOwnership: () => Ownership;
  /** The runs that nobody works on. */
  readonly abandoned: AbandonedRuns;
  /** The ends of detached runs that are still to be told. */
  readonly reports: OwedReports;
  /**
   * A run that is not in this process, or not any more, as an app knows it until that `isStopped`.
   */
  readonly elsewhere: (
    run: RunMeta & Conversation & { readonly takenId?: string | undefined },
    app: AskingApp,
  ) => RunElsewhere;
  /**
   * The run if it goes on in another process, which may be over by the time that this resolves; with
   * `isOver` also one that is over. `undefined` at once when no other process has the store.
   */
  readonly reach: (
    run: RunNamed,
    app: AskingApp,
    options?: { readonly isOver?: boolean },
  ) => Promise<RunElsewhere | undefined> | undefined;
  /**
   * What the ledger says of the run: it is `open` as long as it goes on, in whichever process, also
   * when nobody has it as its process has just died. `undefined` for one that it does not know. Not
   * there when no other process has the store.
   */
  readonly recordOf:
    | ((
        run: RunMeta & Conversation,
      ) => Promise<Pick<RunRecord, 'open' | 'parentRunId'> | undefined>)
    | undefined;
  /**
   * The run that has taken the event which the run `run` was to begin with, if another process says
   * so. `undefined` at once when no other process has the store. Without `startId`, the id of that
   * event, one is only found when its id or `idempotencyKey` came from who started it.
   */
  readonly takerOf: (
    run: RunMeta & Conversation,
    startId?: string,
  ) => Promise<RunMeta | undefined> | undefined;
  /**
   * Has nobody begin the run any more, for one that is not in this process: it may wait in the memory
   * of another one, or be on its way there, and the ledger knows nothing of it. Whoever has its event
   * finds that out when it asks for its turn. Resolves with `false` when the run has begun already, or
   * is over. `undefined` at once when no other process has the store.
   */
  readonly keepFromBeginning: (
    run: RunMeta & Conversation,
    app: Pick<AskingApp, 'ownership'>,
  ) => Promise<boolean> | undefined;
  /** What tells of events that other processes store; `undefined` when no other one has the store. */
  readonly tails: ConversationTails | undefined;
  /** Tells other processes which of their runs are read here; `undefined` without any others. */
  readonly readers: ReadersElsewhere | undefined;
  /** For tests: how many runs are open, and how many are in line. */
  readonly inspect: () => Promise<{ readonly open: number; readonly inLine: number }>;
};

/** For what the ledger says no to, and will go on to. */
const isRefusal = (error: unknown): boolean =>
  isFencedError(error) || error instanceof DuplicateRunError || error instanceof RunIdInUseError;

/** What a place holds on to. Not the event: ended runs are remembered with their places. */
type Place = RunPlace & {
  readonly key: AgentNetworkStoreKey;
  /**
   * Sends its event to the run `runId` of another process, unless that has it. `watch` is called
   * before: what becomes of it is seen in the conversation.
   */
  readonly send: (runId: string, watch: () => Promise<void>) => Promise<void>;
  /** It is known what has become of its event, so others may forget it. */
  readonly decide: () => void;
  /** Tells other processes that they need not wait for a run to take its event any more. */
  readonly forgetCopies: () => void;
  /** What the ledger is to know of the run. */
  readonly data: RunData;
  readonly request: Omit<PlaceRequest, 'event' | 'data'>;
};

/** That one run interrupts all that came before it in its conversation. */
type Interruption = {
  /**
   * The run of another process that was in the way has been told. Once is enough: what begins there
   * after that came later.
   */
  isToldElsewhere: boolean;
};

/** A run in line for its conversation. */
type Entry = {
  readonly place: Place;
  readonly event: Envelope;
  /** When it was told that it waits. Until then it may still be refused. */
  since: number | undefined;
  position: number | undefined;
  /** The ledger was asked for its place, and has not answered. */
  isAsking: boolean;
  /** By one that came later: it ends as soon as it has its turn, so it is not in the way. */
  interruptedBy: Interruption | undefined;
  /** The run of another process that has its event. */
  foundIn: string | undefined;
  /** What the ledger has of a run with its event or its id. */
  begun: RunRecord | undefined;
  /** Has it look again whether it is its turn. */
  wake: () => void;
};

/** Those in line for one conversation. The first one may have its place already, but not know it. */
type Line = {
  readonly id: string;
  readonly entries: Entry[];
  /** The run of another process that was in the way when the ledger was asked last. */
  inTheWay: string | undefined;
  /** Done when all are sent that were to go there. */
  sending: Promise<void>;
  /** Sees which of them other processes store. */
  watch: ConversationWatch | undefined;
};

const idOf = (key: AgentNetworkStoreKey): string => JSON.stringify([key.namespace, key.contextId]);

type RunPlacesOptions = {
  readonly ledger: RunLedger;
  /** How long the ledger believes in this process without a sign of life. */
  readonly leaseMs: number;
  /** What has the events of the runs. */
  readonly store: AgentNetworkStore;
  readonly logger: Pick<Required<NetworkLogger>, 'error' | 'warn'>;
  /** What finds the runs of the network in this process. */
  readonly registry: RunRegistry;
  /** All channels of the network. */
  readonly channels: () => readonly string[];
  /** What tells the runs of the network from others in the ledger. Asked with the first run. */
  readonly network: () => string;
};

export function createRunPlaces(options: RunPlacesOptions): RunPlaces {
  const { ledger, leaseMs, store, registry, network, channels, logger } = options;
  /** How often a run asks whether one in another process is over: nobody tells it. */
  const askAgainMs = beatOf(leaseMs);
  const ownerships = new Set<Ownership>();
  const newOwnership = (): Ownership => {
    const ownership = createOwnership({ ledger, network, leaseMs, logger });
    ownerships.add(ownership);
    return ownership;
  };
  const ownershipOfNetwork = newOwnership();
  const reports = createOwedReports();
  const abandoned = createAbandonedRuns({ ownerships, channels, reports, logger });
  const tails = createConversationTails({
    ...{ store, logger },
    everyMs: Math.min(LOOK_EVERY_MS, askAgainMs),
  });
  const lines = new Map<string, Line>();
  const entries = new WeakMap<RunPlace, Entry>();
  /** The last turn that was given to somebody. */
  let turns = 0;
  let steerers = 0;

  /* ─── Who else is there ─── */

  /** The runs going on here that are, or want to be, in the conversation of `place`. */
  const othersIn = ({ request }: Place): RunningRun[] =>
    [...registry.all()].filter(
      ({ meta, principalId, place }) =>
        meta.contextId === request.meta.contextId &&
        principalId === request.principalId &&
        meta.runId !== request.meta.runId &&
        place !== undefined &&
        place.slot !== 'none',
    );

  /** Those of them that have a place there. */
  const holdersIn = (place: Place): RunningRun[] =>
    othersIn(place).filter((other) => other.place?.ref() !== undefined);

  /** Whether the request of `place` has begun the run of `before` as well, and before it. */
  const isTogether = ({ request }: Place, before: RunPlace): boolean =>
    request.together?.includes(before) ?? false;

  /** True when another run of its request has its place. That covers it, so nothing is in its way. */
  const isCovered = ({ request }: Place): boolean =>
    request.together?.some((other) => other.ref() !== undefined) ?? false;

  /** One of those that is in the way of `place`, and not over yet. */
  const goingOnWith = (place: Place): RunningRun | undefined =>
    place.slot === 'exclusive' && !isCovered(place)
      ? holdersIn(place).find(({ run }) => !run.outcome())
      : undefined;
  /** Whether the run `runId` in the conversation of `place` is this process's: then it says when it is over. */
  const isHere = (runId: string, place: Place): boolean =>
    holdersIn(place).some(({ meta }) => meta.runId === runId);

  /**
   * Ends the run of this process that is in the way of `place`, when somebody else has deleted its
   * conversation. It finds out by itself with the next event that it stores, which may be much later.
   */
  const endDeleted = async (place: Place): Promise<void> => {
    const inTheWay = goingOnWith(place);
    // If the store does not say, it is asked again in a moment.
    if (!(await inTheWay?.place?.isDeleted().catch(() => false))) return;
    if (inTheWay) await Effect.runPromise(inTheWay.run.cancel('deleted'));
  };

  /** The line `entry` is in; `undefined` once it has left. */
  const lineWith = (entry: Entry): Line | undefined => {
    const line = lines.get(idOf(entry.place.key));
    return line?.entries.includes(entry) ? line : undefined;
  };

  /** Those in line before `entry`. */
  const aheadOf = (entry: Entry): Entry[] => {
    const inLine = lineWith(entry)?.entries ?? [];
    return inLine.slice(0, inLine.indexOf(entry));
  };

  /**
   * True when the run might wait for ever: for one that waits, over however many steps, for a run
   * that it is begun in. One in line waits for all that are before it. A run may wait for those begun
   * in it, or go on without them: nobody knows, so it counts as waiting.
   */
  const waitsForItself = (entry: Entry): boolean => {
    const above = new Set<string>();
    for (let run = entry.place.request.parent; run; run = run.run.parent) above.add(run.meta.runId);
    if (above.size === 0) return false;

    // Thousands of runs may go on, and many of them wait: each thing is looked up once. All that
    // follows is of one principal.
    const begunIn = new Map<string, RunningRun[]>();
    for (const run of registry.all()) {
      if (!run.parent) continue;
      const children = begunIn.get(run.parent.runId);
      if (children) children.push(run);
      else begunIn.set(run.parent.runId, [run]);
    }
    const holders = new Map<string, RunningRun[]>();
    const inTheWayOf = (waiting: Entry): RunningRun[] => {
      const { meta, principalId } = waiting.place.request;
      const there = holders.get(meta.contextId) ?? holdersIn(waiting.place);
      holders.set(meta.contextId, there);
      const ahead = aheadOf(waiting).map(({ place }) => place.request.meta.runId);
      return [...there, ...ahead.flatMap((runId) => registry.find(runId, principalId) ?? [])];
    };
    const seen = new Set<string>();
    const next = inTheWayOf(entry);
    for (let run = next.pop(); run; run = next.pop()) {
      const { runId } = run.meta;
      if (above.has(runId)) return true;
      if (seen.has(runId) || run.run.outcome()) continue;
      seen.add(runId);
      next.push(...(begunIn.get(runId) ?? []));
      const waiting = run.place && entries.get(run.place);
      if (waiting) next.push(...inTheWayOf(waiting));
    }
    return false;
  };

  /* ─── The lines ─── */

  const lineUp = (place: Place, event: Envelope): Entry => {
    const entry: Entry = {
      place,
      event,
      since: undefined,
      position: undefined,
      isAsking: false,
      interruptedBy: undefined,
      foundIn: undefined,
      begun: undefined,
      wake: () => {},
    };
    entries.set(place, entry);
    if (place.request.steerer) steerers++;
    const id = idOf(place.key);
    const line = lines.get(id) ?? {
      id,
      entries: [],
      inTheWay: undefined,
      sending: Promise.resolve(),
      watch: undefined,
    };
    lines.set(id, line);
    const last = line.entries.filter((other) => isTogether(place, other.place)).pop();
    line.entries.splice(last ? line.entries.indexOf(last) + 1 : line.entries.length, 0, entry);
    return entry;
  };

  /** Has those of its request that come after it look again what has become of it. */
  const wakeThoseWith = (place: Place): void => {
    for (const other of lines.get(idOf(place.key))?.entries ?? []) {
      if (isTogether(other.place, place)) other.wake();
    }
  };

  /** Tells those that wait in the line where they stand, if that is news to them. */
  const tellPositions = (line: Line): void => {
    // Those that are over are about to leave it.
    const inLine = line.entries.filter(
      ({ place, interruptedBy }) => !interruptedBy && !place.request.isOver(),
    );
    const [first] = inLine;
    if (!first) return;
    // The first one is about to begin, unless something is in its way.
    const offset = first.since !== undefined || holdersIn(first.place).length > 0 ? 1 : 0;
    inLine.forEach((entry, index) => {
      // It never goes up, whoever goes on beside the first one or gets in between.
      const position = Math.min(index + offset, entry.position ?? Number.POSITIVE_INFINITY);
      if (entry.since === undefined || entry.position === position) return;
      entry.position = position;
      entry.place.request.onWaiting(position);
    });
  };

  /** What comes next in a conversation, when anything has changed there: whoever came first. */
  const goOnWith = (key: AgentNetworkStoreKey): void => {
    lines.get(idOf(key))?.entries[0]?.wake();
  };

  /** Whoever is behind it in the line moves up. */
  const makeWay = (entry: Entry): void => {
    const line = lineWith(entry);
    if (!line) return;
    line.entries.splice(line.entries.indexOf(entry), 1);
    if (line.entries.length === 0) lines.delete(line.id);
    if (!line.entries.some(({ place }) => place.isSent())) {
      line.watch?.stop();
      line.watch = undefined;
    }
    goOnWith(entry.place.key);
    tellPositions(line);
  };

  const leave = (entry: Entry): void => {
    if (entries.delete(entry.place) && entry.place.request.steerer) steerers--;
    makeWay(entry);
    wakeThoseWith(entry.place);
  };

  /** Sees to it that those in the line that others store leave it, at the latest with the next look. */
  const watchLine = (line: Line, conversation: Conversation): Promise<void> => {
    line.watch ??= watchConversation(tails, conversation, ({ meta: { runId, eventId } }) => {
      const entry = line.entries.find(({ place }) => place.data.start.eventId === eventId);
      if (!entry?.place.isSent()) return;
      entry.foundIn = runId;
      entry.wake();
    });
    return line.watch.begin();
  };

  /**
   * The run in the way may be the one that somebody behind the first in line was to begin: another
   * process had that, too. It does not ask by itself, and as long as it is here, nobody here can go
   * on with that run.
   */
  const findBegun = (line: Line | undefined, inTheWay: RunRecord): void => {
    const entry = line?.entries.find(
      ({ place }) => isOfItsEvent(place, inTheWay) || place.request.meta.runId === inTheWay.runId,
    );
    if (!entry) return;
    entry.begun = inTheWay;
    entry.wake();
  };

  /** Sends those that steer to the run in the way, if that is in another process, in their order. */
  const sendSteerers = (line: Line): void => {
    const { inTheWay } = line;
    if (inTheWay === undefined) return;
    line.sending = line.sending
      .then(async () => {
        for (const { place, since, interruptedBy } of [...line.entries]) {
          if (line.inTheWay !== inTheWay) return;
          if (since === undefined || interruptedBy) continue;
          const { meta, principalId } = place.request;
          const conversation = { contextId: meta.contextId, principalId };
          await place.send(inTheWay, () => watchLine(line, conversation));
        }
      })
      // The first in line asks for its turn again in a moment, and this is done again then.
      .catch(() => {});
  };

  const startWaiting = (entry: Entry): void => {
    const line = lineWith(entry);
    if (!line) return;
    const isNew = entry.since === undefined;
    entry.since ??= Date.now();
    tellPositions(line);
    if (isNew) wakeThoseWith(entry.place);
  };

  /** Refuses a run that has to wait and must not. `runId` is the one that is in its way. */
  const assertMayWait = (entry: Entry, runId: string | undefined): void => {
    const { meta, policy } = entry.place.request;
    const ahead = aheadOf(entry);
    const refuse = (why?: string): never => {
      const first = ahead[0]?.place.request.meta.runId;
      const goingOn = holdersIn(entry.place)[0]?.meta.runId ?? lineWith(entry)?.inTheWay;
      const inTheWay = runId ?? goingOn ?? first;
      throw new ConversationBusyError(meta.contextId, inTheWay as string, why);
    };
    if (policy === 'reject') refuse();
    if (waitsForItself(entry)) {
      refuse(
        'that waits for a run this one is begun in, so they could wait for each other forever',
      );
    }
    // Nobody could be told that here.
    if (entry.place.isReport || entry.place.isCopy) return;
    const waiting = ahead.filter(
      ({ place, since, interruptedBy }) => since !== undefined && !place.isReport && !interruptedBy,
    );
    if ((policy === 'queue' || policy === 'steer') && waiting.length >= MAX_WAITING) {
      refuse(`${MAX_WAITING} runs wait there already`);
    }
  };

  /** The report of a detached run that no agent has yet. */
  const isSpared = (place: RunPlace): boolean => place.isReport && place.isPending();

  /**
   * Cancels them. Who has no place yet has its turn all the same, and ends there: so its event is in
   * the conversation, before that of the run that interrupts.
   */
  const interrupt = (those: readonly RunningRun[], by: Interruption): void => {
    const isPending = ({ place }: RunningRun): boolean => place?.isPending() ?? false;
    for (const { run, place } of those.filter(isPending)) {
      const entry = place && entries.get(place);
      // Not a second time, if it is still there when the same one looks again.
      if (entry?.interruptedBy) continue;
      run.endAtStart(() => 'interrupted');
      if (!entry) continue;
      entry.interruptedBy = by;
      entry.wake();
    }
    for (const { run, place } of those.filter((it) => !isPending(it))) {
      // It has just been refused, which it is about to say.
      if (place?.hasBegun() === false) continue;
      Effect.runFork(run.cancel('interrupted'));
    }
  };

  /** Those that came before `entry`: in their place, in line, or just beginning. */
  const interruptThoseBefore = (entry: Entry, by: Interruption): void => {
    const line = lineWith(entry);
    // It is interrupted itself.
    if (!line || entry.interruptedBy) return;
    // Its turn comes before theirs all the same, unless one may have its place already.
    const spared = aheadOf(entry).filter(({ place, isAsking }) => !isAsking && isSpared(place));
    const next = line.entries.filter((it) => !spared.includes(it));
    next.splice(next.indexOf(entry) + 1, 0, ...spared);
    line.entries.splice(0, line.entries.length, ...next);
    interrupt(
      othersIn(entry.place).filter(
        ({ place }) => place !== undefined && place.turn < entry.place.turn && !isSpared(place),
      ),
      by,
    );
  };

  /** Has the process of the run `runId` interrupt it. `false`: the run is over, or nobody knows. */
  const interruptElsewhere = (key: AgentNetworkStoreKey, runId: string): Promise<boolean> =>
    ledger
      .send(key, runId, { id: crypto.randomUUID(), body: cancelRequest(runId, 'interrupted') })
      // It asks for its place again, and does this again then.
      .catch(() => false);

  /** Asks for the place with `ask`, and again when what is in its way is nobody's run any more. */
  const askFor = async (
    { request: { ownership = ownershipOfNetwork, plane, isOver } }: Place,
    ask: () => Promise<PlaceAnswer>,
  ): Promise<PlaceAnswer> => {
    let last: string | undefined;
    for (;;) {
      const answer = await ask();
      const { status, run } = answer;
      if (status !== 'busy' || !('open' in run && abandoned.has(run))) return answer;
      // Somebody else may have ended it meanwhile: then the next answer says so.
      const isEnded = await abandoned.end(run, ownership, plane);
      if (isOver() || (!isEnded && last === run.runId)) return answer;
      last = run.runId;
    }
  };

  const earlierRunOf = ({ runId, key, data }: RunRecord): EarlierRun => {
    const taker = takerIdOf(data);
    return {
      runId: taker ?? runId,
      contextId: key.contextId,
      startId: startIdOf(data) as string,
      isTaker: taker !== undefined,
      withdrawn: withdrawnIn(data),
    };
  };

  const findStarted: RunPlaces['findStarted'] = async (idempotencyKey, principalId) => {
    const { namespace } = storeKeyOf({ contextId: '', principalId });
    const found = await ledger.find({ namespace, network: network(), idempotencyKey });
    return found && earlierRunOf(found);
  };

  /** Whether the record is about the event that the run of `place` is to begin with. */
  const isOfItsEvent = ({ data }: Place, record: RunRecord): boolean =>
    startIdOf(record.data) === data.start.eventId;

  /** Whether the record is not of a run, but says which one has taken the event of `place`. */
  const saysWhoTook = (place: Place, record: RunRecord): boolean =>
    takerIdOf(record.data) !== undefined && isOfItsEvent(place, record);

  /** Whether another process was asked to cancel the run of `place`, and knew no more than its id. */
  const isWithdrawnUnseen = ({ request: { meta } }: Place, { key, data }: RunRecord): boolean =>
    withdrawnIn(data) !== undefined &&
    startIdOf(data) === undefined &&
    key.contextId === meta.contextId;

  /** Why the run gets no place: `other` has its key or its id, or another process has its event. */
  const refusalOf = (place: Place, other: RunRecord): DuplicateRunError | RunIdInUseError => {
    const { meta, idempotencyKey } = place.request;
    const isSameStart = idempotencyKey !== undefined && other.idempotencyKey === idempotencyKey;
    const mayHaveIt = place.isShared() || takerIdOf(other.data) !== undefined;
    // Of one that nobody was told of yet, whoever starts it hears that there is none.
    const isWithdrawn = isWithdrawnUnseen(place, other) && (place.isShared() || place.isWaiting());
    if (!isSameStart && !isWithdrawn && !(mayHaveIt && isOfItsEvent(place, other))) {
      return new RunIdInUseError(meta.runId);
    }
    place.decide();
    // Nobody has told those yet that this process has sent its event to.
    if (isWithdrawn) place.forgetCopies();
    return new DuplicateRunError(earlierRunOf(other));
  };

  /** For a run that does not ask for its place yet: throws when another one has its key or its id. */
  const assertIsNew = async (place: Place): Promise<void> => {
    const { key, request } = place;
    const { meta, idempotencyKey, isIdGiven } = request;
    const wanted = {
      namespace: key.namespace,
      network: network(),
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      ...(isIdGiven && { runId: meta.runId }),
    };
    const other = await askStoreAgain(
      () => ledger.find(wanted),
      () => !request.isOver(),
    );
    if (other) throw refusalOf(place, other);
  };

  /** Resolves with `true` once the run in line has its place, with `false` when it is over before. */
  const awaitTurn = async (entry: Entry, ask: () => Promise<PlaceAnswer>): Promise<boolean> => {
    const { place } = entry;
    const { request } = place;
    const { policy, isOver, isIdGiven, idempotencyKey, ended, together = [], steerer } = request;
    const isFirst = (): boolean => lineWith(entry)?.entries[0] === entry;
    const interruption = policy === 'interrupt' ? { isToldElsewhere: false } : undefined;
    // Both are looked at when it asks. When it waits or ends others before, that comes too late.
    if (isIdGiven || idempotencyKey !== undefined) {
      const isTooLate =
        !isFirst() || (interruption && othersIn(place).length > 0) || goingOnWith(place);
      if (isTooLate) await assertIsNew(place);
    }
    let isWatched = false;
    /** How often a copy has left its turn to who has sent it, since it asked for that itself. */
    let left = 0;
    for (;;) {
      // From before it looks: whatever changes from here on wakes it.
      const changed = new Promise<void>((resolve) => {
        entry.wake = resolve;
      });
      if (isOver()) return false;
      if (entry.begun && !steerer?.isMoving()) throw refusalOf(place, entry.begun);
      if (entry.foundIn !== undefined && !steerer?.isMoving()) {
        place.decide();
        const { runId, contextId } = request.meta;
        const startId = place.data.start.eventId;
        const isTaker = entry.foundIn !== runId;
        throw new DuplicateRunError({ runId: entry.foundIn, contextId, startId, isTaker });
      }
      const mayGoIn = isCovered(place);
      /** One of its request that has the turn for this one, too, and has not had it yet. */
      const leader = mayGoIn ? undefined : together.find((other) => other.isPending());
      if (interruption && !mayGoIn && !leader) {
        if (entry.since === undefined) assertMayWait(entry, undefined);
        interruptThoseBefore(entry, interruption);
      }
      let inTheWay: string | undefined;
      const isItsTurn = mayGoIn || (isFirst() && !leader);
      // One that is interrupted only ends there, and it does not matter in which process.
      const isLeft =
        place.isCopy && !entry.interruptedBy && !goingOnWith(place) && left < TURNS_LEFT;
      if (isItsTurn && isLeft) {
        try {
          await assertIsNew(place);
          left++;
        } catch (error) {
          // If it is the store that fails, it looks again in a moment.
          if (isRefusal(error)) throw error;
        }
      } else if (isItsTurn && !steerer?.isMoving() && !place.isBeingWithdrawn()) {
        // Any other asks at once: who comes after it counts on that.
        if (request.copy && !goingOnWith(place)) await request.copy.assertWanted();
        const { status, run } = await askFor(place, ask);
        if (status === 'opened') return true;
        if (status === 'duplicate') throw refusalOf(place, run);
        if (isOver()) return false;
        inTheWay = run.runId;
        left = 0;
        if ('open' in run) findBegun(lineWith(entry), run);
      }
      if (entry.since === undefined && !leader) assertMayWait(entry, inTheWay);
      if (!isWatched) {
        isWatched = true;
        ended().then(() => entry.wake());
      }
      // It is said to wait when that one is: it may have its place in a moment, and this one with it.
      if (!leader || leader.isWaiting()) startWaiting(entry);
      const other = inTheWay === undefined || isHere(inTheWay, place) ? undefined : inTheWay;
      const line = lineWith(entry);
      if (line) {
        if (inTheWay !== undefined) line.inTheWay = other;
        sendSteerers(line);
      }
      // The one that interrupts may be behind it in the line, and does not see what is in the way.
      const by = interruption ?? entry.interruptedBy;
      if (other !== undefined && by && !by.isToldElsewhere) {
        by.isToldElsewhere = await interruptElsewhere(place.key, other);
      }
      const isToLook = other !== undefined || (isItsTurn && isLeft);
      const isHeldUpHere = ledger.durable && isItsTurn && goingOnWith(place) !== undefined;
      const look = isHeldUpHere ? () => endDeleted(place).then(entry.wake) : entry.wake;
      const timer = isToLook || isHeldUpHere ? setTimeout(look, askAgainMs) : undefined;
      await changed;
      clearTimeout(timer);
    }
  };

  /** Closes the record that says who took an event: now, or as soon as the store takes that. */
  const closeTaken = (ownership: Ownership, record: RunRecord): Promise<void> =>
    ownership.settle(record, () => ownership.close(record));

  /**
   * Has the ledger say that the run was cancelled before it began. Resolves with what it has of it:
   * that, or somebody was faster.
   */
  const storeWithdrawn = async (
    ownership: Ownership,
    run: Pick<RunRef, 'key' | 'runId'> & { readonly data: unknown },
    reason: RunCancelledPayload['reason'],
  ): Promise<RunRecord> => {
    const { run: found } = await ownership.open({ ...run, slot: 'none' }, () => {});
    if (withdrawnIn(found.data) !== undefined && found.open) {
      const result: RunResult = { status: 'cancelled', payload: { reason } };
      await ownership.close(found, { result });
    }
    return found;
  };

  /* ─── One place ─── */

  const slotOf = ({ policy, parent, meta }: Place['request']): RunSlot => {
    // The place of the run above covers it: to wait for that would never end.
    for (let above = parent; above; above = above.run.parent) {
      if (above.meta.contextId === meta.contextId) return 'none';
    }
    return policy === 'parallel' ? 'shared' : 'exclusive';
  };

  const claim = ({ event, data, held, ...request }: PlaceRequest): RunPlace => {
    const { meta, principalId, parent, together = [], idempotencyKey } = request;
    const { ownership = ownershipOfNetwork } = request;
    const { runId } = meta;
    const key = storeKeyOf({ contextId: meta.contextId, principalId });
    const slot = slotOf(request);
    /** As this process opens it. Who claims it, this process as well, has it in a later epoch. */
    const self = { key, runId, data, epoch: 1 };
    let ref: OwnedRun | undefined = held;
    /** The ledger was asked, and has not answered: the run may be open all the same. */
    let isUnanswered = false;
    /** How many of its answers were lost for good. */
    let unknowns = 0;
    let isOpen = held !== undefined;
    let isAbandoned = false;
    let isLost = false;
    /** The ledger did not have it when it was over here. */
    let isToldAlone = false;
    let isPending = held === undefined;
    /** The event that ends it, as soon as there is one: no other one may be stored then. */
    let endedWith: StoredEvent | undefined;
    let since: number | undefined;
    /** The event it starts with, until it takes its place. */
    let notTaken: Envelope | undefined = held ? undefined : event;
    /** The runs of other processes that the event was sent to, and those that need not get it again. */
    const sentTo = new Set<string>();
    const arrivedAt = new Set<string>();
    /** Settled once the store has answered whether it has what was sent last. */
    let sending: Promise<unknown> = Promise.resolve();
    let isDecided = false;
    let withdrawing: Promise<EarlierRun | undefined> | undefined;

    /**
     * Whether the record is of this run, in whichever process. Another one may have its id, or have
     * taken its event.
     */
    const isOwn = (record: RunRecord): boolean => isOfItsEvent(place, record) && isOfRun(record);

    /** How the ledger knows the run, also when it has not answered. */
    const findOpened = async (): Promise<OwnedRun | undefined> => {
      if (ref || !isUnanswered) return ref;
      const record = await ledger.get(key, runId);
      if (ref || !record) return ref;
      if (isOwn(record)) {
        if (!ownership.has(record)) throw new RunFencedError(runId);
        return { ...self, owner: record.owner, rootRunId: record.rootRunId };
      }
      if (saysWhoTook(place, record)) leaveToTaker(record);
      return undefined;
    };

    /** Closes the run where it may be open. It never was, when the ledger does not know it. */
    const closeWith = async (event?: StoredEvent): Promise<void> => {
      if (!isOpen && !isUnanswered) return;
      const result = event && resultOf(event);
      // It may come into the ledger after its end was told, by this process alone.
      const isTold = isToldAlone && !reports.has(runId);
      const owed = request.owesReport && ledger.durable && !isTold ? result : undefined;
      if (owed) reports.expect(ownership, { key, runId, data }, owed);
      try {
        let known: number;
        do {
          known = unknowns;
          ref = await findOpened();
        } while (!ref && known !== unknowns);
      } catch (error) {
        if (isFencedError(error)) reports.forget(runId);
        throw error;
      }
      if (ref) {
        if (owed) await reports.owe(ownership, { ...ref, data }, owed);
        const left = await ownership.close(ref, event && { event, result });
        if (left.length > 0) request.onLeft?.(left);
      } else {
        ownership.forget(self);
        reports.tellAlone(runId);
        isToldAlone = true;
      }
      isOpen = false;
      isUnanswered = false;
    };

    /** Closes it now, or as soon as the store takes that. */
    const settle = (): Promise<void> => {
      if (!isOpen && !isUnanswered) return Promise.resolve();
      if (ledger.durable) {
        endedWith ??= abandonedEnd(
          { ...meta, principalId, parentRunId: parent?.meta.runId },
          channels(),
        );
      }
      // Without others that have to know, what counts is that the place is free.
      return ownership.settle(ref ?? self, () => closeWith(ledger.durable ? endedWith : undefined));
    };

    /** The ledger has it although it is over here: somebody has to end it, or to go on with it. */
    const settleLate = (): void => {
      if (!request.isLeft?.()) void settle();
      // As one of this process it is given to others with all that this one has.
      else if (ref) ownership.hold(ref, () => {});
    };

    /** Another run has the event: the answer to that call of `takeFrom` was lost. */
    const leaveToTaker = (record: RunRecord): void => {
      ownership.forget(self);
      if (record.open) void closeTaken(ownership, record);
    };

    /** The ledger says after all that it opened the run, when nobody waited for that any more. */
    const learnLate = ({ status, run }: OpenRunResult): void => {
      if (status !== 'opened' || ref) return;
      if (!isOwn(run)) {
        leaveToTaker(run);
        return;
      }
      ref = run;
      if (isUnanswered) return;
      if (place.isPending() && lines.get(idOf(key))?.entries[0]?.place === place) {
        // It waits, and asks again: the ledger says the same once more.
        isUnanswered = true;
        goOnWith(key);
        return;
      }
      // It is over here, and everybody was told that it never began.
      isOpen = true;
      settleLate();
    };

    /**
     * Has nobody else begin the run or take its event from here on, where it was sent. Resolves with
     * whether there is still anybody who might have.
     */
    const cancelCopies = async (reason: RunCancelledPayload['reason']): Promise<boolean> => {
      // Who is told to cancel something it does not have forgets that.
      await sending;
      const telling = [...sentTo].map((other) =>
        ledger
          .send(key, other, { id: crypto.randomUUID(), body: cancelRequest(runId, reason) })
          .catch(() => false),
      );
      return (await Promise.all(telling)).includes(true);
    };

    /**
     * Has them say themselves what has become of it. An agent that takes the event does not ask the
     * ledger first: it would go on with one that was taken back.
     */
    const awaitCopies = async (reason: RunCancelledPayload['reason']): Promise<void> => {
      const areThere = await cancelCopies(reason);
      for (let asked = 0; areThere && asked < TURNS_LEFT; asked++) {
        await new Promise<void>((resolve) => setTimeout(resolve, askAgainMs));
        if (await ledger.get(key, runId).catch(() => undefined)) return;
      }
    };

    /** That call has failed in the end: the ledger may have opened the run since it was asked. */
    const lookAgain = (): void => {
      if (ref) return;
      isUnanswered = true;
      unknowns++;
      if (place.request.isOver()) settleLate();
    };

    const place: Place = {
      key,
      data,
      request: { ...request, isOver: () => isAbandoned || request.isOver() },
      slot,
      policy: request.policy,
      isReport: isReport(event),
      // One that began in another process was there before all that began here.
      turn: held
        ? 0
        : (together.find((other) => other.isPending() || other.ref())?.turn ?? ++turns),
      ref: () => (isOpen ? ref : undefined),
      guard: () => ({ runId, epoch: ref?.epoch ?? 1, owner: ownership.owner() }),
      isHeld: () => ownership.isHeld(ref ?? self),
      hasBegun: () => ref !== undefined || (isUnanswered ? undefined : false),
      busyWith: () => goingOnWith(place)?.meta,
      isPending: () => isPending && !place.request.isOver(),
      isWaiting: () => entries.get(place)?.since !== undefined,
      waitingSince: () => since ?? entries.get(place)?.since,
      isCopy: request.copy !== undefined,
      isShared: () => place.isCopy || place.isSent(),
      mayBeTaken: () => place.isShared() && !isDecided && !withdrawing && !isLost && !ref,
      isBeingWithdrawn: () => withdrawing !== undefined,
      forgetCopies: () => void cancelCopies('requested'),
      decide: () => {
        isDecided = true;
        request.copy?.decided();
      },

      isSent: () => sentTo.size > 0,
      send: async (other, watch) => {
        /** Else a run of this process has it, or is about to. */
        const mayBeSent = (): boolean =>
          !isDecided && !withdrawing && !arrivedAt.has(other) && request.steerer?.isFree() === true;
        const body = mayBeSent() ? request.toSend?.() : undefined;
        if (!body) return;
        await watch();
        if (!mayBeSent()) return;
        // Also when nobody knows whether it got there.
        sentTo.add(other);
        const sent = ledger.send(key, other, { id: data.start.eventId, body });
        sending = sent.catch(() => {});
        await sent;
        arrivedAt.add(other);
      },

      withdraw: (reason) => {
        const record = { key, runId, data: { ...data, withdrawn: reason } };
        const keepOthersOut = async (): Promise<EarlierRun | undefined> => {
          const run = await storeWithdrawn(ownership, record, reason);
          if (withdrawnIn(run.data) !== undefined) return undefined;
          return isOwn(run) && ownership.has(run) ? undefined : earlierRunOf(run);
        };
        withdrawing ??= (async () => {
          let faster: EarlierRun | undefined;
          if (reason === 'deleted') {
            // No record of it is to stay. Who has the event as well finds that out by itself.
            place.decide();
            return undefined;
          }
          // A process that stops does not wait for others. And the run that might take the event of
          // an interrupted one is interrupted, too.
          if (reason !== 'shutdown' && reason !== 'interrupted') await awaitCopies(reason);
          await ownership.settle(record, async () => {
            faster = await keepOthersOut();
            place.decide();
            place.forgetCopies();
          });
          return faster;
        })();
        return withdrawing;
      },

      take: async (ask) => {
        const start = notTaken;
        notTaken = undefined;
        let entry = entries.get(place);
        try {
          if (!entry) {
            if (place.request.isOver()) return false;
            const { status, run } = await askFor(place, ask);
            if (status === 'opened') return true;
            if (status === 'duplicate') throw refusalOf(place, run);
            // Somebody else begins runs in the conversation that was made for this one.
            entry = lineUp(place, start as Envelope);
          }
          return await awaitTurn(entry, ask);
        } finally {
          isPending = false;
          since = entry?.since;
          if (entry) leave(entry);
          else wakeThoseWith(place);
        }
      },

      open: async (start) => {
        const above = parent?.run.place;
        const parentRef = above?.ref();
        // What is begun in a run that this process has lost would belong to nobody.
        if (parent && above && !parentRef) throw new RunFencedError(parent.meta.runId);
        isUnanswered = true;
        const entry = entries.get(place);
        if (entry) entry.isAsking = true;
        try {
          const answer = await ownership.open(
            {
              key,
              runId,
              ...(start && { start }),
              slot: isCovered(place) ? 'shared' : slot,
              ...(idempotencyKey !== undefined && { idempotencyKey }),
              ...(parentRef && { parent: parentRef }),
              data,
            },
            request.onLost,
            request.onMessage,
          );
          isUnanswered = false;
          if (saysWhoTook(place, answer.run)) {
            leaveToTaker(answer.run);
            return { ...answer, status: 'duplicate' };
          }
          isOpen = answer.status === 'opened';
          if (isOpen) {
            ref = answer.run;
            place.decide();
          }
          if (isOpen && isLost) {
            // It is over here.
            settleLate();
            throw new RunFencedError(runId);
          }
          return answer;
        } catch (error) {
          lateAnswerTo(error)?.then((answer) => learnLate(answer as OpenRunResult), lookAgain);
          // It had the place for a moment.
          goOnWith(key);
          throw error;
        } finally {
          if (entry) {
            entry.isAsking = false;
            // It may have its turn before this one, if that is a report that has to wait.
            lineWith(entry)?.entries[1]?.wake();
          }
        }
      },

      close: (end) => {
        endedWith ??= end;
        return closeWith(end);
      },
      passOn: () => goOnWith(key),

      abandon: async () => {
        isAbandoned = true;
        const entry = entries.get(place);
        // One that was over before it asked for its place has nobody to leave the line for it.
        if (entry && notTaken) leave(entry);
        entry?.wake();
        await settle();
        goOnWith(key);
      },

      note: async (id, value) => {
        if (!isOpen || !ref) throw new RunFencedError(runId);
        return ledger.note(ref, id, value);
      },
      settled: () => ownership.settled(ref ?? self),
      isDeleted: async () => {
        const record = await ledger.get(key, runId);
        // Its id may be that of a new run by now.
        return !record || !isOwn(record);
      },
      lose: () => {
        isLost = true;
        isOpen = false;
        isUnanswered = false;
        ownership.forget(ref ?? self);
        reports.forget(runId);
        goOnWith(key);
      },
      takeFrom: async (from, start) => {
        const { request, data } = from as Place;
        const takenRun = { key, runId: request.meta.runId, data: { ...data, takenBy: runId } };
        if (!isOpen || !ref) throw new RunFencedError(runId);
        const { idempotencyKey } = request;
        try {
          const answer = await ownership.open(
            {
              ...takenRun,
              ...(start && { start }),
              slot: 'none',
              ...(idempotencyKey !== undefined && { idempotencyKey }),
              parent: ref,
            },
            () => {},
          );
          const { run } = answer;
          // Not whether it was opened now: the answer to an earlier call may have come too late, and
          // it was closed then, or that call was for another run, which has the event.
          const isStored = takerIdOf(run.data) === runId && saysWhoTook(from as Place, run);
          if (!isStored) throw refusalOf(from as Place, run);
          if (run.open) await closeTaken(ownership, run);
          (from as Place).decide();
          (from as Place).forgetCopies();
        } catch (error) {
          /** The store may have done it all the same, now or later. */
          const look = (): void => {
            void ownership.settle(takenRun, async () => {
              const record = await ledger.get(key, takenRun.runId);
              if (record?.open && saysWhoTook(from as Place, record)) await ownership.close(record);
            });
          };
          if (isRefusal(error)) ownership.forget(takenRun);
          else look();
          lateAnswerTo(error)?.then(look, look);
          throw error;
        }
      },
    };
    if (held) ownership.hold(held, request.onLost, request.onMessage);
    else if (slot === 'exclusive' && !request.isAlone && !isCovered(place)) lineUp(place, event);
    return place;
  };

  /** Without those that are over, or taken by another run, and about to leave the line. */
  const entriesIn = (key: AgentNetworkStoreKey): readonly Entry[] =>
    (lines.get(idOf(key))?.entries ?? []).filter(({ place }) => !place.request.isOver());

  const elsewhere: RunPlaces['elsewhere'] = (
    run,
    { ownership = ownershipOfNetwork, plane, isStopped },
  ) =>
    createRunElsewhere({
      ledger,
      endAbandoned: async (record) =>
        abandoned.has(record) && (await abandoned.end(record, ownership, plane)),
      store,
      run,
      tails,
      registry,
      beatMs: askAgainMs,
      leaseMs,
      logger,
      isStopped,
    });

  const recordOf = async (run: RunNamed): Promise<RunRecord | undefined> => {
    const { runId, contextId, principalId } = run;
    const { namespace } = storeKeyOf({ contextId: '', principalId });
    const key = { namespace, ...(contextId !== undefined && { contextId }) };
    const record = await ledger.get(key, runId);
    // Another network that shares the store has runs of its own.
    return record?.network === network() ? record : undefined;
  };

  const reach = async (
    run: RunNamed,
    app: AskingApp,
    { isOver = false }: { readonly isOver?: boolean } = {},
  ): Promise<RunElsewhere | undefined> => {
    const { runId, principalId } = run;
    const record = await recordOf(run);
    // What says who has taken an event is no run. One that was withdrawn is over.
    if (!record || takerIdOf(record.data) !== undefined) return undefined;
    if (!isOver && !(record.open && isOfRun(record))) return undefined;
    const { contextId } = record.key;
    return elsewhere({ runId, contextId, ...(principalId !== undefined && { principalId }) }, app);
  };

  const takerOf = async (
    run: RunMeta & Conversation,
    startId?: string,
  ): Promise<RunMeta | undefined> => {
    const { contextId } = run;
    const taker = takerIdOf((await recordOf(run))?.data);
    if (taker !== undefined) return { runId: taker, contextId };
    if (startId === undefined) return undefined;
    // There is no record when nobody chose the ids: then it is one of the newest events.
    const { events } = await store.readContext(storeKeyOf(run), { limit: NEWEST_EVENTS });
    const taken = events.find(({ meta }) => meta.eventId === startId && meta.runId !== run.runId);
    return taken && { runId: taken.meta.runId, contextId };
  };

  const keepFromBeginning = async (
    run: RunMeta & Conversation,
    { ownership = ownershipOfNetwork }: Pick<AskingApp, 'ownership'>,
  ): Promise<boolean> => {
    const reason = 'requested';
    const withdrawn = { key: storeKeyOf(run), runId: run.runId, data: withdrawnUnseen(reason) };
    const store = (): Promise<RunRecord> => storeWithdrawn(ownership, withdrawn, reason);
    try {
      return withdrawnIn((await store()).data) !== undefined;
    } catch (error) {
      // Who asked for it may be gone before the store is back.
      void ownership.settle(withdrawn, store);
      throw error;
    }
  };

  return {
    claim,
    abandoned,
    reports,
    findStarted,
    waitingIn: (key) =>
      entriesIn(key)
        .filter(({ since }) => since !== undefined)
        .map(({ event }) => event),
    steerersIn: (key) => {
      const steering = entriesIn(key).filter(({ place }) => place.request.steerer !== undefined);
      const unsure = steering.findIndex(({ since }) => since === undefined);
      return steering
        .slice(0, unsure < 0 ? undefined : unsure)
        .flatMap(({ place }) => place.request.steerer ?? []);
    },
    areSteered: () => steerers > 0,
    interrupt: ({ contextId, principalId }) => {
      const those = [...registry.all()].filter(
        ({ meta, place, ...run }) =>
          meta.contextId === contextId &&
          run.principalId === principalId &&
          place !== undefined &&
          place.slot !== 'none' &&
          !isSpared(place),
      );
      // They wait for a run of this process, as that is who was told.
      interrupt(those, { isToldElsewhere: true });
    },
    createOwnership: () => {
      const ownership = newOwnership();
      const ofApp: Ownership = {
        ...ownership,
        stop: async () => {
          await ownership.stop();
          // What is left is for whoever finds it.
          ownerships.delete(ownership);
          reports.release(ofApp);
        },
      };
      return ofApp;
    },
    elsewhere,
    tails: ledger.durable ? tails : undefined,
    readers: ledger.durable
      ? createReadersElsewhere({ ledger, leaseMs, beatMs: askAgainMs })
      : undefined,
    reach: (run, app, how) => (ledger.durable ? reach(run, app, how) : undefined),
    recordOf: ledger.durable ? recordOf : undefined,
    takerOf: (run, startId) => (ledger.durable ? takerOf(run, startId) : undefined),
    keepFromBeginning: (run, app) => (ledger.durable ? keepFromBeginning(run, app) : undefined),
    inspect: async () => ({
      open: (await Promise.all([...ownerships].map(({ count }) => count()))).reduce(
        (sum, count) => sum + count,
        0,
      ),
      inLine: [...lines.values()].reduce((sum, line) => sum + line.entries.length, 0),
    }),
  };
}
