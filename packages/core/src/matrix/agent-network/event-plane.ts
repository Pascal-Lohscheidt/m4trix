import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Queue,
  Result,
  type Schema as S,
  Schedule,
  type Scope,
} from 'effect';
import * as Duration from 'effect/Duration';
import { createFoldCache } from '../context/fold-cache.js';
import { type FoldCheckpointPayload, isFoldCheckpointEvent } from '../context/fold-checkpoint.js';
import type { FoldCacheEntry } from '../context/fold-reader.js';
import { assertDuration } from '../duration.js';
import { inSpan } from '../spans.js';
import {
  guardNetworkTracer,
  type NetworkTracer,
  noopNetworkTracer,
  tracerFailureLogger,
} from '../tracing/network-tracer.js';
import {
  addUsage,
  type RunUsage,
  sanitizeUsageReport,
  snapshotUsage,
  type UsageReport,
} from '../usage.js';
import type { InvalidEventError } from '../validation.js';
import type { FoundBy } from './abandoned-runs.js';
import { handleEntry } from './agent-invocation.js';
import type { AgentNetwork } from './agent-network.js';
import type { AgentNetworkEventDef, EventMeta } from './agent-network-event.js';
import { permitsOf } from './agent-permits.js';
import { askBehind, failAsk, returnAnswer, takeAnswer } from './asks.js';
import { type AttachedAgent, hears } from './attached-agent.js';
import {
  type ChannelName,
  type ConfiguredChannel,
  channelAcceptsEvent,
  taskChannelOf,
} from './channel.js';
import { isReport } from './child-ended.js';
import { type BegunRun, endChildren } from './child-runs.js';
import { isIntroduced, warnOfUntold } from './detached-runs.js';
import { traceEnded } from './ended-traces.js';
import type { Envelope, RunMeta } from './envelope.js';
import { createEventPayloads, payloadForSpan } from './event-payloads.js';
import { createInMemoryTransport, type EventTransport } from './event-transport.js';
import { logFailure } from './failure-log.js';
import {
  goesOnElsewhere,
  handedOver,
  isLeftByStop,
  leaveRun as leaveToOthers,
  reasonToLeave,
} from './handover.js';
import { createEventHistory, type EventHistory, type HistoryScope, storeKeyOf } from './history.js';
import {
  closeLastWords,
  isLastWord,
  type LastWords,
  lastWordsPublished,
  markLastWord,
  openLastWords,
} from './last-words.js';
import { closeMailboxes, createMailboxes, ensureOutbox, type MailboxEntry } from './mailboxes.js';
import { beatOf, type Ownership } from './ownership.js';
import {
  internalsOf,
  type PlaneInternals,
  type RunBeginner,
  type RunSettings,
  setPlaneInternals,
  type TrackedRun,
} from './plane-internals.js';
import { type AskTimeoutError, awaitReplyWithin } from './replies.js';
import { outcomeOf, type RunData, runDataOf } from './run-data.js';
import {
  ConversationBusyError,
  ConversationDeletedError,
  DuplicateRunError,
  type EarlierRun,
  NetworkStoppedError,
  RunIdInUseError,
  SlowReaderError,
} from './run-errors.js';
import {
  type AgentErrorEnvelope,
  agentFailureOutcome,
  isReservedEventName,
  isRunEndEnvelope,
  isRunLifecycleEnvelope,
  limitExceededOutcome,
  NetworkStoreError,
  ReservedEventNameError,
  type RunCancelledPayload,
  RunLifecycleEvent,
  type RunLimitName,
  type RunLimitOptions,
  type RunOutcome,
  type RunQueuedEnvelope,
  resolveRunLimits,
  runEndEnvelope,
  serializeError,
  storeErrorOutcome,
  withRunUsage,
} from './run-lifecycle.js';
import { createRunReceiver } from './run-messages.js';
import { recordRunMetrics } from './run-metrics.js';
import { createRunNotes } from './run-notes.js';
import type { RunTimeouts } from './run-options.js';
import type { PlaceAnswer, RunPlace } from './run-places.js';
import {
  asWork,
  beginWork,
  closeOutbox,
  createRunRecords,
  dropUnstored,
  endWork,
  finishWork,
  type RunInTree,
  type RunRecord,
  type RunRefusal,
  type RunStart,
  stopWaiting,
} from './run-records.js';
import { createRunStarter, type PrincipalOf, type RunStarter } from './run-starter.js';
import { createRunStreams } from './run-streams.js';
import { superviseRun } from './run-supervisor.js';
import { createSentStarts, startRequestOf } from './sent-starts.js';
import { createSkipReporter } from './skipped-events.js';
import { createPlaneSteering, createSteerer, offerIn, type Steerer } from './steering.js';
import { STORE_RETRY_BASE, STORE_WRITE_ATTEMPTS } from './store-attempts.js';
import type { NonJsonPayloadError } from './stored-payload.js';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  StoredEvent,
} from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { isFencedError, RunFencedError } from './stores/run-ledger.js';
import { listenedNames } from './wiring.js';

export type { Envelope, RunMeta } from './envelope.js';
export {
  acceptPublish,
  acceptWire,
  type EventPlaneStats,
  inspectEventPlane,
  inspectRun,
  isTransientEvent,
  type RunInfo,
  runStreams,
  type TrackedRun,
  wireEnvelope,
} from './plane-internals.js';

/* ─── EventPlane ─── */

/**
 * Why an event from outside is refused, publishing nothing; its run goes on.
 * - `InvalidEventError`: its payload is not one of its event, as the network declares it.
 * - `NonJsonPayloadError`: the store cannot keep its payload as JSON (a durable event only).
 * - `ReservedEventNameError`: its name starts with `m4trix:`, those are the runtime's.
 * - `ConversationBusyError`: it was to begin a run, and another one is going on in the conversation
 *   (see `WhenBusy`).
 */
export type PublishError =
  | InvalidEventError
  | NonJsonPayloadError
  | ReservedEventNameError
  | ConversationBusyError;

/**
 * The event plane of a started network (`app.plane`): what its runs, agents and streams share, as
 * Effects. Most code needs only what the app offers on top of it.
 */
export type EventPlane = {
  /**
   * Publishes `envelope` to `channel` from outside the network. Its payload is a value, as
   * `Event.makeBound` takes it and agents receive it, and is checked against the schema the network
   * knows for the event; one refused (see `PublishError`) is not published at all. On a started
   * network, the first event of a `runId` begins that run, as `app.start` would: with the app's
   * limits and timeouts, traced, and ended by `app.stop()`. While its conversation is busy it waits
   * for its turn, or fails (see `whenBusy` at setup). Succeeds with `false` for an event
   * nobody took: its channel does not accept it, its run is over (which it is once nothing is left
   * to do in it, see `RunTimeouts`), belongs to another principal or conversation, went over a limit
   * or could not be stored, or the network was stopped. An event that its run has taken reaches its
   * agents, also when you give up on this effect (`Effect.timeout`) while it is being stored.
   */
  readonly publish: (
    channel: ChannelName,
    envelope: Envelope,
  ) => Effect.Effect<boolean, PublishError>;
  /** Like `publish`, to several channels at once. */
  readonly publishToChannels: (
    channels: readonly ConfiguredChannel[],
    envelope: Envelope,
  ) => Effect.Effect<boolean, PublishError>;
  /**
   * Like `publishToChannels`, then waits for a reply `match` accepts; fails with
   * `AskTimeoutError` after `timeout` (default 30 seconds).
   */
  readonly publishAndAwait: (
    channels: readonly ConfiguredChannel[],
    envelope: Envelope,
    match: (reply: Envelope) => boolean,
    options?: { timeout?: Duration.Input },
  ) => Effect.Effect<Envelope, AskTimeoutError | PublishError>;
  /**
   * Subscribes to the events published to `channel` from now on; with a `filter`, to those it
   * accepts. A slow reader holds back nobody: once 1000 events wait for it, it gets no more, and
   * after those it fails with `SlowReaderError`.
   */
  readonly subscribe: (
    channel: ChannelName,
    filter?: (envelope: Envelope) => boolean,
  ) => Effect.Effect<Queue.Dequeue<Envelope, SlowReaderError>, never, Scope.Scope>;
  /**
   * The durable history of a run and its context in the plane's store, as agents read it
   * (`ctx.history`), in the namespace of `scope.principalId`: stored events, read-only, their
   * payloads encoded with their event's schema (see `StoredEvent`).
   */
  readonly history: (scope: HistoryScope) => EventHistory;
  readonly shutdown: Effect.Effect<void>;
  /**
   * Ends a run once: aborts its in-flight agent invocations, waits for them to settle and, after a
   * cancel, for their last words, then publishes the run-end lifecycle event to every channel and
   * releases the run's state.
   * Returns `false` (and does nothing) when the run had already ended.
   */
  readonly endRun: (meta: RunMeta, outcome: RunOutcome) => Effect.Effect<boolean>;
  /** Succeeds with the run's outcome once it has ended; one that is yet to begin is waited for. */
  readonly awaitRunEnd: (runId: string) => Effect.Effect<RunOutcome>;
  /**
   * The outcome of an ended run; `undefined` while the run is still going. The plane remembers
   * only the last 1000 that ended.
   */
  readonly getRunOutcome: (runId: string) => RunOutcome | undefined;
  /**
   * Reports a failed invocation of `agentId` that was handling `trigger`. When it failed for an
   * `ask`, that ask rejects and the run goes on (`m4trix:agent.error`); otherwise the network's
   * `onAgentError` policy applies. Does nothing once the run has ended.
   */
  readonly reportAgentError: (
    trigger: Envelope,
    agentId: string,
    error: unknown,
  ) => Effect.Effect<void>;
};

/* ─── Create EventPlane ─── */

/** Default bound of every per-(agent, run) mailbox. */
const DEFAULT_CAPACITY = 16;

/** How many events may wait for a reader of a channel (`subscribe`) before it is ended. */
const EVENTS_WAITING = 1_000;

/** Default `timeout` of `publishAndAwait`: who waits from outside is in no run that could end. */
const DEFAULT_REPLY_TIMEOUT = '30 seconds';

/** Upper bound `endRun` waits for aborted invocations: for their tracing, and their last words. */
const SETTLE_TIMEOUT = Duration.seconds(5);

/**
 * Upper bound on holding up who waits for a run to be over (see `TrackedRun`) with the store's
 * write of its run-end event. The write itself goes on.
 */
const RUN_END_WRITE_TIMEOUT = Duration.seconds(5);

type CreateEventPlaneOptions = {
  network: AgentNetwork;
  /** Bound of each per-(agent, run) mailbox. Default 16. */
  capacity?: number;
  /** Where durable events are written before delivery. Defaults to a fresh in-memory store. */
  store?: AgentNetworkStore;
  networkTracer?: NetworkTracer;
  /** Limits of every run on the plane, over the network's (`network.getRunLimits()`). */
  limits?: RunLimitOptions;
  /**
   * Carries channel events to subscribers and replies to waiters. Defaults to the network's
   * (`transport` at setup), else a fresh in-memory transport of this plane.
   */
  transport?: EventTransport;
  /**
   * It is that of a started network, which goes on until `app.stop()`: only there runs can be begun
   * that go on when everything else is over. Default `false`: it ends with a request.
   */
  isApp?: boolean;
  /** Whose its runs are in the ledger. Default: that of the network, as for a plane per request. */
  ownership?: Ownership;
};

/**
 * Creates an EventPlane from an AgentNetwork. Agents started on it (`startAgents`) get one
 * bounded mailbox per run, merged across the channels they subscribe to: a full mailbox only
 * holds back publishers of that run. Who else reads its events holds back nobody.
 */
