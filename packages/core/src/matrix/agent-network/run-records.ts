import { Deferred, Effect, Exit, Queue } from 'effect';
import type * as Duration from 'effect/Duration';
import type { Principal } from '../principal.js';
import type { RunUsage } from '../usage.js';
import type { RunAsks } from './asks.js';
import type { ChildRun } from './child-runs.js';
import type { RunMeta } from './envelope.js';
import type { LastWords } from './last-words.js';
import type { Mailbox } from './mailboxes.js';
import type { RunListener } from './plane-internals.js';
import type { ResolvedRunLimits, RunOutcome } from './run-lifecycle.js';

/**
 * How many ended runs a plane remembers after releasing their state, so that late events for
 * them are still recognised (and dropped) and `getRunOutcome` still answers; and how many of their
 * ids a network, so that no other run gets one.
 */
export const ENDED_RUNS_REMEMBERED = 1_000;

/** Effects a run's agents queued for publishing, run in order by one drain fiber. */
export type Outbox = Queue.Queue<Effect.Effect<void>>;

/** Everything a plane holds about one run. */
export type RunRecord = {
  readonly ended: Deferred.Deferred<RunOutcome>;
  /** See `TrackedRun.awaitConcluded`. */
  readonly concluded: Deferred.Deferred<void>;
  outcome: RunOutcome | undefined;
  /** Its run-end event is on its way to the store: nothing follows it. */
  isClosed: boolean;
  /** What its agents still have to say, from when it was cancelled until all of that is published. */
  lastWords: LastWords | undefined;
  /** Invocations `endRun` waits for (each settles once its tracing is done). */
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
  /**
   * Told about every event of the run, in order: a durable one once it is stored (see
   * `TrackedRun.listen`).
   */
  readonly listeners: Set<RunListener>;
  /** Told about those of the runs begun in it as well, and in those. */
  readonly treeListeners: Set<RunListener>;
  /** The event it begins with, once somebody began it. */
  start: RunStart | undefined;
  /** The events that complete the run, on top of the network's `endsOn` (see `RunClaim`). */
  until: ReadonlySet<string> | undefined;
  /** The asks its agents and tools made (see `failAsk`). */
  readonly asks: RunAsks;
  /** Takes the run out of the network's registry; unset while it is not in it. */
  unregister: (() => void) | undefined;
  /** The run it was begun in (`ctx.run`, `ctx.start`); `undefined` for any other. */
  parent: RunInTree | undefined;
  /** Such a run as its parent holds on to it, until that was told of its end. */
  asChild: ChildRun | undefined;
  /** Runs begun in it so far, in those too, and so on, counted against `limits.maxRuns`. */
  begunRuns: number;
  /** The runs begun in it that are not over yet. */
  readonly children: Set<ChildRun>;
};

/** A run in which others were begun. */
export type RunInTree = { readonly meta: RunMeta; readonly run: RunRecord };

/** The event a run begins with. Whatever else is published in it waits until that is stored. */
export type RunStart = { readonly id: string; readonly isStored: Deferred.Deferred<void> };

export type RunOwner = {
  /** `undefined` for an anonymous run. */
  readonly principalId: string | undefined;
  /** The full principal when the run was claimed with one (`claimRun`), e.g. from `auth`. */
  principal: Principal | undefined;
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
        record = newRunRecord(limits);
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
    activeCount: () => runs.size,
    rememberedCount: () => endedRuns.size,
    all: () => [...runs.values(), ...endedRuns.values()],
  };
}

const newRunRecord = (limits: ResolvedRunLimits): RunRecord => ({
  ended: Deferred.makeUnsafe<RunOutcome>(),
  concluded: Deferred.makeUnsafe<void>(),
  outcome: undefined,
  isClosed: false,
  lastWords: undefined,
  invocations: new Set(),
  leftBehind: new Set(),
  pending: 0,
  quiet: undefined,
  stirred: undefined,
  mailboxes: new Map(),
  limits,
  maxDuration: undefined,
  durableEvents: 0,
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
  listeners: new Set(),
  treeListeners: new Set(),
  start: undefined,
  until: undefined,
  asks: new Map(),
  unregister: undefined,
  parent: undefined,
  asChild: undefined,
  begunRuns: 0,
  children: new Set(),
});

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
