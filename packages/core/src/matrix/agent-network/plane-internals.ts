import type { Effect } from 'effect';
import type { FoldSkip } from '../context/context-fold.js';
import type { FoldCache } from '../context/fold-cache.js';
import type { FoldCacheEntry } from '../context/fold-reader.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetricHandler } from '../metrics.js';
import type { Principal } from '../principal.js';
import type { NetworkTracer, RunTraceScope } from '../tracing/network-tracer.js';
import type { UsageReport, UsageSource } from '../usage.js';
import type { AttachedAgent } from './attached-agent.js';
import type { ConfiguredChannel } from './channel.js';
import type { ChildRun } from './child-runs.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { AcceptedPublish, EventPayloads } from './event-payloads.js';
import type { EventPlane } from './event-plane.js';
import type { EventTransport } from './event-transport.js';
import type { AwaitedEvents } from './replies.js';
import type {
  RunCancelledPayload,
  RunLifecycleEnvelope,
  RunLimitName,
  RunLimitOptions,
  RunOutcome,
} from './run-lifecycle.js';
import type { RunRecord, RunUntil } from './run-records.js';
import type { RunStreams } from './run-streams.js';

/** What `startAgents` and agent invocations need from a plane beyond its public members. */
export type PlaneInternals = {
  readonly attach: (agent: AttachedAgent) => void;
  readonly detach: (agent: AttachedAgent) => void;
  /**
   * Queues `effect` on the run's outbox. Dropped (returns `false`) once the run's state is
   * released or the plane shut down.
   */
  readonly enqueue: (run: RunRecord, effect: Effect.Effect<void>) => boolean;
  /**
   * Publishes an event a run's agent emitted. Unlike `publishToChannels`, it never waits for room
   * in a full mailbox (see `OfferToMailbox`), so the run's outbox cannot stall behind one busy
   * agent. `onStored` is called once a durable event is in the store, before it is delivered.
   */
  readonly publishFromRun: (
    channels: readonly ConfiguredChannel[],
    envelope: Envelope,
    onStored: () => void,
  ) => Effect.Effect<boolean>;
  /**
   * Publishes what the runtime has to say about a run that goes on, to every channel; with
   * `toAgents` also to the agents that listen to it by name.
   */
  readonly tellRun: (
    envelope: RunLifecycleEnvelope,
    options: { readonly toAgents: boolean },
  ) => Effect.Effect<void>;
  /** True when an agent of the plane listens to the event `name` by its name. */
  readonly isListenedTo: (name: string) => boolean;
  /** Fails the run of `meta` for going over `limit`, by the hand of `agentId`. */
  readonly failOnLimit: (
    meta: RunMeta,
    limit: RunLimitName,
    agentId?: string,
  ) => Effect.Effect<void>;
  /**
   * Records a `reportUsage()` call of an invocation of `agentId` in `run`: adds it to the usage of
   * the run and of those it was begun in, passes it to `tracer.onUsage`, and fails each of these
   * runs that goes over a usage budget.
   */
  readonly reportUsage: (
    run: RunRecord,
    meta: RunMeta,
    report: UsageReport,
    reporter: {
      agentId: string;
      source: UsageSource | undefined;
      tracer: NetworkTracer;
      scope: RunTraceScope;
    },
  ) => void;
  /** Overrides the limits of one run; call before its first event is published. */
  readonly setRunLimits: (runId: string, limits: RunLimitOptions) => void;
  /** See `claimRun`. */
  readonly claimRun: (
    meta: RunMeta,
    principal: Principal | undefined,
    child: ChildRun | undefined,
  ) => boolean;
  /** Carries the plane's channel events and replies (see `EventTransport`). */
  readonly transport: EventTransport;
  readonly stats: () => EventPlaneStats;
  /** The network's logger. */
  readonly logger: Required<NetworkLogger>;
  /** The network's guarded `onMetric` handler, if any. */
  readonly metric: NetworkMetricHandler | undefined;
  /** True for events of agents' transient event definitions (never stored). */
  readonly isTransient: (name: string) => boolean;
  /** See `trackRun`. */
  readonly trackRun: (meta: RunMeta) => TrackedRun;
  /** See `inspectRun`. */
  readonly runInfo: (runId: string) => RunInfo | undefined;
  /** See `isInTree`. */
  readonly isInTree: (runId: string, rootRunId: string) => boolean;
  /** See `listenToRun`. */
  readonly listen: (
    runId: string,
    listener: (envelope: Envelope) => void,
    options: ListenOptions,
  ) => void;
  /** See `completeRunOn`. */
  readonly completeOn: (runId: string, until: RunUntil) => void;
  /**
   * Called when the plane's agents stop: its runs go on nowhere any more. Their unstored emits
   * settle as not stored (their outboxes are gone), and they leave the network's registry.
   */
  readonly releaseRuns: () => void;
  /** See `closeToNewRuns`. */
  readonly closeToNewRuns: () => void;
  /** The streams that send the plane's events right now (see `runStreams`). */
  readonly runStreams: RunStreams;
  /** Folded state behind `ctx.folds`, shared by the plane's agents (see `FoldCacheOptions`). */
  readonly foldCache: FoldCache<FoldCacheEntry>;
  /** The forms the plane's events take. */
  readonly payloads: EventPayloads;
  /**
   * Makes the events an agent waits for known on the plane, so that an answer from outside is
   * checked, stored and streamed like any event (see `EventPayloads.learn`).
   */
  readonly expectEvents: (awaited: AwaitedEvents) => void;
  /** Reports an event a fold read left out, once (see `createSkipReporter`). */
  readonly reportSkip: (skip: FoldSkip) => void;
};

