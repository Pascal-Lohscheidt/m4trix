import { Cause, Deferred, Effect, Exit, FiberSet, Result, type Scope } from 'effect';
import { millisOf } from '../duration.js';
import { assertPrincipal, type Principal } from '../principal.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import type { AgentNetwork } from './agent-network.js';
import type { EventMeta } from './agent-network-event.js';
import type { Askers } from './askers.js';
import { type ChannelName, type ConfiguredChannel, channelAcceptsEvent } from './channel.js';
import { isReport } from './child-ended.js';
import type { BegunRun } from './child-runs.js';
import {
  type DetachedOrigin,
  type EndedRun,
  isDeleted,
  reportEnd,
  warnOfUntold,
} from './detached-runs.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { logFailure } from './failure-log.js';
import { assertGivenIds } from './given-ids.js';
import { isLastWord } from './last-words.js';
import { createLater } from './later.js';
import {
  acceptPublish,
  assertOpen,
  type BeginRun,
  claimRun,
  internalsOf,
  type ResumedRun,
  type RunBeginner,
  type RunSettings,
  type TrackedRun,
} from './plane-internals.js';
import { type AwaitedEvents, awaitedNames } from './replies.js';
import { type AwaitedRun, findStoredAnswer, findTaker } from './run-answers.js';
import type { UnboundEvent } from './run-control.js';
import { needsReader, outcomeOf as outcomeIn, type RunData, settingsIn } from './run-data.js';
import {
  ConversationBusyError,
  DuplicateRunError,
  type EarlierRun,
  NetworkStoppedError,
  NoListenerError,
  RunIdInUseError,
} from './run-errors.js';
import {
  createHandleReader,
  createRunHandle,
  handledRun,
  outcomeOf,
  stopElsewhere,
} from './run-handle.js';
import {
  abandonedOutcome,
  isReservedEventName,
  outcomeError,
  outcomeTraceStatus,
  pickRunLimits,
  ReservedEventNameError,
  RunLifecycleEvent,
  type RunLimitOptions,
  RunLostError,
  type RunOutcome,
} from './run-lifecycle.js';
import { recordRun } from './run-log.js';
import type { RunHandle, RunTimeouts, StartRunOptions } from './run-options.js';
import type { RunRefusal } from './run-records.js';
import { type FirstRun, joinRun, ledgerKeyOf } from './start-once.js';
import {
  askForPrincipal,
  type KeepClaims,
  type KeptClaims,
  keptOf,
  type PrincipalOf,
  type StoredPrincipal,
} from './stored-principal.js';
import { type BusyPolicy, pickWhenBusy, policyFor } from './when-busy.js';
import { listensTo } from './wiring.js';

type StartRequest = {
  /** Who starts the run, for messages: `app.start`. */
  readonly caller: string;
  readonly event: Pick<UnboundEvent, 'name' | 'payload'>;
  readonly options: StartRunOptions | undefined;
  /** Of the ids in `options`, those that were made for this run: no other one has them. */
  readonly made?: { readonly runId: boolean; readonly contextId: boolean };
  /**
   * The channels its event goes to, for agents that came with a tool. Without any that is the main
   * one, on which an agent has to listen to it.
   */
  readonly to?: ReadonlyArray<ConfiguredChannel>;
  /** Told when it begins and ends. Default: the app's. */
  readonly tracer?: NetworkTracer;
  /** A request starts it: no agent has to listen to its event, and a failure is logged. */
  readonly byRequest?: boolean;
  /** The runs that the request has begun in the conversation before it: they have one turn there. */
  readonly together?: readonly string[];
  /** For a run begun in another one. */
  readonly begunBy?: {
    /** What its start event says of who emits it. */
    readonly meta: Partial<EventMeta>;
    /** Checks the start event as an emit; throws `EmitValidationError`. */
    readonly prepare: (envelope: Envelope) => void;
    /** Aborted when the call it is begun in is over. */
    readonly within: AbortSignal | undefined;
    /** It is no part of that one. */
    readonly isDetached: boolean;
    /** What is stored of the principal, which is the same for both. */
    readonly kept: KeptClaims | undefined;
  };
};

