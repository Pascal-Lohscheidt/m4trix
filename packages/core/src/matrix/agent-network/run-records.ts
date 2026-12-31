import { Deferred, Effect, Exit, Queue } from 'effect';
import type * as Duration from 'effect/Duration';
import type { Principal } from '../principal.js';
import type { RunUsage } from '../usage.js';
import { type Askers, createAskers } from './askers.js';
import type { RunAsks } from './asks.js';
import type { BegunRun, ChildRun } from './child-runs.js';
import type { RunMeta } from './envelope.js';
import type { LastWords } from './last-words.js';
import type { Mailbox } from './mailboxes.js';
import type { ReasonAtStart, ResumedRun, RunListener } from './plane-internals.js';
import type {
  ConversationBusyError,
  DuplicateRunError,
  EarlierRun,
  RunIdInUseError,
} from './run-errors.js';
import type { ResolvedRunLimits, RunOutcome, RunQueuedEnvelope } from './run-lifecycle.js';
import type { RunPlace } from './run-places.js';
import type { Spending } from './spent.js';
import type { Steerer } from './steering.js';
import type { KeptClaims } from './stored-principal.js';

/**
 * How many ended runs a plane remembers after releasing their state, so that late events for
 * them are still recognised (and dropped) and `getRunOutcome` still answers.
 */
export const ENDED_RUNS_REMEMBERED = 1_000;

/** Effects a run's agents queued for publishing, run in order by one drain fiber. */
export type Outbox = Queue.Queue<Effect.Effect<void>>;