/** @internal Options of `listenToRun`. */
export type ListenOptions = {
  /** Also the events of the runs begun in it, and in those. */
  readonly children?: boolean;
};

/** @internal What a plane knows about a run (see `inspectRun`). */
export type RunInfo = {
  /** The run's principal; `undefined` for an anonymous (or not yet owned) run. */
  readonly principalId: string | undefined;
  /** The run's conversation; `undefined` before its first event. */
  readonly contextId: string | undefined;
  readonly outcome: RunOutcome | undefined;
};

/**
 * @internal A run as its streams hold on to it. The plane remembers an ended run for a while only
 * (`ENDED_RUNS_REMEMBERED`); this one answers for as long as it is held.
 */
export type TrackedRun = {
  /** `undefined` while the run is going on. */
  readonly outcome: () => RunOutcome | undefined;
  /** Succeeds with the run's outcome once it has ended. */
  readonly awaitEnd: Effect.Effect<RunOutcome>;
  /**
   * Waits until the ended run is over for everyone but its streams: its invocations settled and
   * its run-end event is stored, or the store took too long (`RUN_END_WRITE_TIMEOUT`). That event
   * may still be on its way to streams, one of which may belong to a client that stopped reading.
   */
  readonly awaitConcluded: Effect.Effect<void>;
  /**
   * Cancels the run. Succeeds with `true` once it is over (`awaitConcluded`), with `false` at once
   * when it had already ended.
   */
  readonly cancel: (reason: RunCancelledPayload['reason']) => Effect.Effect<boolean>;
};

const planeInternals = new WeakMap<EventPlane, PlaneInternals>();

export const setPlaneInternals = (plane: EventPlane, internals: PlaneInternals): void => {
  planeInternals.set(plane, internals);
};

export const internalsOf = (plane: EventPlane): PlaneInternals => {
  const internals = planeInternals.get(plane);
  if (!internals) throw new Error('EventPlane was not created by createEventPlane');
  return internals;
};

/** @internal Sizes of a plane's per-run state. */
export type EventPlaneStats = {
  /** Runs seen and not yet ended. */
  activeRuns: number;
  /** Ended runs remembered for late events (bounded). */
  rememberedRuns: number;
  /** Per-(agent, run) mailboxes holding events. */
  mailboxes: number;
  /** Per-run outboxes with a drain fiber. */
  outboxes: number;
  /** Events queued for or being handled by agents, across active runs, and runs begun in them. */
  pendingEvents: number;
  /** Runs begun in another one that is still to be told of their end. */
  childRuns: number;
  /** Folded states in the plane's fold cache (expired ones not dropped yet included). */
  foldStates: number;
};

/** @internal For tests and diagnostics: how much per-run state `plane` holds right now. */
export const inspectEventPlane = (plane: EventPlane): EventPlaneStats => internalsOf(plane).stats();

/** @internal True when `name` is a transient event on `plane` (streamed, never stored). */
export const isTransientEvent = (plane: EventPlane, name: string): boolean =>
  internalsOf(plane).isTransient(name);