/** A run that can start: what it was given is checked, nothing has happened yet. */
export type CheckedRun = {
  readonly meta: RunMeta;
  /** The event it starts with, ready to be published. */
  readonly event: Envelope;
  /** Publishes it; succeeds with whether it was taken. */
  readonly publish: Effect.Effect<boolean, unknown>;
  /** The channels on which that is. */
  readonly channels: readonly ChannelName[];
  /** See `StartRequest`. */
  readonly to: ReadonlyArray<ConfiguredChannel>;
  readonly principal: Principal | undefined;
  /** What the store is to keep of it besides its id. */
  readonly kept?: KeptClaims | undefined;
  readonly limits: RunLimitOptions;
  readonly timeouts: RunTimeouts;
  readonly until: AwaitedEvents | undefined;
  /** Their names, when that is all there is of them. */
  readonly untilNames?: ReadonlySet<string> | undefined;
  /** What to do when its conversation is busy. */
  readonly policy: BusyPolicy;
  /** See `RunClaim`. */
  readonly isAlone: boolean;
  readonly isIdGiven: boolean;
  readonly byRequest: boolean;
  readonly together?: readonly string[] | undefined;
  /** What the ledger is to know of its `idempotencyKey` (see `ledgerKeyOf`). */
  readonly idempotencyKey?: string | undefined;
  /** See `RunClaim`. */
  readonly copy?: RunSettings['copy'];
  /** What cancels it, and with which reason. */
  readonly stops: ReadonlyArray<readonly [AbortSignal, 'client-abort' | 'parent-ended']>;
  readonly tracer: NetworkTracer;
  /** Nobody who began it is told how it ends: when it fails, that is logged. */
  readonly isUnattended: boolean;
};

/** A run that has its id: from here on it ends one way or the other, unless it is refused. */
export type ClaimedRun = AwaitedRun & {
  /** The event it starts with. */
  readonly event: Envelope;
  readonly run: TrackedRun;
  /**
   * Whether the run can still be refused, because of its id or its conversation: wait for
   * `run.accepted` then before you say that there is one.
   */
  readonly mayBeRefused: boolean;
  /** Publishes the start event, and takes the run through to its end, traced. */
  readonly carryOut: Effect.Effect<void>;
  /** Succeeds once `carryOut` has come to its end. */
  readonly carriedOut: Effect.Effect<void>;
  /**
   * Succeeds once the start event is delivered, with whether it was taken; with `false` when the run
   * was over before.
   */
  readonly delivered: Effect.Effect<boolean, unknown>;
  /**
   * Records its events from now on. Succeeds with its handle once it is sure that there is such a
   * run; when it steers, with that of the run that has its event. Fails when it is refused.
   */
  readonly follow: () => Effect.Effect<RunHandle, RunRefusal>;
  /** Those who may ask how it ends. */
  readonly askers: Askers;
};

/**
 * Starts the runs of a plane, all of them: those of the app, of requests, of events published from
 * outside, and those its agents begin. Each is checked, claimed and carried out in the same way.
 */
export type RunStarter = RunBeginner & {
  /** Throws for anything it cannot start a run with. */
  readonly check: (request: StartRequest) => CheckedRun;
  /**
   * Makes it a run; one that agents began has `begun`. Throws `RunIdInUseError`, and
   * `NetworkStoppedError` on a plane that takes no new runs, unless it is a part of one. It has its
   * turn in its conversation from here on; whether it gets there is known later
   * (`TrackedRun.accepted`).
   */
  readonly claim: (checked: CheckedRun, begun?: BegunRun) => ClaimedRun;
  /**
   * Carries on a run that this process has taken over. `replay` gives its agents what they have not
   * done yet. Throws like `claim`.
   */
  readonly resume: (run: TakenRun) => ClaimedRun;
  /** The run that an agent began before its process was gone, for the one that begins it again. */
  readonly rejoin: (earlier: EarlierRun, checked: CheckedRun) => FirstRun;
  /** Runs `effect` until it is done or the agents of the plane are stopped. */
  readonly fork: (effect: Effect.Effect<void>) => void;
  /** Succeeds once nothing it was given to run is going on. */
  readonly awaitIdle: Effect.Effect<void>;
  /** Succeeds once the run `runId` is carried out (see `ClaimedRun`), traced and all. */
  readonly awaitCarriedOut: (runId: string) => Effect.Effect<void>;
};