export const createEventPlane = (options: CreateEventPlaneOptions): Effect.Effect<EventPlane> =>
  Effect.sync(() => {
    const { network, capacity = DEFAULT_CAPACITY, store = createInMemoryNetworkStore() } = options;
    const logger = network.getLogger();
    const networkTracer = guardNetworkTracer(
      options.networkTracer ?? noopNetworkTracer,
      tracerFailureLogger(logger),
    );
    const terminalEvents = network.getTerminalEvents();
    const agentErrorPolicy = network.getAgentErrorPolicy();
    const metric = network.getMetricHandler();

    const transport = options.transport ?? network.getTransport() ?? createInMemoryTransport();
    const foldCache = createFoldCache<FoldCacheEntry>(network.getFoldCacheOptions());

    const channels = network.getChannels();
    const allChannels = [...channels.values()];
    const channelNames = allChannels.map(({ name }) => name);
    const agents = new Set<AttachedAgent>();
    const transientEvents = new Set<string>([RunLifecycleEvent.queued]);
    /** Queues of `subscribe`, shut down with the plane. */
    const subscriberQueues = new Set<Queue.Queue<Envelope, SlowReaderError>>();
    const payloads = createEventPayloads(network, (name) => transientEvents.has(name));

    /* ─── Runs ─── */

    const runs = createRunRecords(resolveRunLimits(network.getRunLimits(), options.limits));

    /** True once the plane is shut down: what is published now is no run going on. */
    let shutDown = false;
    /** See `closeToNewRuns`. */
    let closedToNewRuns = false;
    /** The runs that go on are left to others in the end. */
    let handsOverRuns = false;
    /** A detached run that is begun until then is left to them as well. */
    const mayStillBegin = (begun: BegunRun | undefined): boolean =>
      handsOverRuns && begun?.origin !== undefined;
    /** See `beginRunsWith`. */
    let starter: RunBeginner | undefined;

    /**
     * Puts a run into the network's registry once its owner and conversation are known. `tracked`: the
     * run as who begins it has it.
     */
    const register = (
      runId: string,
      run: RunRecord,
      {
        tracked,
        idempotencyKey,
      }: { tracked?: TrackedRun; idempotencyKey?: string | undefined } = {},
    ): void => {
      const { owner, contextId } = run;
      if (run.unregister || run.outcome || shutDown || !owner || contextId === undefined) return;
      const meta = { runId, contextId };
      const { origin } = run.begunAs ?? {};
      run.unregister = network.getRunRegistry().add({
        plane,
        meta,
        principalId: owner.principalId,
        run: tracked ?? trackRun(meta, run),
        isChild: run.parent !== undefined,
        parent: run.parent?.meta,
        ...(origin && { detachedFrom: { runId: origin.runId, contextId: origin.contextId } }),
        place: run.place,
        idempotencyKey,
      });
    };

    const unregister = (run: RunRecord): void => {
      run.unregister?.();
      run.unregister = undefined;
    };

    const releaseRuns = (): void => {
      for (const run of runs.active()) {
        dropUnstored(run);
        unregister(run);
        // One that has ended gives its place back with its run-end event.
        if (run.place && !run.outcome) Effect.runFork(leavePlace(run.place));
      }
    };

    /** Frees the place of a run whose run-end event will not be stored. */
    const leavePlace = (place: RunPlace): Effect.Effect<void> =>
      Effect.promise(() => place.abandon());

    /** Whoever waits for a run that this process carries on, to publish something in it, goes on. */
    const catchUp = ({ behind }: RunRecord): void => {
      if (behind) Deferred.doneUnsafe(behind, Exit.void);
    };

    /** Releases an ended run's state; remembers its outcome for late events. */
    const retireRun = (runId: string, run: RunRecord): Effect.Effect<void> =>
      Effect.suspend(() => {
        closeMailboxes(run);
        // Emits still queued in the outbox are dropped with it.
        dropUnstored(run);
        // Run-scoped folded state is of no use once the run is over.
        foldCache.dropRun(runId);
        run.listeners.clear();
        run.treeListeners.clear();
        run.asks.clear();
        run.putOff.length = 0;
        run.resumed = undefined;
        catchUp(run);
        // What is left of them took too long: the run is over without.
        run.children.clear();
        run.begunAs = undefined;
        // They hold what the run began with.
        run.place = undefined;
        if (run.start) run.start.trace = Effect.void;
        unregister(run);
        runs.remember(runId, run);
        return closeOutbox(run);
      });

    // The stamped copy of each envelope published without full meta, so publishing the same
    // envelope again (e.g. to another channel) publishes the same event.
    const stampedEnvelopes = new WeakMap<Envelope, Envelope>();

    /**
     * The envelope with `eventId`, `ts` and `depth` filled in where the publisher left them out. A
     * non-finite `ts` or `depth` (`NaN`, which JSON cannot hold) counts as left out. Which run its
     * run was begun in is what the plane knows, whatever the publisher says.
     */
    const stampEnvelope = (envelope: Envelope, now: number): Envelope => {
      const { meta } = envelope;
      const parentRunId = runs.find(meta.runId)?.parent?.meta.runId;
      if (
        meta.eventId !== undefined &&
        Number.isFinite(meta.ts) &&
        Number.isFinite(meta.depth) &&
        meta.parentRunId === parentRunId
      ) {
        return envelope;
      }
      let stamped = stampedEnvelopes.get(envelope);
      if (!stamped) {
        const stampedMeta: { -readonly [K in keyof EventMeta]: EventMeta[K] } = {
          ...meta,
          eventId: meta.eventId ?? crypto.randomUUID(),
          ts: Number.isFinite(meta.ts) ? meta.ts : now,
          depth: Number.isFinite(meta.depth) ? meta.depth : 0,
        };
        if (parentRunId !== undefined) stampedMeta.parentRunId = parentRunId;
        else if (meta.parentRunId !== undefined) delete stampedMeta.parentRunId;
        stamped = { ...envelope, meta: stampedMeta };
        stampedEnvelopes.set(envelope, stamped);
        payloads.sharePrepared(envelope, stamped);
      }
      return stamped;
    };

    /* ─── Agents ─── */

    const offer = createMailboxes({
      capacity,
      handle: (agent, run, entry, turn) => handleEntry(plane, internals, agent, run, entry, turn),
      onTime: (run) => internals.steering.offer(run),
      isEmitted: (eventName) => [...agents].some(({ emitDefs }) => emitDefs.has(eventName)),
      logger,
      metric,
    });

    /**
     * Hands the envelope to every attached agent that listens to it on one of `targets`; one of the
     * runtime's own only to those that listen to it by name.
     */
    const deliverToAgents = (
      targets: readonly ChannelName[],
      envelope: Envelope,
      waitForRoom: boolean,
    ): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (agents.size === 0) return Effect.void;
        const run = runs.record(envelope.meta.runId);
        // An ended run starts no invocations.
        if (run.outcome) return Effect.void;
        const transient = transientEvents.has(envelope.name);
        const deliveries: Array<[AttachedAgent, MailboxEntry]> = [];
        for (const agent of agents) {
          if (!hears(agent, envelope.name)) continue;
          const channel = targets.find((target) => agent.subscribedTo.has(target));
          if (channel === undefined || agent.delivered.has(envelope)) continue;
          agent.delivered.add(envelope);
          deliveries.push([agent, { envelope, channel, transient }]);
        }
        return Effect.forEach(
          deliveries,
          ([agent, entry]) => offer(agent, run, entry, waitForRoom),
          { discard: true },
        );
      });

    /* ─── Subscribers ─── */

    /**
     * Queues the events published to `channel` (that `filter` accepts), through the transport,
     * which never waits for it: a reader that lets the queue run full is ended.
     */
    const subscribe: EventPlane['subscribe'] = (channel, filter) =>
      Effect.gen(function* () {
        if (!channels.has(channel)) throw new Error(`Channel not found: ${channel}`);
        const queue = yield* Effect.acquireRelease(
          Queue.dropping<Envelope, SlowReaderError>(EVENTS_WAITING).pipe(
            Effect.tap((q) => Effect.sync(() => subscriberQueues.add(q))),
          ),
          (q) =>
            Effect.sync(() => subscriberQueues.delete(q)).pipe(Effect.andThen(Queue.shutdown(q))),
        );
        let isEnded = false;
        yield* transport.subscribe(channel, (envelope) =>
          Effect.sync(() => {
            if (isEnded || (filter && !filter(envelope))) return;
            // A queue shut down meanwhile (by its reader, or with the plane) takes nothing either.
            if (Queue.offerUnsafe(queue, envelope) || !Queue.isFullUnsafe(queue)) return;
            isEnded = true;
            const error = new SlowReaderError(channel, EVENTS_WAITING);
            logger.warn(`[m4trix] ${error.message}`, { channel });
            // After what waits for it.
            Queue.failCauseUnsafe(queue, Cause.fail(error));
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                logger.error(
                  `[m4trix] a subscriber of channel "${channel}" failed on ${envelope.name}:`,
                  Cause.pretty(cause),
                );
              }),
            ),
          ),
        );
        return queue;
      });

    /* ─── Publish ─── */

    const isTerminal = (envelope: Envelope): boolean =>
      terminalEvents.some((terminal) => {
        if (terminal.name !== envelope.name) return false;
        if (!terminal.when) return true;
        try {
          return terminal.when(envelope);
        } catch (error) {
          logger.warn(`[m4trix] endsOn(${envelope.name}) predicate threw; ignoring:`, error);
          return false;
        }
      });

    /** True for an event its run was started to wait for (`RunClaim.until`). */
    const isAwaited = ({ name, meta }: Envelope): boolean => {
      const run = runs.find(meta.runId);
      return run?.until?.has(name) === true && meta.eventId !== run.start?.id;
    };

    /** Names of the events that complete the run: those of the network, and its own. */
    const endingsOf = ({ until = new Set() }: RunRecord): readonly string[] => [
      ...new Set([...until, ...terminalEvents.map(({ name }) => name)]),
    ];

    /** Completes the envelope's run when it is a terminal event (`endsOn`, or its own `until`). */
    const completeOnTerminal = (envelope: Envelope): Effect.Effect<void> => {
      if (!isTerminal(envelope) && !isAwaited(envelope)) return Effect.void;
      const { name, meta } = envelope;
      const ending = startEnding(meta, runs.record(meta.runId), {
        status: 'completed',
        payload: { reason: 'terminal-event', event: name },
      });
      // Who tells of the end of a child run cannot wait for that of this one, which waits for it.
      if (isReservedEventName(name)) return Effect.asVoid(ending);
      return Effect.flatMap(ending, (fiber) => (fiber ? Fiber.join(fiber) : Effect.void));
    };

    /**
     * Counts `envelope` against its run's limits. Returns the limit it would exceed instead; such
     * an event is not published. Runtime events are never refused.
     */
    const admit = (run: RunRecord, envelope: Envelope, now: number): RunLimitName | undefined => {
      if (isReservedEventName(envelope.name)) {
        // The first event of a run, if it begins one.
        if (isReport(envelope)) run.startedAt ??= now;
        return undefined;
      }
      run.startedAt ??= now;
      if ((envelope.meta.depth ?? 0) > run.limits.maxDepth) return 'depth';
      // Transient events (token deltas, progress) may be numerous; loops among them still hit
      // `maxDepth`.
      if (transientEvents.has(envelope.name)) {
        run.transientEvents++;
        return undefined;
      }
      if (run.durableEvents >= run.limits.maxEvents) return 'events';
      run.durableEvents++;
      return undefined;
    };

    /** True for a run somebody began: from then on it has an owner. */
    const isClaimed = (runId: string): boolean => runs.find(runId)?.owner !== undefined;

    /**
     * Whose the run of `envelope` is, when it is not the envelope's: an event's principal and
     * conversation are those of its run. A run nobody has claimed becomes the envelope's. Runtime
     * events are always the run's own.
     */
    const otherOwnerOf = ({ name, meta }: Envelope): 'principal' | 'conversation' | undefined => {
      if (isReservedEventName(name)) return undefined;
      const run = runs.record(meta.runId);
      run.owner ??= { principalId: meta.principalId, principal: undefined };
      run.contextId ??= meta.contextId;
      register(meta.runId, run);
      if (run.owner.principalId !== meta.principalId) return 'principal';
      return run.contextId === meta.contextId ? undefined : 'conversation';
    };

    /** Tells who listens to the run, or to one it was begun in, about its event. */
    const tellListeners = (
      own: RunRecord,
      envelope: Envelope,
      targets: readonly ChannelName[],
    ): void => {
      for (const listener of own.listeners) listener(envelope, targets);
      for (let run: RunRecord | undefined = own; run; run = run.parent?.run) {
        for (const listener of run.treeListeners) listener(envelope, targets);
      }
    };

    /** Fails the run of `meta` for going over `limit`. */
    const failOnLimit = (
      meta: RunMeta,
      limit: RunLimitName,
      agentId?: string,
    ): Effect.Effect<void> => {
      const { limits } = runs.record(meta.runId);
      const max = {
        depth: limits.maxDepth,
        events: limits.maxEvents,
        runs: limits.maxRuns,
        tokens: limits.maxTokens,
        cost: limits.maxCostUsd,
      }[limit];
      return endRun(meta, limitExceededOutcome(limit, max, agentId)).pipe(Effect.asVoid);
    };

    /** A limit that cannot count would be noticed with the invoice. */
    const warnOfUnknownCost = (
      { model }: UsageReport,
      { runId }: RunMeta,
      agentId: string,
    ): void => {
      if (warnedOfUnknownCost.has(network)) return;
      warnedOfUnknownCost.add(network);
      logger.warn(
        `[m4trix] maxCostUsd does not count ${model ? `"${model}"` : 'a model call'}: agent ` +
          `"${agentId}" reported its usage without a costUsd. Report one (0 if it is free), or set ` +
          'maxTokens.',
        { agentId, runId },
      );
    };

    /** Lifecycle events that are not stored, although others like them are. */
    const unkept = new WeakSet<Envelope>();

    /** For an event that is lost although the end of its run does not say so. */
    const logUnstored = ({ name, meta }: Envelope, { cause }: NetworkStoreError): void =>
      logger.error(`[m4trix] could not store ${name} of run ${meta.runId}:`, cause);

    /** True for a write that the store refused, as the run is not this process's any more. */
    const isRefused = ({ cause }: NetworkStoreError): boolean => isFencedError(cause);
    /** For an event that steers: another run has it already, or no run is to have it any more. */
    const isUnwanted = ({ cause }: NetworkStoreError): boolean => isOver(cause);
    const isFinal = (error: NetworkStoreError): boolean => isRefused(error) || isUnwanted(error);

    /**
     * Has `write` tell the store of an event, and tries that again when it fails
     * (`STORE_WRITE_ATTEMPTS`), as long as `isWanted`. What the store refuses it will never take.
     */
    const persist = <A>(
      eventName: string,
      write: () => Promise<A>,
      isWanted: () => boolean,
    ): Effect.Effect<A, NetworkStoreError> =>
      Effect.suspend(() => {
        let failures = 0;
        let failure: NetworkStoreError | undefined;
        const attempt = Effect.tryPromise({
          try: write,
          catch: (cause) => new NetworkStoreError(eventName, cause),
        }).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              failure = error;
              failures++;
              if (isFinal(error)) return;
              metric?.({
                name: 'm4trix.store.append.errors',
                kind: 'counter',
                unit: '{error}',
                value: 1,
                attributes: { final: failures >= STORE_WRITE_ATTEMPTS },
              });
            }),
          ),
        );
        return Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
          Effect.suspend(() => (failure && !isWanted() ? Effect.fail(failure) : attempt)).pipe(
            Effect.retry({
              schedule: Schedule.exponential(STORE_RETRY_BASE),
              times: STORE_WRITE_ATTEMPTS - 1,
              while: (error) => isWanted() && !isFinal(error),
            }),
            Effect.onExit((exit) =>
              metric
                ? Effect.flatMap(Clock.currentTimeMillis, (endedAt) =>
                    Effect.sync(() =>
                      metric({
                        name: 'm4trix.store.append.duration_ms',
                        kind: 'histogram',
                        unit: 'ms',
                        value: endedAt - startedAt,
                        attributes: { status: Exit.isSuccess(exit) ? 'ok' : 'error' },
                      }),
                    ),
                  )
                : Effect.void,
            ),
          ),
        );
      });

    /**
     * Has `write` store a durable event's stored copy (`storedCopyOf`), see `persist`. Not for an
     * event whose copy is not JSON-compatible: payloads were checked before publishing and typed
     * meta is JSON once stamped, so this is meta fields an untyped caller added.
     */
    const writeCopy = <A>(
      envelope: Envelope,
      targets: readonly ChannelName[],
      write: (stored: StoredEvent, key: AgentNetworkStoreKey) => Promise<A>,
      isWanted: () => boolean = () => true,
    ): Effect.Effect<A, NetworkStoreError> =>
      Effect.suspend(() => {
        const copy = payloads.storedCopyOf(envelope, targets);
        if (Result.isFailure(copy)) {
          // Nothing to retry: the event cannot be stored as it is.
          logger.error(
            `[m4trix] could not store ${envelope.name} of run ${envelope.meta.runId}: ` +
              copy.failure.message,
          );
          return Effect.fail(new NetworkStoreError(envelope.name, copy.failure));
        }
        const stored = copy.success;
        return persist(envelope.name, () => write(stored, storeKeyOf(envelope.meta)), isWanted);
      });

    /** For a lifecycle event that could not be stored, and is published all the same. */
    const leaveUnstored = (envelope: Envelope, error: NetworkStoreError): void => {
      logUnstored(envelope, error);
      unkept.add(envelope);
    };

    /**
     * Appends a durable event to the store, which refuses it when this process does not have the run
     * any more. A lifecycle event that cannot be stored is still delivered (logged instead). Any other
     * event, a fold checkpoint included, fails its run. So does the report of a detached run: what
     * waits to steer goes to the next one then.
     */
    const writeToStore = (
      place: RunPlace | undefined,
      envelope: Envelope,
      targets: readonly ChannelName[],
      storeIn: Steerer['storeIn'],
    ): Effect.Effect<void, NetworkStoreError> =>
      writeCopy(envelope, targets, (stored, key) => {
        if (place && storeIn) {
          return storeIn(place, transientEvents.has(envelope.name) ? undefined : stored);
        }
        return store.runs && place
          ? store.append(key, stored, place.guard())
          : store.append(key, stored);
      }).pipe(
        Effect.catch((error) =>
          isRunLifecycleEnvelope(envelope) && !isReport(envelope) && !isRefused(error)
            ? Effect.sync(() => leaveUnstored(envelope, error))
            : Effect.fail(error),
        ),
      );

    /** Marks the runs of the tree under `root` as lost, and ends them here without a word of it. */
    const loseTree = (root: RunInTree): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (root.run.isLost) return Effect.void;
        const { runId } = root.meta;
        logger.error(
          `[m4trix] lost run ${runId}: another process has it, as this one was silent for longer ` +
            'than its lease. What its agents still do here is dropped.',
        );
        for (const run of runs.active()) {
          if (rootOf({ meta: root.meta, run }).run !== root.run) continue;
          run.isCut = true;
          run.isLost = true;
          run.place?.lose();
        }
        // Agents see it like a stop.
        return Effect.asVoid(startEnding(root.meta, root.run, cancelled('requested')));
      });

    /** To be called when the store has refused to write to the run: finds out why, and ends it. */
    const leaveRun = (meta: RunMeta, run: RunRecord): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (run.isLost) return Effect.void;
        run.isCut = true;
        // It is on its way to another process anyway.
        if (run.isHandedOver) return Effect.void;
        return Effect.flatMap(isDeleted(run), (isGone) =>
          isGone
            ? Effect.asVoid(endRun(meta, cancelled('deleted')))
            : loseTree(rootOf({ meta, run })),
        );
      });

    /** Whether it went with its conversation. If the store does not say, who asks later will know. */
    const isDeleted = ({ place }: RunRecord): Effect.Effect<boolean> =>
      Effect.promise(async () => place?.isDeleted().catch(() => false) ?? false);

    /**
     * Has the run-end event stored with the place of its run given back, and calls `onStored` before
     * the next one in line has its turn. When it cannot be stored the place is free all the same: a
     * run that failed because its store is down must still end, for its clients and for who comes
     * next. Fails when another process has the run: then this one says nothing of an end.
     */
    const closeRun = (
      run: RunRecord,
      place: RunPlace,
      envelope: Envelope,
      targets: readonly ChannelName[],
      onStored: () => void,
    ): Effect.Effect<void, NetworkStoreError> =>
      Effect.suspend(() => {
        /** Nothing is stored of a run that never began. */
        const leaveOut = (): void => {
          run.neverBegan = run.outcome?.status === 'cancelled';
          unkept.add(envelope);
        };
        if (place.hasBegun() === false) {
          leaveOut();
          return Effect.andThen(Effect.sync(onStored), leavePlace(place));
        }
        /** The conversation is gone, and with it all that the store had of the run. */
        const endDeleted = Effect.sync(() => {
          unkept.add(envelope);
          onStored();
          place.lose();
        });
        const endRefused = (error: NetworkStoreError): Effect.Effect<void, NetworkStoreError> =>
          Effect.flatMap(isDeleted(run), (isGone) =>
            isGone
              ? endDeleted
              : Effect.andThen(loseTree(rootOf({ meta: envelope.meta, run })), Effect.fail(error)),
          );
        if (run.isCut) {
          return endRefused(
            new NetworkStoreError(envelope.name, new RunFencedError(envelope.meta.runId)),
          );
        }
        return Effect.matchEffect(writeCopy(envelope, targets, place.close), {
          onSuccess: () =>
            Effect.sync(() => {
              // Its start was not stored in the end.
              if (place.hasBegun() === false) leaveOut();
              onStored();
              place.passOn();
            }),
          onFailure: (error) => {
            if (isRefused(error)) return endRefused(error);
            leaveUnstored(envelope, error);
            onStored();
            // Who waits for the event that ends the run does not wait for that.
            return Effect.asVoid(Effect.forkDetach(leavePlace(place)));
          },
        });
      });

    /**
     * Runs `write` once the earlier writes of its run are done. Its place in that order is that of
     * the call. It runs on its own, so a publisher interrupted meanwhile does not skip it.
     */
    const inOrder = <A, E>(run: RunRecord, write: Effect.Effect<A, E>): Effect.Effect<A, E> => {
      const written = run.writes.then(() => Effect.runPromiseExit(write));
      run.writes = written.then(() => {
        run.writing = undefined;
      });
      return Effect.flatten(Effect.promise(() => written));
    };

    /** Writes `envelope` in its turn, and calls `onStored` when it is stored, before the next one. */
    const writeInOrder = (
      run: RunRecord,
      envelope: Envelope,
      targets: readonly ChannelName[],
      onStored: () => void,
      storeIn?: Steerer['storeIn'],
    ): Effect.Effect<void, NetworkStoreError> => {
      // The run forgets it when it is over here, and a write may still be on its way then.
      const { place } = run;
      return inOrder(
        run,
        Effect.suspend(() => {
          run.writing = envelope.meta.eventId;
          return place && isRunEndEnvelope(envelope)
            ? closeRun(run, place, envelope, targets, onStored)
            : Effect.map(writeToStore(place, envelope, targets, storeIn), onStored);
        }),
      );
    };

    /* ─── The place of a run ─── */

    /**
     * Says that the run waits for its place, and where it stands: to who listens to it, never to
     * agents or tracers, and nothing of it is stored.
     */
    const tellWaiting = (
      meta: RunMeta,
      run: RunRecord,
      { id, accepted }: RunStart,
      position: number,
    ): void => {
      run.waiting ??= Deferred.makeUnsafe();
      const isOfReport = run.place?.isReport === true;
      if (closedToNewRuns && !run.parent && !isOfReport && !mayStillBegin(run.begunAs)) {
        // The network stops: this run will not begin any more.
        Effect.runFork(refuse(meta, run));
        return;
      }
      const envelope = stampEnvelope(
        {
          name: RunLifecycleEvent.queued,
          meta: { ...ownedMeta(meta), causationId: id },
          payload: { position },
        },
        Date.now(),
      ) as RunQueuedEnvelope;
      run.queuedAs = envelope;
      Deferred.doneUnsafe(accepted, Exit.void);
      if (run.steerer) offerIn(network.getRunRegistry(), envelope.meta);
      // Nobody has sent it, so there is nobody who waits.
      if (isOfReport) return;
      const tell = Effect.suspend(() => {
        // Something else is to be said of it by now.
        if (run.queuedAs !== envelope) return Effect.void;
        tellListeners(run, envelope, channelNames);
        return transport.publish(channelNames, envelope);
      });
      Effect.runFork(run.begunAs ? Effect.andThen(run.begunAs.introduced, tell) : tell);
    };

    /**
     * Gets the run its place in the conversation, for which it may have to wait. `envelope`, the
     * event it starts with, is stored with that; `onStored` is called then. Succeeds with `false` for
     * a run that was over before.
     */
    const openRun = (
      run: RunRecord,
      { accepted }: RunStart,
      place: RunPlace,
      envelope: Envelope,
      targets: readonly ChannelName[],
      onStored: () => void,
    ): Effect.Effect<boolean, unknown> => {
      const askStore = async (): Promise<PlaceAnswer> => {
        stopWaiting(run);
        run.writing = envelope.meta.eventId;
        // Not again for one that is over by now: others may have had their turn since. Who hands it
        // over has to know whether there is a run.
        const isWanted = (): boolean => !run.outcome || (run.isHandedOver && !run.isLost);
        const answer = await Effect.runPromise(
          transientEvents.has(envelope.name)
            ? persist(envelope.name, () => place.open(), isWanted)
            : writeCopy(envelope, targets, place.open, isWanted),
        );
        if (answer.status !== 'opened') run.writing = undefined;
        return answer;
      };
      const ask = async (): Promise<PlaceAnswer> => {
        const goingOn = place.busyWith();
        // It goes to a run that has its time to drain, or to none: no other one begins, unless the
        // next process goes on with that.
        if (!goingOn && closedToNewRuns && place.isReport && !handsOverRuns) {
          throw new NetworkStoppedError();
        }
        if (!goingOn) await run.begunAs?.assertWanted?.();
        // It may be over since it was its turn: then the store does not hear of it.
        const inTheWay = goingOn ?? (run.outcome ? envelope.meta : undefined);
        const answer = inTheWay ? { status: 'busy' as const, run: inTheWay } : await askStore();
        if (answer.status === 'busy') {
          // It had asked before it was refused, and there is no turn for it any more.
          if (run.isRefused) Effect.runFork(refuse(envelope.meta, run));
          run.waiting ??= Deferred.makeUnsafe();
          // A run may have begun there meanwhile.
          if (run.steerer) offerIn(network.getRunRegistry(), envelope.meta);
        }
        return answer;
      };
      return inOrder(
        run,
        Effect.gen(function* () {
          const hasBegun = yield* Effect.tryPromise({
            try: () => place.take(ask),
            catch: (error) => error,
          });
          if (!hasBegun) return false;
          run.steerer?.close();
          run.queuedAs = undefined;
          recordWait(place);
          Deferred.doneUnsafe(accepted, Exit.void);
          // Who reads the events of its parent knows it before its first own one.
          if (run.begunAs) yield* run.begunAs.introduced;
          onStored();
          return true;
        }),
      );
    };

    /** Reports how long the run waited, once that is over. */
    const recordWait = ({ policy, waitingSince }: RunPlace): void => {
      const since = waitingSince();
      if (since === undefined) return;
      metric?.({
        name: 'm4trix.run.wait.duration_ms',
        kind: 'histogram',
        unit: 'ms',
        value: Math.max(0, Date.now() - since),
        attributes: { whenBusy: policy === 'parallel' || policy === 'reject' ? 'queue' : policy },
      });
    };

    /** What becomes of a run that did not get its place, because of `error`. */
    const failToOpen = (
      { runId, contextId }: RunMeta,
      run: RunRecord,
      start: RunStart,
      event: string,
      error: unknown,
    ): Effect.Effect<unknown> => {
      const isRefusal = error instanceof ConversationBusyError || isNameTaken(error);
      if (isRefusal && !run.outcome && !Deferred.isDoneUnsafe(start.accepted)) {
        return Effect.sync(() => {
          run.steerer?.close();
          drop(run, start, error);
        });
      }
      if (error instanceof NetworkStoppedError) {
        return endRun({ runId, contextId }, cancelled('shutdown'));
      }
      if (error instanceof ConversationDeletedError) {
        return endRun({ runId, contextId }, cancelled('deleted'));
      }
      if (error instanceof DuplicateRunError) {
        return becomeEarlier(runId, run, start, error.earlier);
      }
      // Who has the run that it was begun in by now begins it there.
      if (run.begunAs?.isOfLost?.()) return becomeNobodys({ runId, contextId }, run);
      const cause =
        error instanceof NetworkStoreError ? error : new NetworkStoreError(event, error);
      const failed = Effect.suspend(() => failFor({ runId, contextId }, run, cause));
      const { parent } = run;
      // It is the run it was to begin in that this process does not have any more.
      return parent && isRefused(cause)
        ? Effect.andThen(leaveRun(parent.meta, parent.run), failed)
        : failed;
    };

    /**
     * The run waited, which was told, and is the one of another process now. Who reads the conversation
     * is told that it is over, but not when that one has its id, or its event: that goes on.
     */
    const becomeEarlier = (
      runId: string,
      run: RunRecord,
      start: RunStart,
      earlier: EarlierRun,
    ): Effect.Effect<unknown> =>
      Effect.suspend(() => {
        if (run.outcome) return Effect.void;
        const meta = { runId, contextId: earlier.contextId };
        if (earlier.withdrawn) {
          // By a cancel of this process: that one ends it, and says so to who asked for it.
          if (run.place?.isBeingWithdrawn()) return Effect.void;
          return endRun(meta, cancelled(earlier.withdrawn));
        }
        run.earlier = earlier;
        if (earlier.isTaker && earlier.startId === start.id) {
          const taker = { runId: earlier.runId, contextId: earlier.contextId };
          run.steerer?.close();
          drop(run, start);
          network
            .getRunRegistry()
            .steered(runId, { meta: taker, principalId: run.owner?.principalId });
          return Effect.void;
        }
        return earlier.runId === runId
          ? becomeNobodys(meta, run)
          : endRun(meta, cancelled('requested'));
      });

    /** Ends a run that never began, and that another process has, or is to begin. */
    const becomeNobodys = (meta: RunMeta, run: RunRecord): Effect.Effect<unknown> => {
      run.neverBegan = true;
      run.isCut = true;
      run.isLost = true;
      run.place?.lose();
      return endRun(meta, cancelled('requested'));
    };

    /**
     * Forgets a run in which nothing has happened, as there is none: it was refused, which only who
     * began it is told, or another one has taken its event.
     */
    const drop = (run: RunRecord, { accepted, isStored }: RunStart, refusal?: RunRefusal): void => {
      const outcome = cancelled('requested');
      run.outcome = outcome;
      run.neverBegan = true;
      unregister(run);
      runs.forget(run.runId);
      Deferred.doneUnsafe(accepted, refusal ? Exit.fail(refusal) : Exit.void);
      Deferred.doneUnsafe(isStored, Exit.void);
      Deferred.doneUnsafe(run.ended, Exit.succeed(outcome));
      Deferred.doneUnsafe(run.concluded, Exit.void);
    };

    /**
     * The `targets` that accept the envelope's event (see `channel.events([...])`); each refusal is
     * logged. Agents' emits arrive pre-filtered, so this only refuses external publishes.
     */
    const acceptingChannels = (
      targets: readonly ChannelName[],
      envelope: Envelope,
    ): readonly ChannelName[] =>
      targets.filter((target) => {
        const channel = channels.get(target);
        if (!channel || channelAcceptsEvent(channel, envelope.name)) return true;
        logger.warn(
          `[m4trix] refused "${envelope.name}" on channel "${target}": the channel does not declare it (channel.events([...]))`,
          { event: envelope.name, channel: target, runId: envelope.meta.runId },
        );
        return false;
      });

    type PublishOptions = {
      /** From outside: waits for room in a full mailbox (see `OfferToMailbox`). */
      readonly waitForRoom: boolean;
      /** Runs once the run has taken the event, while it still counts as going on in it. */
      readonly onTaken?: (run: RunRecord) => void;
      /** Runs once the event is told to who listens: a durable one when it is stored. */
      readonly onStored?: () => void;
      /** It is also taken when the run was cancelled, as one of its last words. */
      readonly canBeLast?: boolean;
      /** Agents get the event. Default: `true`, but for the runtime's own. */
      readonly toAgents?: boolean;
      /** This one has it already. */
      readonly takenBy?: AttachedAgent | undefined;
      /** For an event that steers (see `Steerer`). */
      readonly storeIn?: Steerer['storeIn'];
    };

    const publishTo = (
      requested: readonly ChannelName[],
      published: Envelope,
      options: PublishOptions,
    ): Effect.Effect<boolean> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const targets = acceptingChannels(requested, published);
        // Refused by every channel it was meant for: not published at all.
        if (targets.length === 0 && requested.length > 0) return Effect.succeed(false);
        const envelope = stampEnvelope(published, now);
        const otherOwner = otherOwnerOf(envelope);
        if (otherOwner) {
          // Keeps one principal's events out of another's run (and its history and streams).
          logger.warn(
            `[m4trix] refused ${envelope.name} for run ${envelope.meta.runId}: the run belongs to another ${otherOwner}`,
            { event: envelope.name, runId: envelope.meta.runId },
          );
          return Effect.succeed(false);
        }
        const run = runs.record(envelope.meta.runId);
        return onItsWay(run, publishInto(run, targets, envelope, options), options);
      });

    /** Until `publishing` is done, its run is not over, nor are the streams that read a channel. */
    const onItsWay = <A>(
      run: RunRecord,
      publishing: Effect.Effect<A>,
      { waitForRoom }: PublishOptions,
    ): Effect.Effect<A> => {
      const toAll =
        subscriberQueues.size > 0 ? internals.runStreams.sending(publishing) : publishing;
      // What its own agents publish counts from their emit on (see `enqueue`).
      return waitForRoom ? asWork(run, toAll) : toAll;
    };

    /** Once for a run: no event says so, as that was cancelled, whatever else goes wrong in it. */
    const warnOfExcess = (
      lastWords: LastWords,
      { name, meta }: Envelope,
      limit: RunLimitName,
    ): void => {
      if (lastWords.isExcessLogged) return;
      lastWords.isExcessLogged = true;
      logger.warn(
        `[m4trix] dropped "${name}", which agent "${meta.agentId}" emitted after the run ` +
          `${meta.runId} was cancelled, and whatever follows: the run is over its limit of ${limit}`,
        { event: name, agentId: meta.agentId, runId: meta.runId },
      );
    };

    /** `publishTo` for an event from outside, which may be the first of its run: that begins it. */
    const publishFromOutside = (
      requested: readonly ChannelName[],
      published: Envelope,
      options: Omit<PublishOptions, 'waitForRoom'> = {},
      settings: RunSettings = {},
    ): Effect.Effect<boolean, ConversationBusyError> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const { runId } = published.meta;
        const outside = { ...options, waitForRoom: true };
        if (isClaimed(runId)) return publishTo(requested, published, outside);
        if (closedToNewRuns) {
          logger.warn(
            `[m4trix] refused ${published.name}: the network is stopping and takes no new run (${runId})`,
            { event: published.name, runId },
          );
          return Effect.succeed(false);
        }
        if (!starter) return publishTo(requested, published, outside);
        const targets = acceptingChannels(requested, published);
        if (targets.length === 0 && requested.length > 0) return Effect.succeed(false);
        const envelope = stampEnvelope(published, now);
        return starter.begin(envelope, targets, publishTo(targets, envelope, outside), settings);
      });

    /** Publishes `envelope` in `run`, unless that is over. */
    const publishInto = (
      run: RunRecord,
      targets: readonly ChannelName[],
      envelope: Envelope,
      options: PublishOptions,
    ): Effect.Effect<boolean> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        // The end of a run that was deleted is still to be told.
        if (run.isLost || (run.isCut && !isRunEndEnvelope(envelope))) return Effect.succeed(false);
        const isRuntimes = isReservedEventName(envelope.name) && !isReport(envelope);
        // The next process says what there is to say of it.
        if (run.isHandedOver && isRuntimes && isRunLifecycleEnvelope(envelope)) {
          return Effect.succeed(false);
        }
        const { waitForRoom, onTaken, onStored, toAgents = !isRuntimes } = options;
        const { start } = run;
        const isStart = start !== undefined && start.id === envelope.meta.eventId;
        // The run's end is its last event: nothing is added to one that is over. Only the runtime
        // still has something to say until then, and agents their last words.
        const lastWords = options.canBeLast ? run.lastWords : undefined;
        if (isRuntimes ? run.isClosed : run.outcome && !lastWords) return Effect.succeed(false);
        if (!isRuntimes && start && !isStart && !Deferred.isDoneUnsafe(start.isStored)) {
          return Effect.andThen(
            Deferred.await(start.isStored),
            publishInto(run, targets, envelope, options),
          );
        }
        const exceeded = admit(run, envelope, now);
        if (exceeded) {
          // In the next process it is over the limit as well.
          if (run.isHandedOver) return Effect.succeed(false);
          if (lastWords) warnOfExcess(lastWords, envelope, exceeded);
          return failOnLimit(envelope.meta, exceeded).pipe(Effect.as(false));
        }
        if (lastWords) markLastWord(lastWords, envelope);
        onTaken?.(run);
        if (isRunEndEnvelope(envelope)) run.isClosed = true;
        options.takenBy?.delivered.add(envelope);
        // A fold checkpoint is published to no channel: stored and traced (once, with channel
        // ''), never delivered, not even to reply waiters.
        const checkpoint = isFoldCheckpointEvent(envelope);
        const tell = (): void => {
          if (!checkpoint) tellListeners(run, envelope, targets);
          // After the listeners: a run is over once they have its run-end event.
          onStored?.();
        };
        const trace = Effect.forEach(
          checkpoint ? [''] : targets,
          (channel) =>
            Effect.promise(() =>
              networkTracer.onEventPublish({
                channel,
                name: envelope.name,
                meta: envelope.meta,
                payload: checkpoint ? tracedCheckpoint(envelope) : envelope.payload,
              }),
            ),
          { concurrency: 'unbounded', discard: true },
        );
        const deliver = (
          start && isRunEndEnvelope(envelope)
            ? // The first there is to say of a run that failed before it began.
              Effect.suspend(() =>
                run.neverBegan ? Effect.void : Effect.andThen(start.trace, trace),
              )
            : trace
        ).pipe(
          // Nobody begins anything in a run that has spent its budget.
          Effect.andThen(
            toAgents && !exceededBudget(run)
              ? deliverToAgents(targets, envelope, waitForRoom)
              : Effect.void,
          ),
          Effect.andThen(isStart ? Effect.sync(() => hasDelivered(run, start)) : Effect.void),
          // Subscribers of the target channels, and reply waiters (also for no channel at all).
          Effect.andThen(checkpoint ? Effect.void : transport.publish(targets, envelope)),
          Effect.andThen(completeOnTerminal(envelope)),
          Effect.as(true),
        );
        if (isStart && run.place) {
          return openRun(run, start, run.place, envelope, targets, tell).pipe(
            Effect.matchEffect({
              onSuccess: (hasBegun) =>
                Effect.andThen(
                  hasBegun ? start.trace : Effect.void,
                  Effect.flatMap(hasBegun ? reasonToEnd(run) : Effect.undefined, (why) => {
                    if (why) return endAtStart(targets, envelope, trace, why);
                    if (!hasBegun && run.isHandedOver) run.neverBegan = true;
                    Deferred.doneUnsafe(start.isStored, Exit.void);
                    // Another run has the event, and has delivered it.
                    if (!hasBegun && run.steerer?.isTaken()) return Effect.succeed(true);
                    // Over meanwhile (a slow `onRunStart`): nothing may follow a run's end.
                    return run.outcome ? Effect.succeed(false) : deliver;
                  }),
                ),
              onFailure: (error) =>
                Effect.as(failToOpen(envelope.meta, run, start, envelope.name, error), false),
            }),
          );
        }
        /** Who publishes it from outside may give up on that: the run has it by now all the same. */
        const seeThrough = (publishing: Effect.Effect<boolean>): Effect.Effect<boolean> =>
          waitForRoom && !isRuntimes
            ? Effect.flatMap(
                Effect.forkDetach(onItsWay(run, publishing, options), { startImmediately: true }),
                Fiber.join,
              )
            : publishing;
        // Transient events are streamed and traced, never stored (so never in history).
        if (transientEvents.has(envelope.name) && !options.storeIn) {
          tell();
          return seeThrough(deliver);
        }
        // A durable event is delivered once it is stored. One that could not be stored is not
        // delivered at all (history never misses an event an agent saw); its run fails.
        const publishing = writeInOrder(run, envelope, targets, tell, options.storeIn).pipe(
          Effect.matchEffect({
            onSuccess: () => deliver,
            onFailure: (error) => {
              if (isUnwanted(error)) return Effect.succeed(false);
              if (isRefused(error)) return Effect.as(leaveRun(envelope.meta, run), false);
              return Effect.map(failFor(envelope.meta, run, error), (hasFailed) => {
                // Its agent handles its event again when the run was handed over.
                if (!hasFailed && !run.isHandedOver) logUnstored(envelope, error);
                return false;
              });
            },
          }),
        );
        return seeThrough(publishing);
      });

    /** Why a run that has just got its place is to end at once (see `TrackedRun.endAtStart`). */
    const reasonToEnd = (run: RunRecord) =>
      Effect.gen(function* () {
        for (const why of run.endsAtStart) {
          const answer = why();
          const reason = answer instanceof Promise ? yield* Effect.promise(() => answer) : answer;
          if (run.outcome) return undefined;
          if (reason) return reason;
        }
        return undefined;
      });

    /** Ends a run whose first event, `envelope`, is stored: all but its agents are told of that. */
    const endAtStart = (
      targets: readonly ChannelName[],
      envelope: Envelope,
      trace: Effect.Effect<void>,
      reason: RunCancelledPayload['reason'],
    ): Effect.Effect<boolean> =>
      trace.pipe(
        Effect.andThen(transport.publish(targets, envelope)),
        Effect.andThen(endRun(envelope.meta, cancelled(reason))),
        Effect.as(false),
      );

    /** From here on what waits in the conversation may steer the run: its agents have what is first. */
    const hasDelivered = (run: RunRecord, start: RunStart): void => {
      start.isDelivered = true;
      internals.steering.offer(run);
    };

    const inPublishSpan = <E>(
      publishing: Effect.Effect<boolean, E>,
      { name, meta, payload }: Envelope,
      channel?: ChannelName,
    ): Effect.Effect<boolean, E> =>
      inSpan(publishing, 'event.publish', () => ({
        'event.name': name,
        'event.payload': payloadForSpan(payload),
        ...(channel !== undefined && { channel }),
        runId: meta.runId,
        contextId: meta.contextId,
      }));
    const namesOf = (targets: readonly ConfiguredChannel[]): ChannelName[] =>
      targets.map(({ name }) => name);

    const publish = (
      channel: ChannelName,
      envelope: Envelope,
      settings?: RunSettings,
    ): Effect.Effect<boolean, ConversationBusyError> =>
      inPublishSpan(publishFromOutside([channel], envelope, {}, settings), envelope, channel);

    const publishToChannels = (
      targetChannels: readonly ConfiguredChannel[],
      envelope: Envelope,
      options?: Omit<PublishOptions, 'waitForRoom'>,
    ): Effect.Effect<boolean, ConversationBusyError> =>
      inPublishSpan(publishFromOutside(namesOf(targetChannels), envelope, options), envelope);

    /** `publishTo` for what comes from the runtime or from the agents of the run. */
    const publishToChannelsWith = (
      targetChannels: readonly ConfiguredChannel[],
      envelope: Envelope,
      options: PublishOptions,
    ): Effect.Effect<boolean> =>
      inPublishSpan(publishTo(namesOf(targetChannels), envelope, options), envelope);

    const publishAndAwait = (
      targetChannels: readonly ConfiguredChannel[],
      envelope: Envelope,
      match: (reply: Envelope) => boolean,
      options?: { timeout?: Duration.Input },
    ): Effect.Effect<Envelope, AskTimeoutError | ConversationBusyError> =>
      Effect.scoped(
        Effect.gen(function* () {
          const timeout = options?.timeout ?? DEFAULT_REPLY_TIMEOUT;
          assertDuration(timeout, 'publishAndAwait: timeout');
          // Stamped first: the transport tells the request from its replies by `eventId`.
          const request = stampEnvelope(envelope, yield* Clock.currentTimeMillis);
          // Noted before the transport has them, which may hand on copies.
          const lastWords = new Set<string | undefined>();
          const noteLastWord = (event: Envelope): void => {
            if (isLastWord(event)) lastWords.add(event.meta.eventId);
          };
          const reply = yield* transport.expectReply(
            request,
            (candidate) => !lastWords.has(candidate.meta.eventId) && match(candidate),
          );
          // The run it is an event of goes on for as long as its reply is waited for.
          let asked: RunRecord | undefined;
          yield* Effect.addFinalizer(() => {
            asked?.listeners.delete(noteLastWord);
            return asked ? finishWork(asked) : Effect.void;
          });
          yield* publishToChannels(targetChannels, request, {
            onTaken: (run) => {
              beginWork(run);
              run.listeners.add(noteLastWord);
              asked = run;
            },
          });
          return yield* awaitReplyWithin(reply, request.name, timeout);
        }),
      );

    const shutdown = Effect.suspend(() => {
      shutDown = true;
      const active = [...runs.active()];
      for (const run of active) dropUnstored(run);
      // Where agents run, who started them still ends their runs.
      if (!starter) releaseRuns();
      const queues = [...subscriberQueues];
      const outboxes = active.flatMap((run) => (run.outbox ? [run.outbox] : []));
      return Effect.all(
        [
          Effect.forEach(queues, Queue.shutdown, { discard: true }),
          Effect.forEach(outboxes, Queue.shutdown, { discard: true }),
        ],
        { discard: true },
      );
    });

    /* ─── Run lifecycle ─── */

    /** `meta` of a runtime event about the run, with the run's principal. */
    const ownedMeta = (meta: RunMeta): EventMeta => {
      const { runId, contextId } = meta;
      return { runId, contextId, ...metaOfPrincipal(runs.find(runId)?.owner?.principalId) };
    };

    /**
     * Ends the run unless it has ended, or with `ifQuiet` when something is going on in it
     * (`undefined`): its outcome is set, the runs begun in it end and its invocations are aborted,
     * then the returned fiber publishes its run-end event, after those of the runs begun in it, and
     * releases it. That fiber belongs to nobody: who ends a run may be interrupted by its end (an
     * agent's `complete()` runs in its request's scope), and the run-end event must still be stored
     * and reach streams.
     */
    const startEnding = (
      meta: RunMeta,
      run: RunRecord,
      requested: RunOutcome,
      { ifQuiet = false } = {},
    ): Effect.Effect<Fiber.Fiber<void> | undefined> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        if (run.outcome || (ifQuiet && run.pending > 0)) return Effect.succeed(undefined);
        if (run.steerer?.isMoving()) {
          // There may be no run any more once that is known.
          return Effect.andThen(
            run.steerer.settled,
            startEnding(meta, run, requested, { ifQuiet }),
          );
        }
        // The store may be about to say that a run has begun: who hands it over waits for that.
        const mayHaveBegun = run.isHandedOver && run.place?.hasBegun() === undefined;
        if (run.start && run.place?.mayBeTaken() && !mayHaveBegun) {
          return Effect.andThen(
            endShared(meta, run, run.start, run.place, requested),
            startEnding(meta, run, requested, { ifQuiet }),
          );
        }
        run.steerer?.close();
        // The run-end event reports the usage spent until now.
        const outcome = withRunUsage(requested, run.usage && snapshotUsage(run.usage));
        run.outcome = outcome;
        // Nobody would keep them.
        if (!run.isCut) openLastWords(run);
        // Those that are on their way are stored, and there are no others.
        if (run.isHandedOver) closeLastWords(run);
        for (const note of run.isHandedOver ? run.putOff.splice(0) : []) note();
        run.queuedAs = undefined;
        if (run.start) {
          Deferred.doneUnsafe(run.start.accepted, Exit.void);
          // Whoever has begun a run that is handed over has to know whether the store has it.
          const isToBeSeen = run.isHandedOver && run.place?.hasBegun() !== true;
          if (!isToBeSeen) Deferred.doneUnsafe(run.start.isStored, Exit.void);
        }
        let isRecorded = false;
        const record = (): void => {
          if (isRecorded || run.neverBegan || run.isLost) return;
          isRecorded = true;
          recordRunMetrics(metric, run, outcome, now);
        };
        // Queued events will not run; publishers waiting for room go free.
        closeMailboxes(run);
        const { begunAs } = run;
        const invocationsOver = Effect.forEach([...run.invocations], (d) => Deferred.await(d), {
          concurrency: 'unbounded',
          discard: true,
        }).pipe(Effect.andThen(begunAs?.introduced ?? Effect.void));
        const invocationsSettled = Effect.timeoutOption(invocationsOver, SETTLE_TIMEOUT);
        const conclude = (): void => {
          record();
          if (run.start) Deferred.doneUnsafe(run.start.isStored, Exit.void);
          begunAs?.onConcluded?.();
          Deferred.doneUnsafe(run.concluded, Exit.void);
        };
        const enqueue = (effect: Effect.Effect<void>): boolean => internals.enqueue(run, effect);
        const endHere = (childrenSettled: Effect.Effect<void>): Effect.Effect<unknown> =>
          invocationsSettled.pipe(
            Effect.andThen(Effect.sync(() => closeLastWords(run))),
            Effect.andThen(childrenSettled),
            // Ends with it. A store that hangs must not hang who waits for the run to be over.
            Effect.andThen(
              Effect.forkChild(Effect.sync(conclude).pipe(Effect.delay(RUN_END_WRITE_TIMEOUT))),
            ),
            Effect.andThen(lastWordsPublished(run, enqueue, RUN_END_WRITE_TIMEOUT)),
            // Of any other run it is only known once it is over whether it ever began.
            Effect.andThen(
              Effect.sync(() => {
                if (!run.place || run.place.hasBegun()) record();
              }),
            ),
            Effect.andThen(
              publishToChannelsWith(allChannels, runEndEnvelope(ownedMeta(meta), outcome), {
                waitForRoom: true,
                onStored: conclude,
              }),
            ),
          );
        /** Leaves it to another process, unless it never began. */
        const endElsewhere = (childrenSettled: Effect.Effect<void>): Effect.Effect<unknown> =>
          leaveToOthers(run, {
            returned: invocationsOver,
            enqueue,
            noteSpent: internals.notes.spent(run),
            timeout: SETTLE_TIMEOUT,
          }).pipe(
            Effect.andThen(childrenSettled),
            Effect.andThen(
              Effect.suspend(() => {
                if (run.place?.hasBegun() !== false) return Effect.void;
                run.neverBegan = true;
                // Who has begun it does that again, in the other process. Or that has its event too.
                if (run.parent || begunAs?.isOfLost?.() || run.place?.isShared()) {
                  return Effect.sync(() => run.place?.lose());
                }
                run.isHandedOver = false;
                run.isLost = false;
                run.isCut = false;
                return endHere(Effect.void);
              }),
            ),
          );
        const endAfter = (childrenSettled: Effect.Effect<void>): Effect.Effect<void> =>
          (run.isHandedOver ? endElsewhere : endHere)(childrenSettled).pipe(
            Effect.ensuring(Effect.sync(conclude)),
            Effect.ensuring(Effect.sync(() => begunAs?.onDelivered?.())),
            Effect.ensuring(retireRun(meta.runId, run)),
            Effect.asVoid,
          );
        const endChild = (child: RunMeta) =>
          startEnding(child, runs.record(child.runId), cancelled('parent-ended'));
        return Effect.flatMap(endChildren(run, endChild), (childrenSettled) => {
          for (const controller of run.leftBehind) controller.abort(reasonToLeave(run));
          run.leftBehind.clear();
          // Resolving `ended` interrupts the run's invocations, which aborts their signals.
          return Effect.andThen(
            Deferred.succeed(run.ended, outcome),
            Effect.forkDetach(endAfter(childrenSettled)),
          );
        });
      }).pipe(Effect.uninterruptible);

    /**
     * To be called before a run ends that waits for its turn, and whose event another process has as
     * well. That one is kept from beginning it, unless it is only here that nothing becomes of it, as
     * the app stops: then it is the run of that process.
     */
    const endShared = (
      { runId, contextId }: RunMeta,
      run: RunRecord,
      start: RunStart,
      place: RunPlace,
      requested: RunOutcome,
    ): Effect.Effect<unknown> => {
      const itself = { runId, contextId, startId: start.id };
      const reason = requested.status === 'cancelled' ? requested.payload.reason : undefined;
      run.isLeftInLine = reason === 'shutdown' && place.isShared();
      const isOnlyHere = reason === undefined || reason === 'shutdown';
      return run.isLeftInLine || (isOnlyHere && (place.isCopy || place.isReport))
        ? becomeEarlier(runId, run, start, itself)
        : Effect.flatMap(
            Effect.promise(() => place.withdraw(reason ?? 'shutdown')),
            (faster) => (faster ? becomeEarlier(runId, run, start, faster) : Effect.void),
          );
    };

    /** See `TrackedRun.refuse`. */
    const refuse = (meta: RunMeta, run: RunRecord): Effect.Effect<unknown> =>
      Effect.suspend(() => {
        run.isRefused = true;
        return run.place?.hasBegun() === false
          ? startEnding(meta, run, cancelled('shutdown'))
          : Effect.void;
      });

    /** Ends the run, and waits until its run-end event is published. `false`: it does not end by this. */
    const endAndWait = (...args: Parameters<typeof startEnding>): Effect.Effect<boolean> =>
      Effect.flatMap(startEnding(...args), (ending) =>
        ending ? Effect.as(Fiber.join(ending), true) : Effect.succeed(false),
      );

    function endRun(meta: RunMeta, outcome: RunOutcome): Effect.Effect<boolean> {
      return Effect.suspend(() => endAndWait(meta, runs.record(meta.runId), outcome));
    }

    /**
     * Fails `run` because of the store, which may take long to say so: by then this process may have
     * lost the run, and may carry it on again. That is another one here, and goes on.
     */
    const failFor = (
      meta: RunMeta,
      run: RunRecord,
      error: NetworkStoreError,
    ): Effect.Effect<boolean> => endAndWait(meta, run, storeErrorOutcome(error));

    /**
     * Leaves the tree of runs under `meta` to another process. Succeeds once it is over here: that it
     * has ended, for one that did so already.
     */
    const handOver = ({ runId, contextId }: RunMeta): Effect.Effect<void> =>
      Effect.suspend(() => {
        const root = runs.find(runId);
        if (!root) return Effect.void;
        // Its event may be on its way into another run: then there is none any more.
        if (root.steerer?.isMoving()) {
          return Effect.andThen(root.steerer.settled, handOver({ runId, contextId }));
        }
        // All of them at once: nothing that ends in one of them is told in another.
        for (const run of runs.active()) {
          if (!run.outcome && rootOf({ meta: { runId, contextId }, run }).run === root) {
            run.isHandedOver = true;
          }
        }
        return Effect.andThen(
          startEnding({ runId, contextId }, root, cancelled('shutdown')),
          Deferred.await(root.concluded),
        );
      });

    /** What it does when one of its runs finds one whose process is gone. */
    const foundBy: FoundBy = {
      stayFor: (work) => starter?.stayFor(work),
      tellEnd: (owed) => {
        if (starter && !shutDown) return starter.tellEnd(owed);
        const { run, result, data } = owed;
        const isLeft = internals.reports.leave(run.runId);
        if (data.origin && !isLeft) warnOfUntold(logger, run, outcomeOf(result), data.origin);
      },
      onLeft: (messages) => sentStarts.beginLeft(messages),
      onEnded: (ended) =>
        void traceEnded(networkTracer, ended, async (runId) => {
          const run = runs.find(runId);
          if (!run?.start || run.contextId === undefined) return undefined;
          await Effect.runPromise(run.start.trace);
          return { runId, contextId: run.contextId };
        }),
    };
    const sentStarts = createSentStarts({
      network,
      store,
      registry: network.getRunRegistry(),
      internals: () => internals,
      beginRun: () => starter?.begin,
      stayFor: (work) => starter?.stayFor(work),
      publish: (targets, accepted) =>
        publishToChannelsWith(targets, accepted, { waitForRoom: true }),
      logger,
    });
    const receiver = createRunReceiver({
      network,
      places: () => network.getRunPlaces(store),
      starts: sentStarts,
      beatMs: beatOf(network.getLeaseMillis()),
      logger,
    });
    const app = { ownership: options.ownership, plane: foundBy, isStopped: () => shutDown };
    const elsewhereOf: PlaneInternals['elsewhere'] = (run) =>
      network.getRunPlaces(store).elsewhere(run, app);

    const trackRun = (meta: RunMeta, run: RunRecord): TrackedRun => {
      const awaitConcluded = Deferred.await(run.concluded);
      const { place } = run;
      return {
        outcome: () => run.outcome,
        elsewhere: () => {
          if (!goesOnElsewhere(run) && !run.earlier) return undefined;
          const { runId, contextId } = run.earlier ?? meta;
          const elsewhere = elsewhereOf({
            ...{ runId, contextId },
            ...metaOfPrincipal(run.owner?.principalId),
            takenId: run.earlier?.isTaker ? run.earlier.startId : undefined,
          });
          return run.isHandedOver || run.isLeftInLine ? handedOver(elsewhere) : elsewhere;
        },
        isHandedOver: () => run.isHandedOver,
        isDuplicate: () => run.earlier !== undefined && run.earlier.startId !== run.start?.id,
        accepted: run.start ? Deferred.await(run.start.accepted) : Effect.void,
        awaitStored: run.start ? Deferred.await(run.start.isStored) : Effect.void,
        steerer: run.steerer,
        askers: run.askers,
        neverBegan: () => run.neverBegan,
        awaitTurn: run.start ? Deferred.await(run.start.isStored) : Effect.void,
        awaitEnd: Deferred.await(run.ended),
        awaitConcluded,
        awaitSettled: Effect.promise(async () => place?.settled()).pipe(
          Effect.timeoutOption(network.getLeaseMillis()),
          Effect.asVoid,
        ),
        cancel: (reason) =>
          Effect.flatMap(startEnding(meta, run, cancelled(reason)), (ending) =>
            ending ? Effect.as(awaitConcluded, true) : Effect.succeed(false),
          ),
        refuse: Effect.asVoid(refuse(meta, run)),
        endAtStart: (why) => {
          run.endsAtStart.push(why);
        },
        listen: (listener, options) => {
          const told = options?.children ? run.treeListeners : run.listeners;
          told.add(listener);
          return () => told.delete(listener);
        },
        writing: () => run.writing,
        behind: () => {
          const { behind } = run;
          return behind && !Deferred.isDoneUnsafe(behind)
            ? Effect.runPromise(Deferred.await(behind))
            : undefined;
        },
        takeAnswer: (event) => takeAnswer(run.asks, event),
        returnAnswer: (eventId) => returnAnswer(run.asks, eventId),
        hold: () => {
          beginWork(run);
          return () => endWork(run);
        },
        awaitAnswer: (steerer) => {
          run.awaiting.add(steerer);
          return () => {
            if (!run.awaiting.delete(steerer)) return;
            // Not at once: who calls it may be told of an event right now, before others are.
            queueMicrotask(() => internals.steering.offer(run));
          };
        },
        supervise: (timeouts) =>
          superviseRun({
            run,
            timeouts,
            awaited: endingsOf(run),
            onQuiet: () => internals.steering.offer(run),
            end: (outcome, options) => endAndWait(meta, run, outcome, options),
          }),
      };
    };

    const awaitRunEnd = (runId: string): Effect.Effect<RunOutcome> =>
      Effect.gen(function* () {
        const run = yield* runs.whenSeen(runId);
        const outcome = yield* Deferred.await(run.ended);
        // It is known then whether it ever began.
        if (run.isHandedOver) yield* Deferred.await(run.concluded);
        if (!run.isLost) return outcome;
        const meta = { runId, contextId: run.contextId as string };
        const elsewhere = elsewhereOf({ ...meta, ...metaOfPrincipal(run.owner?.principalId) });
        const { outcome: ended } = run.isHandedOver ? handedOver(elsewhere) : elsewhere;
        return yield* Effect.promise(ended);
      });

    /** How the run ended, as far as it did that here. */
    const outcomeHere = (run: RunRecord | undefined): RunOutcome | undefined =>
      run && goesOnElsewhere(run) ? undefined : run?.outcome;

    const getRunOutcome = (runId: string): RunOutcome | undefined => outcomeHere(runs.find(runId));

    const reportAgentError = (
      trigger: Envelope,
      agentId: string,
      error: unknown,
      note?: (ask: string | undefined) => Effect.Effect<void>,
    ): Effect.Effect<void> =>
      Effect.suspend(() => {
        const meta = { runId: trigger.meta.runId, contextId: trigger.meta.contextId };
        const run = runs.record(meta.runId);
        if (run.outcome) return Effect.void;
        // Whoever carries the run on has to know of it before anybody here goes on with that.
        const ask = askBehind(run.asks, trigger);
        if (note && (agentErrorPolicy === 'continue' || ask)) {
          return Effect.andThen(note(ask?.id), reportAgentError(trigger, agentId, error));
        }
        // First of all, so that a slow stream does not hold up who asked.
        const asker = failAsk(run.asks, trigger, agentId, error);
        const failure = agentFailureOutcome(agentId, error);
        if (asker || agentErrorPolicy === 'continue') {
          if (asker !== 'told') logFailure(logger, meta, failure, { andRun: 'goes on' });
          const envelope: AgentErrorEnvelope = {
            name: RunLifecycleEvent.agentError,
            meta: {
              ...ownedMeta(meta),
              causationId: trigger.meta.eventId,
              ...(ask && { correlationId: ask.id }),
            },
            payload: { agentId, trigger: trigger.name, error: serializeError(error) },
          };
          return publishToChannelsWith(allChannels, envelope, { waitForRoom: true }).pipe(
            Effect.asVoid,
          );
        }
        return endRun(meta, failure).pipe(Effect.asVoid);
      });

    /**
     * Publishes `envelope`, an event from outside, with `publishAccepted`, unless it is refused: a
     * reserved name (only the runtime publishes `m4trix:` events), or a payload that is not one of
     * its event or that the store cannot keep (see `acceptPublish`). A refused event is not
     * published at all.
     */
    const external = <A, E>(
      envelope: Envelope,
      publishAccepted: (accepted: Envelope) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E | PublishError> =>
      Effect.suspend((): Effect.Effect<A, E | PublishError> => {
        if (isReservedEventName(envelope.name)) {
          return Effect.fail(new ReservedEventNameError(envelope.name));
        }
        const accepted = payloads.accept(envelope);
        return Result.isFailure(accepted)
          ? Effect.fail(accepted.failure)
          : publishAccepted(accepted.success);
      });

    // The plane's own publishing (run ends, agent errors, agents' emits, checkpoints) uses the
    // functions above directly; the plane's members are the way in from outside.
    const plane: EventPlane = {
      publish: (channel, envelope) => external(envelope, (event) => publish(channel, event)),
      publishToChannels: (targetChannels, envelope) =>
        external(envelope, (event) => publishToChannels(targetChannels, event)),
      publishAndAwait: (targetChannels, envelope, match, options) =>
        external(envelope, (event) => publishAndAwait(targetChannels, event, match, options)),
      subscribe,
      history: (scope) => createEventHistory(store, scope),
      shutdown,
      endRun: (meta, outcome) => endRun(meta, outcome),
      awaitRunEnd,
      getRunOutcome,
      reportAgentError: (trigger, agentId, error) => reportAgentError(trigger, agentId, error),
    };

    const internals: PlaneInternals = {
      attach: (agent) => {
        agents.add(agent);
        for (const name of agent.agent.getTransientEvents?.() ?? []) transientEvents.add(name);
      },
      detach: (agent) => {
        agents.delete(agent);
      },
      enqueue: (run, effect) => {
        beginWork(run);
        const isQueued =
          run.outbox !== undefined &&
          Queue.offerUnsafe(run.outbox, Effect.ensuring(effect, finishWork(run)));
        if (!isQueued) endWork(run);
        return isQueued;
      },
      publishFromRun: (targetChannels, envelope, onStored, canBeLast) =>
        publishToChannelsWith(targetChannels, envelope, {
          waitForRoom: false,
          onStored,
          canBeLast,
        }),
      tellRun: (envelope, { toAgents }) => {
        // Agents that came with a tool are on no other channel.
        const tasks = toAgents ? runs.record(envelope.meta.runId).begunAs?.tasks : undefined;
        return publishToChannelsWith([...allChannels, ...(tasks ?? [])], envelope, {
          waitForRoom: false,
          toAgents,
        }).pipe(Effect.asVoid);
      },
      steering: createPlaneSteering({
        agents,
        registry: network.getRunRegistry(),
        places: () => network.getRunPlaces(store),
        accept: payloads.accept,
        stamp: (envelope) => stampEnvelope(envelope, Date.now()),
        publish: (targets, envelope, options) =>
          inPublishSpan(publishTo(targets, envelope, { waitForRoom: false, ...options }), envelope),
        isOpen: (run) => {
          const [agent] = agents;
          if (shutDown || run.outcome || !agent) return false;
          // Without one when no agent listens to the event the run began with.
          Effect.runSync(ensureOutbox(run, agent, logger));
          return true;
        },
        enqueue: (run, effect) => internals.enqueue(run, effect),
        endsOn: endingsOf,
        isSpent: (run) => exceededBudget(run) !== undefined,
      }),
      offerTo: (runId) => {
        const run = runs.find(runId);
        if (run) internals.steering.offer(run);
      },
      isListenedTo: (name, tasks) => {
        const on = [...channelNames, ...tasks];
        return [...agents].some(
          ({ listensTo, subscribedTo }) =>
            listensTo.includes(name) && on.some((channel) => subscribedTo.has(channel)),
        );
      },
      isApp: options.isApp ?? false,
      agentOf: (wanted) => [...agents].find(({ agentId }) => agentId === wanted),
      listenersOf: ({ name, channels: targets = [] }) =>
        [...agents]
          .filter((agent) => {
            const isOnOne = targets.some((it) => agent.subscribedTo.has(it as ChannelName));
            return isOnOne && hears(agent, name);
          })
          .map(({ agentId }) => agentId),
      deliverAgain: (envelope, targets = [], isFor) => {
        for (const agent of agents) if (!isFor(agent.agentId)) agent.delivered.add(envelope);
        return deliverToAgents(targets as readonly ChannelName[], envelope, false);
      },
      isUpToDate: (run) => {
        if (run.start) hasDelivered(run, run.start);
        catchUp(run);
      },
      isEnding: (envelope) => isTerminal(envelope) || isAwaited(envelope),
      budgetSpent: exceededBudget,
      runOf: ({ runId, contextId }) => ({
        meta: { runId, contextId },
        run: runs.record(runId),
      }),
      forgetLost: (runId) => {
        // Also one that had ended here, when the store could not be told: it goes on for the others.
        if (runs.find(runId) && !runs.isRemembered(runId)) return false;
        runs.forget(runId);
        return true;
      },
      hasAgent: (wanted) => [...agents].some(({ agent }) => agent === wanted),
      tasksOf: (wanted, event) =>
        [...agents]
          .filter(({ agent, listensTo }) => {
            return wanted.includes(agent) && (listensTo.length === 0 || listensTo.includes(event));
          })
          .map(({ tasks }) => tasks),
      failOnLimit,
      reportAgentError,
      foundBy,
      get reports() {
        return network.getRunPlaces(store).reports;
      },
      notes: createRunNotes({
        ledger: store.runs,
        attempts: STORE_WRITE_ATTEMPTS,
        firstWait: STORE_RETRY_BASE,
        leaveRun,
        failRun: (meta, error) => endRun(meta, storeErrorOutcome(error)),
        logger,
      }),
      reportUsage: (run, meta, report, { agentId, source, tracer, scope, isCounted }) => {
        const usage = sanitizeUsageReport(report, logger);
        if (isCounted(usage)) return undefined;
        run.ownUsage = addUsage(run.ownUsage, usage);
        /** The run, and those it was begun in. */
        const tree: RunInTree[] = [{ meta, run }];
        for (let above = run.parent; above; above = above.run.parent) tree.push(above);
        for (const { run: spending } of tree) spending.usage = addUsage(spending.usage, usage);
        void tracer.onUsage?.({
          runId: meta.runId,
          contextId: meta.contextId,
          agentId,
          ...(source?.tool && { tool: { ...source.tool } }),
          usage,
          runUsage: snapshotUsage(run.usage as RunUsage),
          scope,
        });
        if (usage.costUsd === undefined && tree.some(({ run }) => hasCostLimit(run))) {
          warnOfUnknownCost(usage, meta, agentId);
        }
        if (!tree.some(({ run }) => exceededBudget(run))) return usage;
        const check = (): void => {
          for (const spending of tree) {
            const exceeded = exceededBudget(spending.run);
            if (!exceeded) continue;
            // Queued like `fail()`, behind the invocation's earlier emits.
            internals.enqueue(spending.run, failOnLimit(spending.meta, exceeded, agentId));
          }
        };
        // What the agent emits before it waits for anything is behind it otherwise, and lost. Often
        // that is the answer, which is paid for.
        if (source?.checkLater) source.checkLater(check);
        else queueMicrotask(check);
        return usage;
      },
      claimRun: ({ meta, principal, limits, timeouts, until, begun, resumed, ...claim }) => {
        const run = runs.record(meta.runId);
        run.begunAs = begun;
        run.parent = begun?.parent;
        run.owner = { principalId: principal?.id, principal };
        run.contextId = meta.contextId;
        run.limits = resolveRunLimits(run.limits, limits);
        run.maxDuration = timeouts.maxDuration;
        const event = stampEnvelope(claim.event, Date.now());
        const start: RunStart = {
          id: event.meta.eventId as string,
          accepted: Deferred.makeUnsafe(),
          isStored: Deferred.makeUnsafe(),
          isDelivered: false,
          trace: claim.trace,
        };
        run.start = start;
        run.isForReports = resumed ? resumed.work.isForReports : isReport(event);
        run.until = until;
        if (resumed) {
          const { work, usage, begunRuns } = resumed;
          run.resumed = resumed;
          run.behind = Deferred.makeUnsafe();
          run.startedAt = work.log[0]?.meta.ts;
          run.durableEvents = work.durableEvents;
          run.usage = usage && snapshotUsage(usage);
          run.ownUsage = work.usage && snapshotUsage(work.usage);
          run.begunRuns = begunRuns;
          Deferred.doneUnsafe(start.accepted, Exit.void);
          Deferred.doneUnsafe(start.isStored, Exit.void);
        }
        if (claim.policy === 'steer') {
          const here = ownedMeta(meta);
          /** Why it can neither steer nor begin a run any more. */
          let refusal: OverError | undefined;
          const storeIn: Steerer['storeIn'] = async (taker, stored) => {
            try {
              await begun?.assertWanted?.();
              await taker.takeFrom(run.place as RunPlace, stored);
            } catch (error) {
              if (isOver(error)) refusal = error;
              throw error;
            }
          };
          run.steerer = createSteerer({
            event,
            channels: claim.channels,
            isBeginning: () => run.writing !== undefined,
            onTaken: (taker) => {
              if (run.place) recordWait(run.place);
              drop(run, start);
              network.getRunRegistry().steered(meta.runId, taker);
              // Those behind it may go on elsewhere.
              offerIn(network.getRunRegistry(), here);
            },
            // Its names are somebody's to use again.
            storeIn: () =>
              claim.isIdGiven || claim.idempotencyKey !== undefined || run.place?.isShared()
                ? storeIn
                : undefined,
            onRefused: (refusing) => {
              if (refusal) {
                Effect.runFork(failToOpen(meta, run, start, event.name, refusal));
                return;
              }
              run.place?.passOn();
              // Another one may have begun meanwhile.
              if (refusing.run.outcome()) offerIn(network.getRunRegistry(), here);
            },
          });
        }
        const { idempotencyKey, copy } = claim;
        const data =
          (resumed?.record.data as RunData | undefined) ??
          runDataOf({
            event,
            principalId: principal?.id,
            until,
            limits: run.limits,
            timeouts,
            begun,
            agents: [...agents].map(({ agentId }) => agentId),
            needsReader: claim.byRequest,
          });
        run.place = network.getRunPlaces(store).claim({
          meta,
          principalId: principal?.id,
          event,
          data,
          held: resumed?.record,
          owesReport:
            begun?.origin !== undefined &&
            internals.isListenedTo(RunLifecycleEvent.childEnded, begun.origin.tasks),
          ownership: options.ownership,
          plane: foundBy,
          policy: claim.policy,
          isAlone: claim.isAlone,
          isIdGiven: claim.isIdGiven,
          idempotencyKey,
          copy,
          toSend: () =>
            startRequestOf(
              {
                event,
                channels: claim.channels,
                data,
                isAwaited: run.steerer?.answeredBy !== undefined,
                ...(idempotencyKey !== undefined && { idempotencyKey }),
                ...(begun?.reportTo && { report: begun.reportTo }),
              },
              payloads,
            ),
          parent: run.parent,
          together: claim.together?.flatMap((other) => runs.find(other)?.place ?? []),
          isOver: () => run.outcome !== undefined,
          isLeft: () => handsOverRuns && isLeftByStop(run),
          ended: () => Effect.runPromise(Deferred.await(run.ended)),
          onWaiting: (position) => tellWaiting(meta, run, start, position),
          steerer: run.steerer,
          onLost: () => Effect.runFork(leaveRun(meta, run)),
          onMessage: (message, done) => {
            const running = network.getRunRegistry().find(meta.runId, principal?.id);
            if (!running) return;
            const isDone = resumed?.work.log.some(({ meta }) => meta.eventId === message.id);
            // By a process before this one, which was gone before it could say so.
            if (isDone) done();
            else receiver.receive(message, running, done);
          },
          onLeft: (messages) => sentStarts.beginLeft(messages),
        });
        const tracked = trackRun(meta, run);
        register(meta.runId, run, { tracked, idempotencyKey });
        return tracked;
      },
      publishOutside: publish,
      beginRunsWith: (beginner) => {
        starter = beginner;
      },
      transport,
      logger,
      metric,
      isTransient: (name) => transientEvents.has(name),
      isKept: (envelope) => !unkept.has(envelope),
      releaseRuns,
      historyAfter: (scope, beforeRead) => createEventHistory(store, scope, beforeRead),
      closeToNewRuns: ({ handsOver = false } = {}) => {
        closedToNewRuns = true;
        handsOverRuns = handsOver;
      },
      isClosedToNewRuns: () => closedToNewRuns,
      mayStillBegin,
      handOver,
      runStreams: createRunStreams(),
      foldCache,
      payloads,
      expectEvents: (awaited) => {
        for (const def of [awaited].flat() as ReadonlyArray<
          AgentNetworkEventDef<string, S.Constraint>
        >) {
          if (payloads.learn(def) && def.transient) transientEvents.add(def.name);
        }
      },
      reportSkip: createSkipReporter(logger, metric),
      hasLedger: store.runs !== undefined,
      isStored: async ({ runId, ...conversation }) => {
        const key = storeKeyOf(conversation);
        if (store.runs) return (await store.runs.get(key, runId)) !== undefined;
        return (await store.readRun(key, runId)).length > 0;
      },
      isIntroduced: (...origin) => isIntroduced(store, ...origin),
      elsewhere: elsewhereOf,
      reach: (run, how) => network.getRunPlaces(store).reach(run, app, how),
      findStarted: (...start) => network.getRunPlaces(store).findStarted(...start),
      forgetUnbegun: (runId) => {
        const run = runs.find(runId);
        if (!run?.neverBegan) return false;
        unregister(run);
        runs.forget(runId);
        return true;
      },
      waitingIn: (key) => network.getRunPlaces(store).waitingIn(key),
      goingOnIn: (contextId, principalId) =>
        [...network.getRunRegistry().all()].flatMap(({ meta, run, place, isChild, ...of }) => {
          const isInIt = meta.contextId === contextId && of.principalId === principalId;
          if (!isInIt || isChild || place?.isPending()) return [];
          return [{ runId: meta.runId, isEnding: run.outcome() !== undefined }];
        }),
      whereTo: (runId) => network.getRunRegistry().whereTo(runId),
      recordOf: network.getRunPlaces(store).recordOf,
      takerOf: (run, startId) => network.getRunPlaces(store).takerOf(run, startId),
      keepFromBeginning: (run) => network.getRunPlaces(store).keepFromBeginning(run, app),
      runInfo: (runId) => {
        const run = runs.find(runId);
        return (
          run && {
            principalId: run.owner?.principalId,
            contextId: run.contextId,
            startId: run.start?.id,
            queuedAs: run.queuedAs,
            outcome: outcomeHere(run),
            neverBegan: run.neverBegan,
            earlier: run.earlier,
          }
        );
      },
      stats: () => {
        const all = runs.all();
        return {
          activeRuns: runs.activeCount(),
          rememberedRuns: runs.rememberedCount(),
          mailboxes: all.reduce((n, run) => n + run.mailboxes.size, 0),
          outboxes: all.filter((run) => run.outbox !== undefined).length,
          pendingEvents: [...runs.active()].reduce((n, run) => n + run.pending, 0),
          childRuns: all.reduce((n, run) => n + run.children.size, 0),
          foldStates: foldCache.size(),
        };
      },
    };
    setPlaneInternals(plane, internals);
    return plane;
  });