/**
 * @internal `envelope` (as `plane` delivered it) in its wire form, as events leave the network:
 * its payload encoded with its event's schema, the form the store keeps. For a durable event it
 * is its stored copy (without `channels`), so a stream sends exactly what a resumed stream replays
 * from the store. A transient event is encoded with the event's schema the network knows, its
 * Redacted values as `"<redacted>"` (see `wirePayloadOf`); one without a schema, a runtime event,
 * or a payload its schema cannot encode is sent as it is, unless the schema holds a Redacted
 * value: then all of the payload is sent as `"<redacted>"`.
 */
export const wireEnvelope = (plane: EventPlane, envelope: Envelope): Envelope =>
  internalsOf(plane).payloads.wire(envelope);

/**
 * @internal What `plane.publish` does with an event from outside before it publishes it: checks its
 * payload, a value, against the schema the network knows for its name (fields the schema does not
 * know are dropped) and makes its stored form (see `storedFormOf`). An event the network does not
 * know is taken as it is. Succeeds with the event to publish, which `plane.publish` then takes as
 * it is; fails with the error the publish would fail with, so callers can refuse an event before
 * they claim its run.
 */
export const acceptPublish = (plane: EventPlane, envelope: Envelope): AcceptedPublish =>
  internalsOf(plane).payloads.accept(envelope);

/**
 * @internal `acceptPublish` for an event that came over a wire (a custom proxy's
 * `publishInbound`): its payload is the JSON form, decoded with its event's schema, so agents get
 * what an emit would have given them.
 */
export const acceptWire = (plane: EventPlane, envelope: Envelope): AcceptedPublish =>
  internalsOf(plane).payloads.acceptWire(envelope);

/**
 * @internal The run `runId` as `plane` knows it (active, or among the recently ended);
 * `undefined` for a run it has not seen.
 */
export const inspectRun = (plane: EventPlane, runId: string): RunInfo | undefined =>
  internalsOf(plane).runInfo(runId);

/**
 * @internal True when `runId` is the run `rootRunId` on `plane`, or one begun in it (or in one of
 * those). To be asked while the run goes on, such as when one of its events is published: an ended
 * run is remembered for a while only.
 */
export const isInTree = (plane: EventPlane, runId: string, rootRunId: string): boolean =>
  internalsOf(plane).isInTree(runId, rootRunId);

/** @internal The run of `meta` on `plane`, to hold on to while it is streamed (or to cancel it). */
export const trackRun = (plane: EventPlane, meta: RunMeta): TrackedRun =>
  internalsOf(plane).trackRun(meta);

/**
 * @internal Overrides the limits of the run `runId` on `plane` (e.g. per exposed request). Call it
 * before the run's start event is published.
 */
export const setRunLimits = (plane: EventPlane, runId: string, limits: RunLimitOptions): void =>
  internalsOf(plane).setRunLimits(runId, limits);

/**
 * @internal Makes `principal` (or the anonymous namespace, without one) the owner of the run
 * `meta` on `plane`, before its first event is published; from then on it is a run going on (see
 * `RunRegistry`), and with `child` one begun in another run. Returns `false` when the run already
 * belongs to someone else: its events would be refused.
 */
export const claimRun = (
  plane: EventPlane,
  meta: RunMeta,
  principal: Principal | undefined,
  child?: ChildRun,
): boolean => internalsOf(plane).claimRun(meta, principal, child);

/**
 * @internal Tells `listener` about every event of the run `runId` from now on, on any channel, up
 * to its run-end event: in the order they are published, a durable one as soon as it is stored.
 * The listener is called in between, so it must be quick and must not throw. Fold checkpoints are
 * the runtime's own and left out.
 */
export const listenToRun = (
  plane: EventPlane,
  runId: string,
  listener: (envelope: Envelope) => void,
  options: ListenOptions = {},
): void => internalsOf(plane).listen(runId, listener, options);

/** @internal Lets the first of the events `until` complete the run `runId`, as `endsOn` does. */
export const completeRunOn = (plane: EventPlane, runId: string, until: RunUntil): void =>
  internalsOf(plane).completeOn(runId, until);

/**
 * @internal From now on `plane` refuses every event that would start a run on it; those going on
 * go on.
 */
export const closeToNewRuns = (plane: EventPlane): void => internalsOf(plane).closeToNewRuns();

/** @internal The streams that send events of `plane` to clients right now. */
export const runStreams = (plane: EventPlane): RunStreams => internalsOf(plane).runStreams;