/** Everything a plane holds about one run. */
export type RunRecord = {
  readonly runId: string;
  readonly ended: Deferred.Deferred<RunOutcome>;
  /** See `TrackedRun.awaitConcluded`. */
  readonly concluded: Deferred.Deferred<void>;
  outcome: RunOutcome | undefined;
  /** Its run-end event is on its way to the store: nothing follows it. */
  isClosed: boolean;
  /**
   * The store takes nothing of it any more, as another process has the run or its conversation is
   * gone. So nobody here is told anything of it either, but that it was deleted.
   */
  isCut: boolean;
  /** Another process has it: it is over here, but how it ends is not known (see `RunElsewhere`). */
  isLost: boolean;
  /**
   * The app stops, and leaves the run to another process (see `handover.ts`): nothing begins in it
   * any more. It becomes `isLost` when all that has begun is over.
   */
  isHandedOver: boolean;
  /** What the process that carries it on has to know, and is not noted yet (see `untilNoted`). */
  readonly noting: Set<Promise<unknown>>;
  /** What its agents still have to say, from when it was cancelled until all of that is published. */
  lastWords: LastWords | undefined;
  /**
   * Invocations `endRun` waits for (each settles once its tracing is done), and detached runs that
   * are just being begun.
   */
  readonly invocations: Set<Deferred.Deferred<void>>;
  /** What aborts the signals of invocations that are over, at the end of the run. */
  readonly leftBehind: Set<AbortController>;
  /**
   * How much is going on in the run, or on its way (see `beginWork`): the event it begins with until
   * that is delivered, the request it was begun by, events in mailboxes and those agents are
   * handling, effects in its outbox, events being published from outside, and runs begun in it.
   * With none of it nothing is left to do: nothing will happen in the run any more, unless an event
   * comes from outside.
   */
  pending: number;
  /** While `pending` is not zero; done when it is again. */
  quiet: Deferred.Deferred<void> | undefined;
  /** Done when something begins in the quiet run (see `superviseRun`, which waits for it). */
  stirred: Deferred.Deferred<void> | undefined;
  /** It is over as soon as nothing is left to do in it, and waits for nobody (see `superviseRun`). */
  endsWhenQuiet: boolean;
  /** What is only to be done when something else happens in the quiet run (see `RunNotes`). */
  readonly putOff: Array<() => void>;
  /** Mailboxes by agent id; only agents with pending events have one. */
  readonly mailboxes: Map<string, Mailbox>;
  /** The run's limits: the plane's, plus any set for this run (`setRunLimits`). */
  limits: ResolvedRunLimits;
  /** The run's `maxDuration`; `undefined`: the default. Runs begun in it have it too. */
  maxDuration: Duration.Input | undefined;
  /** Durable events published in the run so far, counted against `limits.maxEvents`. */
  durableEvents: number;
  /** Transient events published in the run so far (for metrics). */
  transientEvents: number;
  /** Clock time of the run's first event; unset until then. */
  startedAt: number | undefined;
  /**
   * What the agents and tools of the run, and of the runs begun in it, reported with
   * `reportUsage()`; unset until they do.
   */
  usage: RunUsage | undefined;
  /** Of that, what its own agents and tools reported. */
  ownUsage: RunUsage | undefined;
  /** By `invocationKey`: what its agents have reported, as far as no note says that (see `Spent`). */
  readonly spent: Map<string, Spending>;
  /** The conversation the run is in, as its first event says; `undefined` until then. */
  contextId: string | undefined;
  /**
   * The principal the run belongs to, fixed by its first event (`meta.principalId`) or by
   * `claimRun`; `undefined` until then. Events for the run with another `principalId` are
   * refused, and its lifecycle events carry it, so they land in the run's store namespace.
   */
  owner: RunOwner | undefined;
  /**
   * Settles once the run's latest store write did. Each write starts after the one before it, so
   * a run's events reach the store in publish order whatever the store's latency.
   */
  writes: Promise<void>;
  /** The `eventId` of the event being written: the store may have it before anybody is told. */
  writing: string | undefined;
  /**
   * Effects the run's agents queued for publishing (emits, `complete()`, failures), run in order
   * by one drain fiber, so an invocation's emits stay in order and ahead of the run end it causes.
   */
  outbox: Outbox | undefined;
  /**
   * Settles the durable emits of the run's agents that are neither stored nor dropped yet, as
   * not stored (see `handleEntry`): called for those left in the outbox when it is dropped.
   */
  readonly unstored: Set<(stored: boolean) => void>;
  /** By agent id: done once such an emit of it is settled. What it reads waits for those. */
  readonly storing: Map<string, Set<Promise<void>>>;
  /**
   * Told about every event of the run, in order: a durable one once it is stored (see
   * `TrackedRun.listen`).
   */
  readonly listeners: Set<RunListener>;
  /** Told about those of the runs begun in it as well, and in those. */
  readonly treeListeners: Set<RunListener>;
  /** The event it begins with, once somebody began it. */
  start: RunStart | undefined;
  /**
   * All that has come into it from outside are reports of detached runs: nobody waits for what comes
   * of it (see `superviseRun`).
   */
  isForReports: boolean;
  /**
   * Its place in the conversation, through which its first and its last event are stored;
   * `undefined` on a plane whose agents nobody started.
   */
  place: RunPlace | undefined;
  /** The event it is to begin with, while that waits for a run to steer instead. */
  steerer: Steerer | undefined;
  /** Those who may ask how it ends. */
  readonly askers: Askers;
  /** While it waits for that place, which counts towards no time it may take; done after that. */
  waiting: Deferred.Deferred<void> | undefined;
  /** Clock time of when it was no longer to wait; unset for one that never was. */
  waitedUntil: number | undefined;
  /** What was said last of where it stands in line, while it has not begun. */
  queuedAs: RunQueuedEnvelope | undefined;
  /** Whoever may want it to end as soon as it has its place (see `TrackedRun.endAtStart`). */
  readonly endsAtStart: ReasonAtStart[];
  /**
   * It was cancelled before it began: to its agents, tracers and metrics it is as if nobody had
   * started it. Only its handle and its streams say how it ended.
   */
  neverBegan: boolean;
  /**
   * It is over, and as far as this process knows the store has not even the event it was to begin
   * with: a start with its id, or its key, is as good as the first.
   */
  isUnstored: boolean;
  /**
   * The app stops, and the run waits: it does not begin any more. One that asks the store for its
   * place right then ends only when that says that it has to wait on (see `TrackedRun.refuse`).
   */
  isRefused: boolean;
  /**
   * The app stops while it waits, and another process has its event as well: there it waits on, and
   * begins or goes into a run.
   */
  isLeftInLine: boolean;
  /** While it waited, another process began one with its key: it is that one from then on. */
  earlier: EarlierRun | undefined;
  /** What processes before this one have done of it; `undefined` for a run that began in this one. */
  resumed: ResumedRun | undefined;
  /** For such a run: done once its agents have all that came before. */
  behind: Deferred.Deferred<void> | undefined;
  /** The events that complete the run, on top of the network's `endsOn` (see `RunClaim`). */
  until: ReadonlySet<string> | undefined;
  /** The events that have steered the run and whose answer somebody waits for. */
  readonly awaiting: Set<Steerer>;
  /** The asks its agents and tools made (see `failAsk`). */
  readonly asks: RunAsks;
  /** Takes the run out of the network's registry; unset while it is not in it. */
  unregister: (() => void) | undefined;
  /** The run it is a part of (`ctx.run`, `ctx.start`); `undefined` for any other. */
  parent: RunInTree | undefined;
  /** What it has from the run it was begun in, until that is told of its end. */
  begunAs: BegunRun | undefined;
  /** Runs begun in it so far, in those too, and so on, counted against `limits.maxRuns`. */
  begunRuns: number;
  /** The runs begun in it that are not over yet. */
  readonly children: Set<ChildRun>;
};