/** A run of another process, for `RunStarter.resume`. */
export type TakenRun = ResumedRun & {
  readonly meta: RunMeta;
  /** The event it began with. */
  readonly event: Envelope;
  readonly principal: Principal | undefined;
  readonly begun: BegunRun | undefined;
  readonly replay: Effect.Effect<void>;
};

/** The timeouts set in `options` (others left out); throws for what is no duration. */
export function pickTimeouts(options: RunTimeouts | undefined, where: string): RunTimeouts {
  const picked: RunTimeouts = {};
  for (const key of ['idleTimeout', 'maxDuration'] as const) {
    const timeout = options?.[key];
    if (timeout === undefined) continue;
    millisOf(timeout, `${where}: ${key}`);
    picked[key] = timeout;
  }
  return picked;
}

/** Why another process has the run. */
const lossOf = (run: TrackedRun, runId: string): Error =>
  run.isHandedOver() ? new NetworkStoppedError(runId) : new RunLostError();

/** The meta of an event of `principal` (none for an anonymous one). */
export const principalMeta = (principal: Principal | undefined): { principalId?: string } =>
  principal === undefined ? {} : { principalId: principal.id };

/** The same from the record of a run. */
const principalIdOf = ({ principalId }: RunData): { principalId?: string } =>
  principalId === undefined ? {} : { principalId };

/** True when an agent listens to `event` on the channel `main`: only then it can start a run. */
function hasListener(network: AgentNetwork, main: ConfiguredChannel, event: string): boolean {
  for (const { agent, subscribedTo } of network.getAgentRegistrations().values()) {
    if (listensTo(agent, event) && subscribedTo.some(({ name }) => name === main.name)) return true;
  }
  return false;
}

/** True when an agent folds `event`: it needs no listener to matter in a later run. */
const isFolded = (network: AgentNetwork, event: string): boolean =>
  [...network.getAgentRegistrations().values()].some(({ agent }) =>
    agent.getFolds?.().some(({ eventNames }) => eventNames.includes(event)),
  );

/**
 * How often the end of a detached run waits for the run that it goes to to say that there is such a
 * one. That is about a minute.
 */
const MOST_WAITS = 6;

/** What each network has logged that no agent listens to: `expose()` starts a plane per request. */
const unheardIn = new WeakMap<AgentNetwork, Set<string>>();