/** `principalId` for an event's meta: none for an anonymous run. */
const metaOfPrincipal = (principalId: string | undefined): { readonly principalId?: string } =>
  principalId === undefined ? {} : { principalId };

/** Why nothing becomes of an event that has steered no run, and has begun none. */
type OverError = DuplicateRunError | RunIdInUseError | ConversationDeletedError;
const isOver = (error: unknown): error is OverError =>
  isNameTaken(error) || error instanceof ConversationDeletedError;

/** Why there is no such run: another one has its `idempotencyKey` or its id. */
const isNameTaken = (error: unknown): error is DuplicateRunError | RunIdInUseError =>
  error instanceof DuplicateRunError || error instanceof RunIdInUseError;

/** The run at the top of the tree that a run is in. */
const rootOf = (run: RunInTree): RunInTree => {
  let root = run;
  while (root.run.parent) root = root.run.parent;
  return root;
};

const cancelled = (reason: RunCancelledPayload['reason']): RunOutcome => ({
  status: 'cancelled',
  payload: { reason },
});

/** Networks that were warned of a cost limit without prices. */
const warnedOfUnknownCost = new WeakSet<AgentNetwork>();

const hasCostLimit = ({ limits }: RunRecord): boolean => Number.isFinite(limits.maxCostUsd);