/** A run in which others were begun. */
export type RunInTree = { readonly meta: RunMeta; readonly run: RunRecord };

/** Why a run did not become one. */
export type RunRefusal = ConversationBusyError | RunIdInUseError | DuplicateRunError;

/** The event a run begins with. Whatever else is published in it waits until that is stored. */
export type RunStart = {
  readonly id: string;
  /** Done once the run has its place, waits for it, or is over. Fails when it is refused. */
  readonly accepted: Deferred.Deferred<void, RunRefusal>;
  readonly isStored: Deferred.Deferred<void>;
  /** The agents that listen to it have it. */
  isDelivered: boolean;
  /** Tells the run's tracer that it begins, the first time only. */
  trace: Effect.Effect<void>;
};

export type RunOwner = {
  /** `undefined` for an anonymous run. */
  readonly principalId: string | undefined;
  /** The full principal when the run was claimed with one (`claimRun`), e.g. from `auth`. */
  principal: Principal | undefined;
  /** What is stored of it besides its id. The runs that are begun in this one have the same. */
  readonly kept?: KeptClaims | undefined;
};

/** The runs a plane has seen: those going on, and the most recently ended ones. */
export type RunRecords = {
  /** The run `runId` (going on or remembered), a new one when the plane has not seen it. */
  readonly record: (runId: string) => RunRecord;
  /** The run `runId`; `undefined` when the plane has not seen it, or has forgotten it. */
  readonly find: (runId: string) => RunRecord | undefined;
  /** Succeeds with the run `runId`, once the plane sees it. */
  readonly whenSeen: (runId: string) => Effect.Effect<RunRecord>;
  /** The runs seen and not yet ended (and released). */
  readonly active: () => Iterable<RunRecord>;
  /** Moves an ended run to the remembered ones. */
  readonly remember: (runId: string, run: RunRecord) => void;
  /** Drops a run that never began, as if the plane had never seen it. */
  readonly forget: (runId: string) => void;
  /** Whether it has ended, and its state is released. */
  readonly isRemembered: (runId: string) => boolean;
  readonly activeCount: () => number;
  readonly rememberedCount: () => number;
  /** All of them, going on and remembered. */
  readonly all: () => RunRecord[];
};

/** Creates a plane's run records; a new run starts with `limits`. */
export function createRunRecords(limits: ResolvedRunLimits): RunRecords {
  // Active runs are tracked by id from their first event on. Once a run ended and its state
  // was released, it moves to `endedRuns` so late events can still be recognised and dropped.
  const runs = new Map<string, RunRecord>();
  const endedRuns = new Map<string, RunRecord>();
  const find = (runId: string): RunRecord | undefined => runs.get(runId) ?? endedRuns.get(runId);
  /** Who waits for a run the plane has not seen: that makes it no run, and takes no id. */
  const expected = new Map<string, Set<(run: RunRecord) => void>>();
  return {
    find,
    record: (runId) => {
      let record = find(runId);
      if (!record) {
        record = newRunRecord(runId, limits);
        runs.set(runId, record);
        for (const seen of expected.get(runId) ?? []) seen(record);
        expected.delete(runId);
      }
      return record;
    },
    whenSeen: (runId) =>
      Effect.callback((resume) => {
        const run = find(runId);
        if (run) return resume(Effect.succeed(run));
        const waiting = expected.get(runId) ?? new Set();
        const seen = (run: RunRecord): void => resume(Effect.succeed(run));
        expected.set(runId, waiting.add(seen));
        return Effect.sync(() => {
          waiting.delete(seen);
          if (waiting.size === 0) expected.delete(runId);
        });
      }),
    active: () => runs.values(),
    remember: (runId, run) => {
      if (runs.get(runId) !== run) return;
      runs.delete(runId);
      endedRuns.set(runId, run);
      if (endedRuns.size > ENDED_RUNS_REMEMBERED) {
        const oldest = endedRuns.keys().next().value;
        if (oldest !== undefined) endedRuns.delete(oldest);
      }
    },
    forget: (runId) => {
      runs.delete(runId);
      endedRuns.delete(runId);
    },
    isRemembered: (runId) => endedRuns.has(runId),
    activeCount: () => runs.size,
    rememberedCount: () => endedRuns.size,
    all: () => [...runs.values(), ...endedRuns.values()],
  };
}