/** The starter of `plane`, for as long as the current scope lives. */
export const createRunStarter = (own: {
  readonly network: AgentNetwork;
  readonly plane: EventPlane;
  /** Of runs that are started without their own. */
  readonly timeouts: RunTimeouts;
  readonly tracer: NetworkTracer;
  /** Default: gives `{ id }`. */
  readonly principalOf?: PrincipalOf | undefined;
  /** What the store is to keep of the principals of runs. Default: their ids alone. */
  readonly keep?: KeepClaims | undefined;
}): Effect.Effect<RunStarter, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { network, plane, keep } = own;
    const principalOf: PrincipalOf = own.principalOf ?? (async (id) => ({ id }));
    const main = network.getMainChannel();
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(context);
    /** The detached runs whose end is to be told by this plane, if by any. */
    const untold = new Set<string>();
    let isClosed = false;
    // Once nothing goes on here any more: whoever is there then does that.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        isClosed = true;
        for (const runId of untold) internalsOf(plane).reports.leave(runId);
      }),
    );
    const running = yield* FiberSet.make<void, never>();
    /** For each run that is being carried out, what succeeds once that is done. */
    const beingCarriedOut = new Map<string, Effect.Effect<void>>();
    const readStored = createHandleReader(plane);

    const unheard = unheardIn.get(network) ?? new Set();
    unheardIn.set(network, unheard);
    /**
     * A request may send an event that is only to be kept. More often an agent does not listen as it
     * should, and all there is to see is a run that is over at once: says so, once per event.
     */
    const warnOfNothing = (event: string): void => {
      if (unheard.has(event) || isFolded(network, event)) return;
      unheard.add(event);
      network
        .getLogger()
        .warn(
          `[m4trix] a request began a run with ${JSON.stringify(event)}, but no agent listens to that ` +
            'on the main channel, so nothing happens in it (.listensTo([...]) of an agent that is ' +
            'subscribed to it)',
          { event },
        );
    };
    /** The main channel, for a run that is to begin there: with an event that somebody takes. */
    const mainFor = ({ caller, event, byRequest = false }: StartRequest): ConfiguredChannel => {
      if (!main || !channelAcceptsEvent(main, event.name)) {
        throw new Error(
          `${caller}: the main channel does not accept ${JSON.stringify(event.name)} (mainChannel.events([...]))`,
        );
      }
      if (hasListener(network, main, event.name)) return main;
      if (!byRequest) throw new NoListenerError(event.name);
      warnOfNothing(event.name);
      return main;
    };

    const check = (request: StartRequest): CheckedRun => {
      const { caller, event, options = {}, begunBy, byRequest = false, to = [] } = request;
      const { principal, signal, until } = options;
      const {
        made = { runId: options.runId === undefined, contextId: options.contextId === undefined },
      } = request;
      signal?.throwIfAborted();
      begunBy?.within?.throwIfAborted();
      // That of a run it is begun in was checked when that was started.
      if (principal !== undefined && !begunBy) assertPrincipal(principal, caller);
      assertGivenIds(options, caller);
      if (until !== undefined) awaitedNames(until, caller);
      const limits = pickRunLimits(options, caller);
      const isAwaiting = until !== undefined || network.getTerminalEvents().length > 0;
      const timeouts = {
        ...own.timeouts,
        // Events from outside are meant for the outermost run: only that stays open for some.
        ...(begunBy && !begunBy.isDetached && !isAwaiting && { idleTimeout: undefined }),
        ...pickTimeouts(options, caller),
      };
      const meta = {
        runId: options.runId ?? crypto.randomUUID(),
        contextId: options.contextId ?? crypto.randomUUID(),
      };
      const envelope: Envelope = {
        name: event.name,
        meta: {
          ...begunBy?.meta,
          ...meta,
          ...principalMeta(principal),
          eventId: crypto.randomUUID(),
        },
        payload: event.payload,
      };
      let start = envelope;
      if (begunBy) {
        begunBy.prepare(envelope);
      } else {
        if (isReservedEventName(event.name)) throw new ReservedEventNameError(event.name);
        const accepted = acceptPublish(plane, envelope);
        if (Result.isFailure(accepted)) throw accepted.failure;
        start = accepted.success;
      }
      const channel = to.length === 0 ? mainFor(request) : undefined;
      const whenBusy = pickWhenBusy(options.whenBusy, caller) ?? network.getWhenBusy();
      // In a conversation of its own nobody has to be asked.
      const policy = made.contextId ? 'queue' : policyFor(whenBusy, start, caller);
      return {
        meta,
        event: start,
        channels: (channel ? [channel] : to).map(({ name }) => name),
        to,
        publish:
          channel && !begunBy
            ? plane.publish(channel.name, start)
            : internalsOf(plane).publishFromRun(channel ? [channel] : to, start, () => {}),
        principal,
        kept: begunBy ? begunBy.kept : keptOf(keep, principal),
        limits,
        timeouts,
        until,
        // The run it is begun in waits for it: it has to be one.
        policy: begunBy && policy === 'steer' ? 'queue' : policy,
        isAlone: made.contextId,
        isIdGiven: !made.runId,
        byRequest,
        together: request.together,
        // That of the run it is begun in covers it.
        ...(options.idempotencyKey !== undefined &&
          !begunBy && {
            idempotencyKey: ledgerKeyOf(
              options.idempotencyKey,
              made.contextId ? undefined : meta.contextId,
            ),
          }),
        stops: [
          ...(signal ? [[signal, 'client-abort'] as const] : []),
          ...(begunBy?.within ? [[begunBy.within, 'parent-ended'] as const] : []),
        ],
        tracer: request.tracer ?? own.tracer,
        // Of its agents a tool only says that they failed: what of, may not be for everybody.
        isUnattended: byRequest || (to.length > 0 && !begunBy?.isDetached),
      };
    };

    const claim = (checked: CheckedRun, begun?: BegunRun, resumed?: ResumedRun): ClaimedRun => {
      const { meta, event, principal, limits, until, stops, tracer } = checked;
      const { runId } = meta;
      for (const [signal] of stops) signal.throwIfAborted();
      const parent = begun?.parent?.meta;
      // While the network stops, the runs that go on may still begin others, and be told of the end
      // of detached ones. One of another process goes on already.
      const isNew = !parent && !isReport(event) && !resumed;
      if (isNew && !internalsOf(plane).mayStillBegin(begun)) assertOpen(plane);
      // Those that ended long ago are only known to the ledger, which is asked for a place.
      const known = internalsOf(plane).runInfo(runId);
      const isKnown = known?.startId !== undefined || known?.outcome !== undefined;
      const registry = network.getRunRegistry();
      // One that another run has the event of was sent before: it is not to be sent twice.
      if (isKnown || registry.has(runId) || registry.whereTo(runId)) {
        throw new RunIdInUseError(runId);
      }

      // Claimed in the same tick as checked: no other call gets its id.
      const startId = event.meta.eventId as string;
      const names = checked.untilNames ?? (until && awaitedNames(until, 'until'));
      if (until) internalsOf(plane).expectEvents(until);
      let onRunStart: Promise<void> | undefined;
      const tellStart = Effect.promise(() => {
        onRunStart ??= Promise.resolve(
          tracer.onRunStart({
            ...meta,
            event: event.name,
            ...principalMeta(principal),
            ...begun?.trace,
            ...(resumed && { resumed: true }),
          }),
        );
        return onRunStart;
      });
      // The runs of a tree are resumed all at once: a tracer hears of the outer one first.
      const outer = resumed && begun?.parent?.run.start;
      const traceStart = outer
        ? Effect.andThen(
            Effect.suspend(() => outer.trace),
            tellStart,
          )
        : tellStart;
      const run = claimRun(plane, {
        meta,
        principal,
        kept: checked.kept,
        event,
        channels: checked.channels,
        policy: checked.policy,
        isAlone: checked.isAlone,
        isIdGiven: checked.isIdGiven,
        byRequest: checked.byRequest,
        together: checked.together,
        idempotencyKey: checked.idempotencyKey,
        trace: traceStart,
        limits,
        timeouts: checked.timeouts,
        begun,
        until: names,
        resumed,
        copy: checked.copy,
      });
      let answer: Envelope | undefined;
      const isAnswer = ({ name, meta }: Envelope): boolean =>
        names?.has(name) === true && meta.eventId !== startId;
      /** That of a process before this one. */
      const stored = resumed?.work.log.find(isAnswer);
      if (names && !stored) {
        run.listen((envelope) => {
          if (isAnswer(envelope) && !isLastWord(envelope)) answer ??= envelope;
        });
      }
      const answerNow = (): Envelope | undefined => {
        answer ??= stored && readStored(stored);
        return answer;
      };
      const storedAnswer: ClaimedRun['storedAnswer'] = async (ended, signal) => {
        const elsewhere = run.elsewhere();
        return (
          elsewhere &&
          until &&
          findStoredAnswer(elsewhere, { plane, ended, until, startId, signal })
        );
      };
      const taker: ClaimedRun['taker'] = () => findTaker(plane, run, principalMeta(principal));

      const listening = stops.map(([signal, reason]) => {
        const stop = (): void => {
          runFork(run.cancel(reason));
        };
        signal.addEventListener('abort', stop, { once: true });
        return () => signal.removeEventListener('abort', stop);
      });
      const delivered = Deferred.makeUnsafe<boolean, unknown>();
      const carriedOut = Deferred.makeUnsafe<void>();
      const awaitCarriedOut = Deferred.await(carriedOut);
      /** Until the start event is delivered. */
      const letGo = run.hold();
      // A new run tells its tracer when the store has its start event, which this one has already.
      const publish = resumed ? Effect.andThen(traceStart, checked.publish) : checked.publish;
      /** Publishes the start event; cut short when the plane's agents are stopped. */
      const deliver = publish.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            const isCutShort = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
            if (Exit.isFailure(exit) && !isCutShort) {
              // The agents may have it, so the run goes on.
              const { logger } = internalsOf(plane);
              logger.error(`[m4trix] failed to deliver ${event.name}:`, Cause.pretty(exit.cause));
            }
            Deferred.doneUnsafe(delivered, isCutShort ? Exit.succeed(false) : exit);
            letGo();
          }),
        ),
      );

      const carryOut = Effect.gen(function* () {
        beingCarriedOut.set(runId, awaitCarriedOut);
        const { origin } = begun ?? {};
        if (origin) untold.add(runId);
        yield* Effect.forkChild(run.supervise(checked.timeouts));
        // On its own: a slow transport may take the event after the run is over.
        yield* Effect.forkIn(deliver, scope);
        yield* run.awaitConcluded;
        const ended = run.outcome() as RunOutcome;
        const elsewhere = run.elsewhere();
        const isLost = elsewhere !== undefined;
        for (const stopListening of listening) stopListening();
        // Who started it can still end it. Those begun in others end with them, wherever that is.
        if (elsewhere && !parent && elsewhere.takenId === undefined) {
          stopElsewhere(elsewhere, stops, internalsOf(plane).logger);
        }
        // One that was refused is no run, and of one that was lost the process that has it tells.
        const isRun = !isLost && Exit.isSuccess(yield* Effect.exit(run.accepted));
        if (origin && isRun && !isDeleted(ended)) {
          report(origin, {
            meta,
            principal,
            kept: checked.kept,
            event: event.name,
            outcome: ended,
            answer: answerNow(),
            mayBeUnknown: resumed !== undefined || begun?.isSaid?.() === false,
          });
        } else untold.delete(runId);
        if (run.neverBegan()) return;
        yield* traceStart;
        if (ended.status === 'failed' && !isLost) {
          const { logger } = internalsOf(plane);
          if (checked.isUnattended) logFailure(logger, meta, ended);
          else run.askers.failed(() => logFailure(logger, meta, ended, { isUnasked: true }));
        }
        yield* Effect.promise(() =>
          isLost
            ? tracer.onRunEnd(meta, lossOf(run, runId), {
                status: 'cancelled',
                goesOnElsewhere: true,
              })
            : tracer.onRunEnd(meta, outcomeError(ended), { status: outcomeTraceStatus(ended) }),
        );
        // A tree of runs is flushed as one, by its outermost.
        if (!parent) yield* Effect.promise(() => tracer.flush());
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (beingCarriedOut.get(runId) === awaitCarriedOut) beingCarriedOut.delete(runId);
            Deferred.doneUnsafe(carriedOut, Exit.void);
          }),
        ),
      );

      const follow = (): Effect.Effect<RunHandle, RunRefusal> => {
        const { log } = recordRun(
          plane,
          run,
          { ...meta, ...principalMeta(principal), ...(parent && { parentRunId: parent.runId }) },
          { children: true, fromStore: readStored, isShared: true },
        );
        const { taken } = run.steerer ?? { taken: Effect.undefined };
        return Effect.map(Effect.andThen(run.accepted, taken), (taker) =>
          createRunHandle(handledRun(taker?.run ?? run, taker?.meta ?? meta), {
            ...{ contextId: meta.contextId, log, startedAs: runId },
          }),
        );
      };

      return {
        meta,
        event,
        run,
        mayBeRefused: checked.isIdGiven || (!checked.isAlone && checked.policy !== 'parallel'),
        carryOut,
        carriedOut: awaitCarriedOut,
        delivered: Deferred.await(delivered),
        outcome: () => outcomeOf(run),
        answer: answerNow,
        storedAnswer,
        taker,
        follow,
        askers: run.askers,
      };
    };

    const resume: RunStarter['resume'] = (run) => {
      const { meta, event, principal, begun, replay, record } = run;
      const data = record.data as RunData;
      const { origin } = begun ?? {};
      const isTold =
        origin !== undefined &&
        internalsOf(plane).isListenedTo(RunLifecycleEvent.childEnded, origin.tasks);
      const checked: CheckedRun = {
        meta,
        event,
        publish: Effect.as(replay, true),
        channels: [],
        to: [],
        principal,
        kept: data.kept,
        ...settingsIn(data),
        until: undefined,
        untilNames: data.until && new Set(data.until),
        policy: 'queue',
        isAlone: true,
        byRequest: needsReader(data),
        isIdGiven: false,
        idempotencyKey: record.idempotencyKey,
        stops: [],
        tracer: own.tracer,
        isUnattended: begun?.parent === undefined && !isTold,
      };
      const claimed = claim(checked, begun, run);
      if (isTold) claimed.askers.asked();
      return claimed;
    };

    const rejoin: RunStarter['rejoin'] = (earlier, checked) => {
      if (checked.until) internalsOf(plane).expectEvents(checked.until);
      const running = network.getRunRegistry().find(earlier.runId, checked.principal?.id);
      return joinRun(plane, earlier, running, checked);
    };

    const fork = (effect: Effect.Effect<void>): void => {
      runFork(FiberSet.run(running, effect));
    };

    const later = createLater({ firstMs: 1_000, mostMs: 60_000 });
    yield* Effect.addFinalizer(() => Effect.sync(later.stop));
    /**
     * Has `tell` try later to tell the end of a run: the store may be back by then. `false` when the
     * ledger does not know that this is still to be done.
     */
    const tellLater = (runId: string, tell: () => void): boolean => {
      const { reports } = internalsOf(plane);
      if (!reports.has(runId)) {
        untold.delete(runId);
        return false;
      }
      later.run(() => {
        if (reports.has(runId)) tell();
        else untold.delete(runId);
      });
      return true;
    };

    /** On its own: what goes on there may take long. */
    const report = (origin: DetachedOrigin, ended: EndedRun, waits = 0): void => {
      const { meta, outcome, principal, mayBeUnknown } = ended;
      const internals = internalsOf(plane);
      const { reports } = internals;
      const tell = Effect.gen(function* () {
        if (mayBeUnknown && waits < MOST_WAITS) {
          // When the store does not say, it will when it is to keep the report.
          const isKnown = yield* Effect.promise(() =>
            internals.isIntroduced(origin, principal?.id).catch(() => true),
          );
          if (!isKnown && tellLater(meta.runId, () => report(origin, ended, waits + 1))) return;
        }
        const what = yield* reportEnd({ network, internals, begin }, origin, ended);
        if (what === 'told') {
          later.reset();
          untold.delete(meta.runId);
          yield* Effect.promise(() => reports.told(meta.runId));
          return;
        }
        if (tellLater(meta.runId, () => report(origin, ended, waits)) || what === 'left') return;
        warnOfUntold(internals.logger, meta, outcome, origin);
      });
      fork(tell);
    };

    /** What it throws is said once, however often it is asked again. */
    let hasFailed = false;
    const findPrincipal = async (
      id: string,
      stored: StoredPrincipal,
    ): Promise<Principal | undefined> => {
      try {
        const principal = await principalOf(id, stored);
        hasFailed = false;
        return principal;
      } catch (error) {
        if (!hasFailed) {
          internalsOf(plane).logger.error(
            `[m4trix] could not tell that the detached run ${stored.runId} is over, trying again: ` +
              'recovery.principal has failed:',
            error,
          );
        }
        hasFailed = true;
        throw error;
      }
    };

    const tellEnd: RunStarter['tellEnd'] = (owed) => {
      const { run: meta, result, data } = owed;
      const { origin, start, principalId, kept, until = [] } = data;
      if (!origin) return;
      const { reports, logger } = internalsOf(plane);
      if (isClosed) {
        reports.leave(meta.runId);
        return;
      }
      untold.add(meta.runId);
      const outcome = outcomeIn(result);
      const readAnswer = async (): Promise<Envelope | undefined> => {
        if (outcome.status !== 'completed' || until.length === 0) return undefined;
        const events = await plane.history({ ...meta, ...principalIdOf(data) }).run();
        const answer = events.find(
          ({ name, meta }) => until.includes(name) && meta.eventId !== start.eventId,
        );
        return answer && readStored(answer);
      };
      const tell = async (): Promise<void> => {
        const principal =
          principalId === undefined
            ? undefined
            : await findPrincipal(principalId, { kept, ...meta });
        if (principalId !== undefined && !principal) {
          warnOfUntold(logger, meta, outcome, origin, 'its principal is not known any more');
          untold.delete(meta.runId);
          await reports.told(meta.runId);
          return;
        }
        const answer = await readAnswer();
        // By now it is for another process.
        if (isClosed) {
          reports.leave(meta.runId);
          return;
        }
        const event = start.name;
        report(origin, { meta, event, principal, kept, outcome, answer, mayBeUnknown: true });
      };
      // Without the ledger knowing of it, another process tells it by now.
      tell().catch(() => tellLater(meta.runId, () => tellEnd(owed)));
    };

    /** Tells who published `event` that it began no run. One of a run that is over gets no error. */
    const refuse = (
      { name, meta }: Envelope,
      refusal: RunRefusal,
    ): Effect.Effect<boolean, ConversationBusyError> => {
      if (refusal instanceof ConversationBusyError) return Effect.fail(refusal);
      if (refusal instanceof DuplicateRunError) return Effect.succeed(true);
      internalsOf(plane).logger.warn(`[m4trix] refused ${name}: ${refusal.message}`, {
        event: name,
        runId: meta.runId,
      });
      return Effect.succeed(false);
    };

    /**
     * Asks the app for the principal of a run that has just begun with an event of another process, and
     * gives it to the run. When there is no such principal any more, the run fails, as it does in
     * recovery: its agents must not work for somebody who is gone, nor without the claims.
     */
    const fillInPrincipal = async (
      run: TrackedRun,
      id: string,
      stored: StoredPrincipal,
    ): Promise<undefined> => {
      const { runId, contextId } = stored;
      const found = await askForPrincipal(() => principalOf(id, stored), {
        isOver: () => run.outcome() !== undefined,
        over: Effect.runPromise(run.awaitEnd),
        onFailed: (error) =>
          internalsOf(plane).logger.error(
            `[m4trix] could not begin run ${runId} yet, trying again: recovery.principal has failed:`,
            error,
          ),
      });
      if (!found) return;
      const { principal, why = 'its principal is not known any more' } = found;
      if (principal) run.setPrincipal(principal);
      else await Effect.runPromise(plane.endRun({ runId, contextId }, abandonedOutcome(why)));
    };

    const begin: BeginRun = (event, channels, publish, settings) =>
      Effect.suspend(() => {
        const { runId, contextId, principalId } = event.meta;
        const { principal, isFromElsewhere = false } = settings;
        // What comes of another run, or of another process, has what was kept there.
        const isFirst = !settings.begun && !isFromElsewhere;
        try {
          const checked: CheckedRun = {
            meta: { runId, contextId },
            event,
            channels,
            to: [],
            publish,
            principal: principal ?? (principalId === undefined ? undefined : { id: principalId }),
            kept: isFirst ? keptOf(keep, principal) : settings.kept,
            limits: settings.limits ?? {},
            timeouts: { ...own.timeouts, ...settings.timeouts },
            until: undefined,
            untilNames: settings.until,
            policy: settings.isAlone
              ? 'queue'
              : policyFor(settings.whenBusy ?? network.getWhenBusy(), event, 'publish'),
            isAlone: settings.isAlone ?? false,
            isIdGiven: !settings.isIdMade,
            byRequest: false,
            idempotencyKey: settings.idempotencyKey,
            copy: settings.copy,
            stops: [],
            tracer: settings.tracer ?? own.tracer,
            isUnattended: true,
          };
          const { run, carryOut, delivered } = claim(checked, settings.begun);
          if (isFromElsewhere && principalId !== undefined && own.principalOf) {
            const stored = { kept: checked.kept, runId, contextId };
            run.endAtStart(() => fillInPrincipal(run, principalId, stored));
          }
          fork(carryOut);
          // Another process has the event then, or the next one has it.
          const isElsewhere = (): boolean =>
            run.isHandedOver() ? !run.neverBegan() : run.elsewhere() !== undefined;
          return Effect.matchEffect(run.accepted, {
            onSuccess: () => Effect.map(Effect.orDie(delivered), (it) => it || isElsewhere()),
            onFailure: (refusal) => refuse(event, refusal),
          });
        } catch (error) {
          if (!(error instanceof RunIdInUseError)) throw error;
          return refuse(event, error);
        }
      });

    return {
      check,
      claim,
      resume,
      rejoin,
      begin,
      stayFor: (work) =>
        fork(
          Effect.promise(() => work).pipe(
            Effect.timeoutOption(network.getLeaseMillis()),
            Effect.asVoid,
          ),
        ),
      tellEnd,
      fork,
      awaitIdle: FiberSet.awaitEmpty(running),
      awaitCarriedOut: (runId) => Effect.suspend(() => beingCarriedOut.get(runId) ?? Effect.void),
    };
  });