/** The usage budget a run that goes on has spent more than. */
function exceededBudget({ usage, limits, outcome }: RunRecord): 'tokens' | 'cost' | undefined {
  if (outcome || !usage) return undefined;
  if (usage.totalTokens > limits.maxTokens) return 'tokens';
  return usage.costUsd > limits.maxCostUsd ? 'cost' : undefined;
}

/** What tracers get of a fold checkpoint: which fold and read it is, not its (large) state. */
function tracedCheckpoint(envelope: Envelope): Omit<FoldCheckpointPayload, 'state'> {
  const { fold, version, through } = envelope.payload as FoldCheckpointPayload;
  return { fold, version, through };
}

/* ─── Run Network ─── */

export type RunOptions = {
  networkTracer?: NetworkTracer;
  /** Injected dependency layer values for agent invocations */
  layers?: Record<string, unknown>;
  /** Timeouts of the runs started on the plane without their own. */
  timeouts?: RunTimeouts;
  /** See `createRunStarter`. */
  principalOf?: PrincipalOf | undefined;
};

/** @internal A plane whose agents are started, and what starts runs on it. */
export type StartedPlane = { readonly plane: EventPlane; readonly starter: RunStarter };

/**
 * Starts every registered agent on `plane` for as long as the current scope lives. Returns once
 * all agents are attached, so an event published afterwards reaches every agent, with what starts
 * runs on the plane. From then on an event published from outside for a run nobody began begins it.
 *
 * Each agent gets one mailbox per run, merged across the channels it subscribes to, and handles
 * a run's events in order, one at a time or as many at once as it may (`parallel`); different runs
 * proceed in parallel, up to the agent's `concurrency` cap, which every plane of the network
 * shares. Everything an agent invocation emits is published in order by its run's outbox fiber,
 * inside this scope.
 */
