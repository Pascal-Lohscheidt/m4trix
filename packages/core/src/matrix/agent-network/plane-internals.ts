import type { Effect } from 'effect';
import type { FoldSkip } from '../context/context-fold.js';
import type { FoldCache } from '../context/fold-cache.js';
import type { FoldCacheEntry } from '../context/fold-reader.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetricHandler } from '../metrics.js';
import type { Principal } from '../principal.js';
import type { NetworkTracer, RunTraceScope } from '../tracing/network-tracer.js';
import type { ReportDetails, RunUsage, UsageReport } from '../usage.js';
import type { FoundBy } from './abandoned-runs.js';
import type { AnyAgent } from './agent-network.js';
import type { Askers } from './askers.js';
import type { AttachedAgent } from './attached-agent.js';
import type { ChannelName, ConfiguredChannel } from './channel.js';
import type { BegunRun } from './child-runs.js';
import type { DetachedOrigin } from './detached-runs.js';
import type { EarlierChild } from './earlier-invocation.js';
import type { EarlierWork } from './earlier-work.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { AcceptedPublish, EventPayloads } from './event-payloads.js';
import type { EventPlane } from './event-plane.js';
import type { EventTransport } from './event-transport.js';
import type { EventHistory, HistoryScope } from './history.js';
import type { OwedReports } from './owed-reports.js';
import type { AwaitedEvents } from './replies.js';
import { type ConversationBusyError, type EarlierRun, NetworkStoppedError } from './run-errors.js';
import type {
  RunCancelledPayload,
  RunLifecycleEnvelope,
  RunLimitName,
  RunLimitOptions,
  RunOutcome,
  RunQueuedEnvelope,
} from './run-lifecycle.js';
import type { RunNotes } from './run-notes.js';
import type { RunTimeouts } from './run-options.js';
import type { PlaceRequest, RunNamed, RunPlaces } from './run-places.js';
import type { RunInTree, RunRecord, RunRefusal } from './run-records.js';
import type { Conversation, RunRegistry } from './run-registry.js';
import type { RunStreams } from './run-streams.js';
import type { RunElsewhere } from './runs-elsewhere.js';
import type { PlaneSteering, Steerer } from './steering.js';
import type { KeptClaims } from './stored-principal.js';
import type { AgentNetworkStoreKey, StoredEvent } from './stores/agent-network-store.js';
import type { RunRecord as LedgerRecord } from './stores/run-ledger.js';
import type { BusyPolicy, WhenBusy } from './when-busy.js';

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
   * agent. `onStored` is called once a durable event is in the store, before it is delivered. With
   * `canBeLast` it is also taken as one of the last words of a run that was cancelled.
   */
  readonly publishFromRun: (
    channels: readonly ConfiguredChannel[],
    envelope: Envelope,
    onStored: () => void,
    canBeLast?: boolean,
  ) => Effect.Effect<boolean>;
  /**
   * Publishes what the runtime has to say about a run that goes on, to every channel; with
   * `toAgents` also to the agents that listen to it by name.
   */
  readonly tellRun: (
    envelope: RunLifecycleEnvelope,
    options: { readonly toAgents: boolean },
  ) => Effect.Effect<void>;
  /** See `PlaneSteering`. */
  readonly steering: PlaneSteering;
  /** Has the run take what waits for it, if that goes on here (see `PlaneSteering.offer`). */
  readonly offerTo: (runId: string) => void;
  /**
   * True when an agent of the plane listens to the event `name` by its name, on one of the network's
   * channels or of `tasks`.
   */
  readonly isListenedTo: (name: string, tasks: readonly ChannelName[]) => boolean;
  /** Its agents and runs outlive every request (see `createEventPlane`). */
  readonly isApp: boolean;
  /** True when the plane has this very agent. */
  readonly hasAgent: (agent: AnyAgent) => boolean;
  /** The channels on which those of `agents` that listen to `event` get what a tool gives them to do. */
  readonly tasksOf: (
    agents: ReadonlyArray<AnyAgent>,
    event: string,
  ) => ReadonlyArray<ConfiguredChannel>;
  /** The agent of this name, if the plane has it. */
  readonly agentOf: (agentId: string) => AttachedAgent | undefined;
  /** The ids of the agents that get such an event. */
  readonly listenersOf: (event: Pick<StoredEvent, 'name' | 'channels'>) => readonly string[];
  /**
   * Gives an event that the store has already to the agents that `isFor` says: nobody else is told
   * of it again.
   */
  readonly deliverAgain: (
    envelope: Envelope,
    channels: StoredEvent['channels'],
    isFor: (agentId: string) => boolean,
  ) => Effect.Effect<void>;
  /** The agents of the run have all that came before: what steers or answers has its turn now. */
  readonly isUpToDate: (run: RunRecord) => void;
  /** Whether the event completes its run. */
  readonly isEnding: (envelope: Envelope) => boolean;
  /** The budget that the run has spent more than. */
  readonly budgetSpent: (run: RunRecord) => RunLimitName | undefined;
  /** The run that the plane knows by this id, and what it holds of it. */
  readonly runOf: (meta: RunMeta) => RunInTree;
  /**
   * Forgets a run that this process has taken over and had before, so that it can be carried on here.
   * `false`: it still goes on here, or something of it.
   */
  readonly forgetLost: (runId: string) => boolean;
  /** Fails the run of `meta` for going over `limit`, by the hand of `agentId`. */
  readonly failOnLimit: (
    meta: RunMeta,
    limit: RunLimitName,
    agentId?: string,
  ) => Effect.Effect<void>;
  /**
   * Records a `reportUsage()` call of an invocation of `agentId` in `run`: adds it to the usage of
   * the run and of those it was begun in, passes it to `tracer.onUsage`, and fails each of these
   * runs that goes over a usage budget, after what the agent emits in the same breath (or when
   * `source.checkLater` says so). Returns what was added: nothing when an earlier process of the run
   * has counted it.
   */
  readonly reportUsage: (
    run: RunRecord,
    meta: RunMeta,
    report: UsageReport,
    reporter: {
      agentId: string;
      source: ReportDetails | undefined;
      tracer: NetworkTracer;
      scope: RunTraceScope;
      isCounted: (usage: UsageReport) => boolean;
    },
  ) => UsageReport | undefined;
  /**
   * `EventPlane.reportAgentError`. When the run goes on, `note` has the ledger know of the failure
   * first, and of the `ask` that is told of it.
   */
  readonly reportAgentError: (
    trigger: Envelope,
    agentId: string,
    error: unknown,
    note?: (ask: string | undefined) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  /** What it does with runs of a process that is gone. */
  readonly foundBy: FoundBy;
  /** The ends of detached runs that are still to be told. */
  readonly reports: OwedReports;
  /** What the ledger keeps for the process that carries on a run of this one. */
  readonly notes: RunNotes;
  /** See `claimRun`. */
  readonly claimRun: (claim: RunClaim) => TrackedRun;
  /** See `publishOutside`. */
  readonly publishOutside: (
    channel: ChannelName,
    accepted: Envelope,
    settings: RunSettings,
  ) => Effect.Effect<boolean, ConversationBusyError>;
  /**
   * From now on an event from outside that names a run nobody has claimed begins it with `starter`;
   * without one it is only published.
   */
  readonly beginRunsWith: (starter: RunBeginner | undefined) => void;
  /** Carries the plane's channel events and replies (see `EventTransport`). */
  readonly transport: EventTransport;
  readonly stats: () => EventPlaneStats;
  /** The network's logger. */
  readonly logger: Required<NetworkLogger>;
  /** The network's guarded `onMetric` handler, if any. */
  readonly metric: NetworkMetricHandler | undefined;
  /** True for events of agents' transient event definitions (never stored). */
  readonly isTransient: (name: string) => boolean;
  /** False for a durable event that was published although the store did not take it. */
  readonly isKept: (envelope: Envelope) => boolean;
  /** See `inspectRun`. */
  readonly runInfo: (runId: string) => RunInfo | undefined;
  /**
   * Whether the store has a ledger of its own (`runs`). Without one nobody knows the runs that began
   * before this process did.
   */
  readonly hasLedger: boolean;
  /** Whether the store still has the run, which it had. */
  readonly isStored: (run: RunMeta & Conversation) => Promise<boolean>;
  /** See `isIntroduced`. */
  readonly isIntroduced: (
    origin: DetachedOrigin,
    principalId: string | undefined,
  ) => Promise<boolean>;
  /** A run that is not in this process, as the store has it. */
  readonly elsewhere: (
    run: RunMeta & Conversation & { readonly takenId?: string | undefined },
  ) => RunElsewhere;
  /** See `RunPlaces`. */
  readonly reach: (
    run: RunNamed,
    options?: Parameters<RunPlaces['reach']>[2],
  ) => ReturnType<RunPlaces['reach']>;
  /** See `RunPlaces`. */
  readonly findStarted: (
    idempotencyKey: string,
    principalId: string | undefined,
  ) => Promise<EarlierRun | undefined>;
  /**
   * Frees the id of a run that was over before it began, or before the store had it, and has nothing
   * left to say. `false`: the plane knows no such run.
   */
  readonly forgetUnbegun: (runId: string) => boolean;
  /** See `waitingIn`. */
  readonly waitingIn: (key: AgentNetworkStoreKey) => readonly Envelope[];
  /** See `goingOnIn`. */
  readonly goingOnIn: (
    contextId: string,
    principalId: string | undefined,
  ) => Array<{ readonly runId: string; readonly isEnding: boolean }>;
  /** See `RunRegistry`. */
  readonly whereTo: RunRegistry['whereTo'];
  /** See `RunPlaces`. */
  readonly recordOf: RunPlaces['recordOf'];
  /** See `RunPlaces`. */
  readonly takerOf: RunPlaces['takerOf'];
  /** See `RunPlaces`. */
  readonly keepFromBeginning: (
    run: RunMeta & Conversation,
  ) => ReturnType<RunPlaces['keepFromBeginning']>;
  /**
   * Called when the plane's agents stop: its runs go on nowhere any more. Their unstored emits
   * settle as not stored (their outboxes are gone), and they leave the network's registry.
   */
  readonly releaseRuns: () => void;
  /** See `closeToNewRuns`. */
  readonly closeToNewRuns: (options?: ClosingOptions) => void;
  readonly isClosedToNewRuns: () => boolean;
  /** Whether a run that is `begun` so may begin although the plane is closed to new ones. */
  readonly mayStillBegin: (begun: BegunRun | undefined) => boolean;
  /** Leaves a run, and those begun in it, to another process (see `handover.ts`). */
  readonly handOver: (run: RunMeta) => Effect.Effect<void>;
  /** The streams that send the plane's events right now (see `runStreams`). */
  readonly runStreams: RunStreams;
  /** `EventPlane.history`, each read of which waits for `beforeRead` first. */
  readonly historyAfter: (scope: HistoryScope, beforeRead: () => Promise<unknown>) => EventHistory;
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

/** How a plane takes no new runs any more. */
export type ClosingOptions = {
  /**
   * Its runs are handed over in the end. So the agents at work may still begin detached runs until
   * then: those go on as well.
   */
  readonly handsOver?: boolean;
};

/** Is told about an event of a run, and the channels it was published to. */
export type RunListener = (envelope: Envelope, channels: readonly ChannelName[]) => void;

/** What makes an id a run's (see `claimRun`). */
export type RunClaim = {
  readonly meta: RunMeta;
  /** The event it begins with, which has an `eventId`. */
  readonly event: Envelope;
  /** The channels on which that is published. */
  readonly channels: readonly ChannelName[];
  /** Whose run it is; anonymous without one. */
  readonly principal: Principal | undefined;
  /** What the store is to keep of it besides its id. */
  readonly kept?: KeptClaims | undefined;
  /** Its limits, over those of the plane. */
  readonly limits: RunLimitOptions;
  readonly timeouts: RunTimeouts;
  /** The names of the events that complete it, as `endsOn` does; the one it begins with does not. */
  readonly until?: ReadonlySet<string>;
  /** For a run that agents began. */
  readonly begun?: BegunRun | undefined;
  /** What to do when its conversation is busy. */
  readonly policy: BusyPolicy;
  /** Its conversation was made for it, so nobody else is there. */
  readonly isAlone: boolean;
  /** Its id was chosen by who starts it, so another run may have it. */
  readonly isIdGiven: boolean;
  /** A request begins it, and it ends when nobody reads it any more. */
  readonly byRequest: boolean;
  /** The runs of the plane that have their turn in the conversation together with it. */
  readonly together?: readonly string[] | undefined;
  /** See `RunningRun`. */
  readonly idempotencyKey?: string | undefined;
  /** Tells its tracer that it begins, the first time only: not before it has its place. */
  readonly trace: Effect.Effect<void>;
  /** For a run that began in another process. */
  readonly resumed?: ResumedRun | undefined;
  /** Its event came from another process, which has it as well (see `PlaceRequest`). */
  readonly copy?: PlaceRequest['copy'];
};

/** A run that this process has taken over, and what it has to know of it to carry it on. */
export type ResumedRun = {
  readonly record: LedgerRecord;
  readonly work: EarlierWork;
  /** The runs that agents have begun in it. */
  readonly children: readonly EarlierChild[];
  /** What it has spent so far, with the runs begun in it. */
  readonly usage: RunUsage | undefined;
  /** How many runs were begun in it, in those too, and so on. */
  readonly begunRuns: number;
};

/** What a run has of its own, over what the app gives its runs. */
export type RunSettings = {
  /** The full principal; without it the run has the one its first event names. */
  readonly principal?: Principal;
  /** What is kept of the principal, for a run that comes of another one, or of another process. */
  readonly kept?: KeptClaims | undefined;
  /**
   * The event is from another process: all that is known of the principal is its id and `kept`. The
   * app is asked for the rest when the run begins (`recovery.principal`), before any agent gets it.
   */
  readonly isFromElsewhere?: boolean;
  readonly limits?: RunLimitOptions;
  readonly timeouts?: RunTimeouts;
  /** Told when the run begins and ends. */
  readonly tracer?: NetworkTracer;
  readonly whenBusy?: WhenBusy;
  /** Its conversation was made for it, so it is never busy. */
  readonly isAlone?: boolean;
  /** Its id was made for it, so no other run has it. */
  readonly isIdMade?: boolean;
  /** As the ledger keeps it (see `ledgerKeyOf`). When there is such a run, the event has been taken. */
  readonly idempotencyKey?: string;
  /** For one that begins with the end of a run that an agent began. */
  readonly begun?: BegunRun;
  /** See `RunClaim`. */
  readonly until?: ReadonlySet<string>;
  readonly copy?: PlaceRequest['copy'];
};

/**
 * Begins a run with `event`, which `publish` publishes to `channels`, and succeeds with
 * whether it was taken, once it is delivered or the run is over. Fails when it must not wait for its
 * conversation.
 */
export type BeginRun = (
  event: Envelope,
  channels: readonly ChannelName[],
  publish: Effect.Effect<boolean>,
  settings: RunSettings,
) => Effect.Effect<boolean, ConversationBusyError>;

/** What begins the runs of a plane. */
export type RunBeginner = Pick<FoundBy, 'stayFor' | 'tellEnd'> & { readonly begin: BeginRun };

/** What a plane knows about a run (see `inspectRun`). */
export type RunInfo = {
  /** The run's principal; `undefined` for an anonymous (or not yet owned) run. */
  readonly principalId: string | undefined;
  /** The run's conversation; `undefined` before its first event. */
  readonly contextId: string | undefined;
  /** The `eventId` of the event it began with, or is to begin with. */
  readonly startId: string | undefined;
  /** What was said last of where the run stands in line, while it waits for its place. */
  readonly queuedAs: RunQueuedEnvelope | undefined;
  readonly outcome: RunOutcome | undefined;
  /** It was cancelled before its first event was stored. Known once it is over in every respect. */
  readonly neverBegan: boolean;
  /** The run it turned out to be (see `TrackedRun.isDuplicate`). */
  readonly earlier: EarlierRun | undefined;
};

/** Whether a run that has just got its place is to end at once, and why. */
export type ReasonAtStart = () =>
  | RunCancelledPayload['reason']
  | undefined
  | Promise<RunCancelledPayload['reason'] | undefined>;

/**
 * A run as its streams hold on to it. The plane remembers an ended run for a while only
 * (`ENDED_RUNS_REMEMBERED`); this one answers for as long as it is held.
 */
export type TrackedRun = {
  /** `undefined` while the run is going on. Of one that this process has lost it says nothing. */
  readonly outcome: () => RunOutcome | undefined;
  /**
   * The run as the store has it, once this process has lost it, or another one has begun it or has a
   * run with its event: it is over here, with nothing said of its end, and goes on there.
   */
  readonly elsewhere: () => RunElsewhere | undefined;
  /** True once this process has left it to another one, as its app stops (see `handover.ts`). */
  readonly isHandedOver: () => boolean;
  /** True once it turned out, while it waited, that an earlier start with its key has begun a run. */
  readonly isDuplicate: () => boolean;
  /**
   * Succeeds once the event the run begins with is stored, or it waits for its place in the
   * conversation, or it is over. Fails when it is refused: it is no run then.
   */
  readonly accepted: Effect.Effect<void, RunRefusal>;
  /** For an event that steers, and begins this run when no other one takes it. */
  readonly steerer: Steerer | undefined;
  /** Those who may ask how it ends. */
  readonly askers: Askers;
  /** True for a run that was cancelled before it began: it is not traced. */
  readonly neverBegan: () => boolean;
  /** Succeeds once the run need not wait for its place any more: it has it, or is over. */
  readonly awaitTurn: Effect.Effect<void>;
  /** Succeeds with the run's outcome once it has ended. */
  readonly awaitEnd: Effect.Effect<RunOutcome>;
  /**
   * Waits until the ended run is over for everyone but its streams: its invocations settled and
   * its run-end event is stored, or the store took too long (`RUN_END_WRITE_TIMEOUT`). That event
   * may still be on its way to who reads a channel.
   */
  readonly awaitConcluded: Effect.Effect<void>;
  /**
   * Waits until other processes know, too, that the run is over: when the store has not taken its end
   * yet, that is tried again. Not for longer than the `lease`: then others end it.
   */
  readonly awaitSettled: Effect.Effect<void>;
  /** Waits until the store has the event that the run begins with, or never will. */
  readonly awaitStored: Effect.Effect<void>;
  /**
   * Cancels the run. Succeeds with `true` once it is over (`awaitConcluded`), with `false` at once
   * when it had already ended.
   */
  readonly cancel: (reason: RunCancelledPayload['reason']) => Effect.Effect<boolean>;
  /**
   * For a run that waits while the app stops: cancels it, as it does not begin any more. One whose
   * turn has just come, and that has asked the store for its place, goes on if the store gives it
   * that: nobody else would know that its event is stored, and that nothing comes of it.
   */
  readonly refuse: Effect.Effect<void>;
  /**
   * For a run that has no place yet: cancels it as soon as it has one, if `why` gives a reason then
   * (its agents wait for that). The event it starts with is stored by that time, but no agent gets
   * it. So what somebody has sent stays in the conversation, which `cancel` takes back.
   */
  readonly endAtStart: (why: ReasonAtStart) => void;
  /** Gives the run its principal, of which only the id was known. No agent may have its event yet. */
  readonly setPrincipal: (principal: Principal) => void;
  /**
   * Tells `listener` about every event of the run from now on, on any channel, up to its run-end
   * event, with `children` also those of the runs begun in it, and in those: in the order they are
   * published, a durable one as soon as it is stored. The listener is called in between, so it must
   * be quick and must not throw. Fold checkpoints are the runtime's own and left out. Call what it
   * returns to stop that before the run ends.
   */
  readonly listen: (listener: RunListener, options?: { readonly children: boolean }) => () => void;
  /**
   * The `eventId` of the event that is being written, if one is: the store may have it already, and
   * the listeners are told next.
   */
  readonly writing: () => string | undefined;
  /**
   * Whether an `ask` of the run still waits for `event`, which has that as its answer from then on:
   * publish it, and no other one for it.
   */
  readonly takeAnswer: (event: Envelope) => boolean;
  /**
   * For a run that this process carries on, while its agents do not have all that came before: resolves
   * when they do, or when the run is over. Nothing is to be published in it sooner, and its asks are
   * not known yet.
   */
  readonly behind: () => Promise<void> | undefined;
  /** Takes that back, for an event that is not published after all. */
  readonly returnAnswer: (eventId: string) => void;
  /** Something is left to do in the run until what it returns is called, once. */
  readonly hold: () => () => void;
  /**
   * Somebody waits for the answer to `steerer` in the run (`Steerer.answeredBy`), until what it
   * returns is called. Nothing else that steers is let in before that, so its answer is not taken for
   * that one, unless nothing goes on in the run any more.
   */
  readonly awaitAnswer: (steerer: Steerer) => () => void;
  /** Ends the run when nothing is left to do in it, or it takes too long (see `superviseRun`). */
  readonly supervise: (timeouts: RunTimeouts) => Effect.Effect<void>;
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

/** Sizes of a plane's per-run state. */
export type EventPlaneStats = {
  /** Runs seen and not yet ended. */
  activeRuns: number;
  /** Ended runs remembered for late events (bounded). */
  rememberedRuns: number;
  /** Per-(agent, run) mailboxes holding events. */
  mailboxes: number;
  /** Per-run outboxes with a drain fiber. */
  outboxes: number;
  /** Events on their way in the active runs, and whatever else is left to do (`RunRecord.pending`). */
  pendingEvents: number;
  /** Runs begun in another one that is still to be told of their end. */
  childRuns: number;
  /** Folded states in the plane's fold cache (expired ones not dropped yet included). */
  foldStates: number;
};

/** For tests and diagnostics: how much per-run state `plane` holds right now. */
export const inspectEventPlane = (plane: EventPlane): EventPlaneStats => internalsOf(plane).stats();

/** True when `name` is a transient event on `plane` (streamed, never stored). */
export const isTransientEvent = (plane: EventPlane, name: string): boolean =>
  internalsOf(plane).isTransient(name);

/**
 * `envelope` (as `plane` delivered it) in its wire form, as events leave the network:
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
 * What `plane.publish` does with an event from outside before it publishes it: checks its
 * payload, a value, against the schema the network knows for its name (fields the schema does not
 * know are dropped) and makes its stored form (see `storedFormOf`). An event the network does not
 * know is taken as it is. Succeeds with the event to publish, which `plane.publish` then takes as
 * it is; fails with the error the publish would fail with, so callers can refuse an event before
 * they claim its run.
 */
export const acceptPublish = (plane: EventPlane, envelope: Envelope): AcceptedPublish =>
  internalsOf(plane).payloads.accept(envelope);

/**
 * `acceptPublish` for an event that came over a wire (a custom proxy's
 * `publishInbound`): its payload is the JSON form, decoded with its event's schema, so agents get
 * what an emit would have given them.
 */
export const acceptWire = (plane: EventPlane, envelope: Envelope): AcceptedPublish =>
  internalsOf(plane).payloads.acceptWire(envelope);

/**
 * The run `runId` as `plane` knows it (active, or among the recently ended);
 * `undefined` for a run it has not seen.
 */
export const inspectRun = (plane: EventPlane, runId: string): RunInfo | undefined =>
  internalsOf(plane).runInfo(runId);

/**
 * Whether the runtime finds out by itself, when a run is begun on `plane`, that the id is
 * that of the run `runId`. If not, only the events in the store tell.
 */
export const isRunKnown = (plane: EventPlane, runId: string): boolean =>
  internalsOf(plane).hasLedger || inspectRun(plane, runId) !== undefined;

/**
 * The events with which the runs would begin that wait in a conversation of the network, in
 * the order they are to have their turn. Of this process, on any plane.
 */
export const waitingIn = (plane: EventPlane, key: AgentNetworkStoreKey): readonly Envelope[] =>
  internalsOf(plane).waitingIn(key);

/**
 * The runs that go on in a conversation of the network. Neither those that wait, nor those
 * begun in others. Of this process, on any plane. `isEnding`: nothing comes any more but its end,
 * which the store may have already.
 */
export const goingOnIn = (
  plane: EventPlane,
  ...conversation: Parameters<PlaneInternals['goingOnIn']>
): ReturnType<PlaneInternals['goingOnIn']> => internalsOf(plane).goingOnIn(...conversation);

/** What tells whether a run goes on, in whichever process (see `RunPlaces.recordOf`). */
export const recordsIn = (plane: EventPlane): PlaneInternals['recordOf'] =>
  internalsOf(plane).recordOf;

/**
 * The run that has the event with which `run` was to begin, in whichever process that is, if
 * who started it gave it an id.
 */
export const findTakerOf = async (
  plane: EventPlane,
  run: RunMeta & Conversation,
): Promise<RunMeta | undefined> => {
  const { whereTo, takerOf } = internalsOf(plane);
  return whereTo(run.runId) ?? (await takerOf(run));
};

/** See `RunPlaces.keepFromBeginning`. `false` when no other process has the store. */
export const keepFromBeginning = async (
  plane: EventPlane,
  run: RunMeta & Conversation,
): Promise<boolean> => (await internalsOf(plane).keepFromBeginning(run)) ?? false;

/**
 * Makes `claim.meta` a run going on on `plane` (see `RunRegistry`), before its first event
 * is published. Only the `RunStarter` does: it knows that the id is free, and sees the run through
 * to its end.
 */
export const claimRun = (plane: EventPlane, claim: RunClaim): TrackedRun =>
  internalsOf(plane).claimRun(claim);

/**
 * `plane.publish` of an event that is accepted (see `acceptPublish`). When it begins a run,
 * that has `settings`.
 */
export const publishOutside = (
  plane: EventPlane,
  channel: ChannelName,
  accepted: Envelope,
  settings: RunSettings,
): Effect.Effect<boolean, ConversationBusyError> =>
  internalsOf(plane).publishOutside(channel, accepted, settings);

/**
 * From now on `plane` refuses every event that would start a run on it; those going on
 * go on.
 */
export const closeToNewRuns = (plane: EventPlane, options?: ClosingOptions): void =>
  internalsOf(plane).closeToNewRuns(options);

/** Throws `NetworkStoppedError` once `plane` was closed to new runs. */
export const assertOpen = (plane: EventPlane): void => {
  if (internalsOf(plane).isClosedToNewRuns()) throw new NetworkStoppedError();
};

/** The streams that send events of `plane` to clients right now. */
export const runStreams = (plane: EventPlane): RunStreams => internalsOf(plane).runStreams;