const newRunRecord = (runId: string, limits: ResolvedRunLimits): RunRecord => ({
  runId,
  ended: Deferred.makeUnsafe<RunOutcome>(),
  concluded: Deferred.makeUnsafe<void>(),
  outcome: undefined,
  isClosed: false,
  isCut: false,
  isLost: false,
  isHandedOver: false,
  noting: new Set(),
  lastWords: undefined,
  invocations: new Set(),
  leftBehind: new Set(),
  pending: 0,
  quiet: undefined,
  stirred: undefined,
  endsWhenQuiet: false,
  putOff: [],
  mailboxes: new Map(),
  limits,
  maxDuration: undefined,
  durableEvents: 0,
  spent: new Map(),
  transientEvents: 0,
  startedAt: undefined,
  usage: undefined,
  ownUsage: undefined,
  outbox: undefined,
  contextId: undefined,
  owner: undefined,
  writes: Promise.resolve(),
  writing: undefined,
  unstored: new Set(),
  storing: new Map(),
  listeners: new Set(),
  treeListeners: new Set(),
  start: undefined,
  isForReports: false,
  place: undefined,
  steerer: undefined,
  askers: createAskers(),
  waiting: undefined,
  waitedUntil: undefined,
  queuedAs: undefined,
  endsAtStart: [],
  neverBegan: false,
  isUnstored: false,
  isRefused: false,
  isLeftInLine: false,
  earlier: undefined,
  resumed: undefined,
  behind: undefined,
  until: undefined,
  awaiting: new Set(),
  asks: new Map(),
  unregister: undefined,
  parent: undefined,
  begunAs: undefined,
  begunRuns: 0,
  children: new Set(),
});

/** The run no longer waits for its place: its time runs from now on. */
export function stopWaiting(run: RunRecord): void {
  const { waiting } = run;
  if (!waiting) return;
  run.waiting = undefined;
  run.waitedUntil = Date.now();
  run.startedAt = run.waitedUntil;
  Deferred.doneUnsafe(waiting, Exit.void);
}

/** Settles the run's emits that were neither stored nor dropped yet: they never will be. */
export function dropUnstored(run: RunRecord): void {
  for (const settle of [...run.unstored]) settle(false);
}

/**
 * Counts something that is going on in the run, or on its way: until `finishWork` the run is not
 * over for lack of anything to do. Call it before what is counted could be missed, so in the same
 * tick as it begins, and while that which causes it still counts.
 */
export function beginWork(run: RunRecord): void {
  if (run.pending++ > 0) return;
  run.quiet = Deferred.makeUnsafe<void>();
  const { stirred } = run;
  run.stirred = undefined;
  if (stirred) Deferred.doneUnsafe(stirred, Exit.void);
  for (const act of run.putOff.splice(0)) act();
}

/** Counts it as done. */
export const finishWork = (run: RunRecord): Effect.Effect<void> => Effect.sync(() => endWork(run));

/** `finishWork`, at once. */
export function endWork(run: RunRecord): void {
  run.pending = Math.max(0, run.pending - 1);
  const { quiet } = run;
  if (run.pending > 0 || !quiet) return;
  run.quiet = undefined;
  Deferred.doneUnsafe(quiet, Exit.void);
}

/** `effect`, counted while it is going on, however it ends. */
export const asWork = <A, E>(run: RunRecord, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => beginWork(run)),
    () => effect,
    () => finishWork(run),
  );

/** Shuts the run's outbox down; what is still queued in it is dropped. */
export function closeOutbox(run: RunRecord): Effect.Effect<void> {
  const outbox = run.outbox;
  run.outbox = undefined;
  // The drain may be running this very effect (`complete()`): it stops at its next take.
  return outbox ? Effect.asVoid(Queue.shutdown(outbox)) : Effect.void;
}