export const startAgents = (
  network: AgentNetwork,
  plane: EventPlane,
  options?: RunOptions,
): Effect.Effect<RunStarter, never, Scope.Scope> =>
  Effect.gen(function* () {
    const internals = internalsOf(plane);
    const tracer = guardNetworkTracer(
      options?.networkTracer ?? noopNetworkTracer,
      tracerFailureLogger(network.getLogger()),
    );
    const scope = yield* Effect.scope;
    const context = yield* Effect.context();
    const starter = yield* createRunStarter({
      network,
      plane,
      timeouts: options?.timeouts ?? {},
      tracer,
      principalOf: options?.principalOf,
    });

    for (const reg of network.getAgentRegistrations().values()) {
      const agentId = reg.agent.getId();
      const tasks = taskChannelOf(agentId);
      const attached: AttachedAgent = {
        agent: reg.agent,
        agentId,
        listensTo: listenedNames(reg.agent),
        subscribedTo: new Set([...reg.subscribedTo, tasks].map((channel) => channel.name)),
        tasks,
        publishesTo: reg.isBrought ? undefined : reg.publishesTo,
        permits: permitsOf(reg),
        parallel: reg.agent.getParallel?.() ?? 1,
        afterCrash: reg.agent.getAfterCrash?.() ?? 'rerun',
        tracer,
        starter,
        layers: options?.layers,
        scope,
        context,
        delivered: new WeakSet(),
        emitDefs: new Map((reg.agent.getEmits?.() ?? []).map((def) => [def.name, def])),
      };
      internals.attach(attached);
      yield* Effect.addFinalizer(() => Effect.sync(() => internals.detach(attached)));
    }
    internals.beginRunsWith(starter);
    yield* Effect.addFinalizer(() => Effect.sync(() => internals.beginRunsWith(undefined)));
    // Stopping the agents drops the runs' outboxes: emits still queued will not be stored.
    yield* Effect.addFinalizer(() => Effect.sync(internals.releaseRuns));
    const stopTelling = internals.reports.tellWith(starter.tellEnd);
    yield* Effect.addFinalizer(() => Effect.sync(stopTelling));
    return starter;
  });
