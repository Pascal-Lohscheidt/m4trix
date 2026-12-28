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
import { reportEnd } from './detached-runs.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { logFailure } from './failure-log.js';
import { assertGivenIds } from './given-ids.js';
import { isLastWord } from './last-words.js';
import {
  acceptPublish,
  assertOpen,
  type BeginRun,
  claimRun,
  internalsOf,
  type TrackedRun,
} from './plane-internals.js';
import { type AwaitedEvents, type AwaitedResult, awaitedNames, awaitedResult } from './replies.js';
import type { UnboundEvent } from './run-control.js';
import {
  ConversationBusyError,
  NoListenerError,
  RunEndedError,
  RunIdInUseError,
} from './run-errors.js';
import {
  createHandleReader,
  createRunHandle,
  findStoredAnswer,
  handledRun,
  outcomeOf,
} from './run-handle.js';
import {
  isReservedEventName,
  outcomeError,
  outcomeTraceStatus,
  pickRunLimits,
  ReservedEventNameError,
  type RunLimitOptions,
  RunLostError,
  type RunOutcome,
} from './run-lifecycle.js';
import { recordRun } from './run-log.js';
import type { RunHandle, RunTimeouts, StartRunOptions } from './run-options.js';
import type { RunRefusal } from './run-records.js';
import { ledgerKeyOf } from './start-once.js';
import type { Steerer } from './steering.js';
import { type BusyPolicy, pickWhenBusy, policyFor } from './when-busy.js';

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
  readonly limits: RunLimitOptions;
  readonly timeouts: RunTimeouts;
  readonly until: AwaitedEvents | undefined;
  /** What to do when its conversation is busy. */
  readonly policy: BusyPolicy;
  /** See `RunClaim`. */
  readonly isAlone: boolean;
  readonly isIdGiven: boolean;
  readonly together?: readonly string[] | undefined;
  /** What the ledger is to know of its `idempotencyKey` (see `ledgerKeyOf`). */
  readonly idempotencyKey?: string | undefined;
  /** What cancels it, and with which reason. */
  readonly stops: ReadonlyArray<readonly [AbortSignal, 'client-abort' | 'parent-ended']>;
  readonly tracer: NetworkTracer;
  /** Nobody who began it is told how it ends: when it fails, that is logged. */
  readonly isUnattended: boolean;
};

/** A run that has its id: from here on it ends one way or the other, unless it is refused. */
export type ClaimedRun = {
  readonly meta: RunMeta;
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
  /** The event it was to run `until`, once that came. */
  readonly answer: () => Envelope | undefined;
  /** Resolves with how it ends, wherever that is. */
  readonly outcome: () => Promise<RunOutcome>;
  /** Its answer when it has `ended` in another process, where nobody here could hear it. */
  readonly storedAnswer: (ended: RunOutcome) => Promise<Envelope | undefined>;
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
export type RunStarter = {
  /** Throws for anything it cannot start a run with. */
  readonly check: (request: StartRequest) => CheckedRun;
  /**
   * Makes it a run; one that agents began has `begun`. Throws `RunIdInUseError`, and
   * `NetworkStoppedError` on a plane that takes no new runs, unless it is a part of one. It has its turn in its conversation
   * from here on; whether it gets there is known later (`TrackedRun.accepted`).
   */
  readonly claim: (checked: CheckedRun, begun?: BegunRun) => ClaimedRun;
  /** Begins a run with an event from outside. */
  readonly begin: BeginRun;
  /** Runs `effect` until it is done or the agents of the plane are stopped. */
  readonly fork: (effect: Effect.Effect<void>) => void;
  /** Succeeds once nothing it was given to run is going on. */
  readonly awaitIdle: Effect.Effect<void>;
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

/** The meta of an event of `principal` (none for an anonymous one). */
export const principalMeta = (principal: Principal | undefined): { principalId?: string } =>
  principal === undefined ? {} : { principalId: principal.id };

/**
 * The answer of a run started to wait for `until`. Throws `RunEndedError` when it gave none, and why
 * it was refused when there is no such run. To be called before anything has happened in it.
 *
 * When another run takes the event (see `Steerer`), it is the first one that comes in there after
 * that. It does not end that run, and neither does `signal`: that only ends the waiting.
 */
export async function answerOf<TUntil extends AwaitedEvents>(
  {
    meta,
    run,
    outcome,
    answer,
    storedAnswer,
  }: Pick<ClaimedRun, 'meta' | 'outcome' | 'answer' | 'storedAnswer'> & {
    readonly run?: TrackedRun | undefined;
  },
  until: TUntil,
  caller: string,
  signal?: AbortSignal,
): Promise<AwaitedResult<TUntil>> {
  const names = awaitedNames(until, caller);
  const taken = run?.steerer && awaitAnswerOfTaker(run.steerer, until, names, signal);
  if (run) await Effect.runPromise(run.accepted);
  const itsOwn = async () => {
    const ended = await outcome();
    return { runId: meta.runId, ended, answered: answer() ?? (await storedAnswer(ended)) };
  };
  const { runId, answered, ended } = (await taken) ?? (await itsOwn());
  if (!answered) throw new RunEndedError(runId, ended, names);
  return awaitedResult(until, answered) as AwaitedResult<TUntil>;
}

/** What the run that takes the event answers, or how it ends without. `undefined`: none takes it. */
async function awaitAnswerOfTaker(
  steerer: Steerer,
  until: AwaitedEvents,
  names: ReadonlySet<string>,
  signal: AbortSignal | undefined,
) {
  const isAnswered = Deferred.makeUnsafe<void>();
  const startId = steerer.event.meta.eventId as string;
  let answered: Envelope | undefined;
  let stop = (): void => {};
  steerer.answeredBy = names;
  steerer.onMove(({ plane, run }) => {
    internalsOf(plane).expectEvents(until);
    const stopWaiting = run.awaitAnswer(steerer);
    let isOn = false;
    const stopListening = run.listen((envelope) => {
      if (isOn && names.has(envelope.name) && !isLastWord(envelope)) {
        answered ??= envelope;
        Deferred.doneUnsafe(isAnswered, Exit.void);
      }
      isOn ||= envelope.meta.eventId === startId;
    });
    return (isStored) => {
      stop = () => {
        stopListening();
        stopWaiting();
      };
      if (!isStored) stop();
    };
  });
  const taker = await Effect.runPromise(steerer.taken);
  if (!taker) return undefined;
  const { run, meta, plane } = taker;
  try {
    const ended = await Effect.runPromise(
      Effect.raceFirst(
        Effect.as(Deferred.await(isAnswered), undefined),
        Effect.promise(() => outcomeOf(run)),
      ),
      signal && { signal },
    );
    const elsewhere = ended && run.elsewhere();
    answered ??= elsewhere && (await findStoredAnswer(elsewhere, { plane, ended, until, startId }));
    return { runId: meta.runId, ended: ended ?? (run.outcome() as RunOutcome), answered };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    stop();
  }
}

/** True when an agent listens to `event` on the channel `main`: only then it can start a run. */
function hasListener(network: AgentNetwork, main: ConfiguredChannel, event: string): boolean {
  for (const { agent, subscribedTo } of network.getAgentRegistrations().values()) {
    const listensTo = agent.getListensTo?.() ?? [];
    // Without `.listensTo(...)` it gets every event.
    const listens = listensTo.length === 0 || listensTo.includes(event);
    if (listens && subscribedTo.some(({ name }) => name === main.name)) return true;
  }
  return false;
}

/** True when an agent folds `event`: it needs no listener to matter in a later run. */
const isFolded = (network: AgentNetwork, event: string): boolean =>
  [...network.getAgentRegistrations().values()].some(({ agent }) =>
    agent.getFolds?.().some(({ eventNames }) => eventNames.includes(event)),
  );

/** What each network has logged that no agent listens to: `expose()` starts a plane per request. */
const unheardIn = new WeakMap<AgentNetwork, Set<string>>();

/** The starter of `plane`, for as long as the current scope lives. */
export const createRunStarter = (own: {
  readonly network: AgentNetwork;
  readonly plane: EventPlane;
  /** Of runs that are started without their own. */
  readonly timeouts: RunTimeouts;
  readonly tracer: NetworkTracer;
}): Effect.Effect<RunStarter, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { network, plane } = own;
    const main = network.getMainChannel();
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(context);
    const running = yield* FiberSet.make<void, never>();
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
        limits,
        timeouts,
        until,
        // The run it is begun in waits for it: it has to be one.
        policy: begunBy && policy === 'steer' ? 'queue' : policy,
        isAlone: made.contextId,
        isIdGiven: !made.runId,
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

    const claim = (checked: CheckedRun, begun?: BegunRun): ClaimedRun => {
      const { meta, event, principal, limits, until, stops, tracer } = checked;
      const { runId } = meta;
      for (const [signal] of stops) signal.throwIfAborted();
      const parent = begun?.parent?.meta;
      // While the network stops, the runs that go on may still begin others, and be told of the end
      // of detached ones.
      if (!parent && !isReport(event)) assertOpen(plane);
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
      const names = until && awaitedNames(until, 'until');
      if (until) internalsOf(plane).expectEvents(until);
      let onRunStart: Promise<void> | undefined;
      const traceStart = Effect.promise(() => {
        onRunStart ??= Promise.resolve(
          tracer.onRunStart({ ...meta, event: event.name, ...begun?.trace }),
        );
        return onRunStart;
      });
      const run = claimRun(plane, {
        meta,
        principal,
        event,
        channels: checked.channels,
        policy: checked.policy,
        isAlone: checked.isAlone,
        isIdGiven: checked.isIdGiven,
        together: checked.together,
        idempotencyKey: checked.idempotencyKey,
        trace: traceStart,
        limits,
        timeouts: checked.timeouts,
        begun,
        until: names,
      });
      let answer: Envelope | undefined;
      if (names) {
        run.listen((envelope) => {
          const isStart = envelope.meta.eventId === startId;
          if (!isStart && names.has(envelope.name) && !isLastWord(envelope)) answer ??= envelope;
        });
      }
      const storedAnswer: ClaimedRun['storedAnswer'] = async (ended) => {
        const elsewhere = run.elsewhere();
        return elsewhere && until && findStoredAnswer(elsewhere, { plane, ended, until, startId });
      };

      const listening = stops.map(([signal, reason]) => {
        const stop = (): void => {
          runFork(run.cancel(reason));
        };
        signal.addEventListener('abort', stop, { once: true });
        return () => signal.removeEventListener('abort', stop);
      });
      const delivered = Deferred.makeUnsafe<boolean, unknown>();
      const carriedOut = Deferred.makeUnsafe<void>();
      /** Until the start event is delivered. */
      const letGo = run.hold();
      /** Publishes the start event; cut short when the plane's agents are stopped. */
      const deliver = checked.publish.pipe(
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
        yield* Effect.forkChild(run.supervise(checked.timeouts));
        // On its own: a slow transport may take the event after the run is over.
        yield* Effect.forkIn(deliver, scope);
        yield* run.awaitConcluded;
        const ended = run.outcome() as RunOutcome;
        const isLost = run.elsewhere() !== undefined;
        for (const stopListening of listening) stopListening();
        const { origin } = begun ?? {};
        // One that was refused is no run, and of one that was lost the process that has it tells.
        if (origin && !isLost && Exit.isSuccess(yield* Effect.exit(run.accepted))) {
          // On its own: what goes on there may take long.
          fork(
            reportEnd({ network, internals: internalsOf(plane), begin }, origin, {
              ...{ meta, principal, event: event.name, outcome: ended, answer },
            }),
          );
        }
        if (run.neverBegan()) return;
        yield* traceStart;
        if (ended.status === 'failed' && !isLost) {
          const { logger } = internalsOf(plane);
          if (checked.isUnattended) logFailure(logger, meta, ended);
          else run.askers.failed(() => logFailure(logger, meta, ended, { isUnasked: true }));
        }
        yield* Effect.promise(() =>
          isLost
            ? tracer.onRunEnd(meta, new RunLostError(), { status: 'cancelled' })
            : tracer.onRunEnd(meta, outcomeError(ended), { status: outcomeTraceStatus(ended) }),
        );
        // A tree of runs is flushed as one, by its outermost.
        if (!parent) yield* Effect.promise(() => tracer.flush());
      }).pipe(Effect.ensuring(Deferred.succeed(carriedOut, undefined)));

      const follow = (): Effect.Effect<RunHandle, RunRefusal> => {
        const { log } = recordRun(
          plane,
          run,
          { ...meta, ...principalMeta(principal), ...(parent && { parentRunId: parent.runId }) },
          { children: true, fromStore: readStored },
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
        carriedOut: Deferred.await(carriedOut),
        delivered: Deferred.await(delivered),
        outcome: () => outcomeOf(run),
        answer: () => answer,
        storedAnswer,
        follow,
        askers: run.askers,
      };
    };

    const fork = (effect: Effect.Effect<void>): void => {
      runFork(FiberSet.run(running, effect));
    };

    /** Tells who published `event` that it began no run. One of a run that is over gets no error. */
    const refuse = (
      { name, meta }: Envelope,
      refusal: RunRefusal,
    ): Effect.Effect<boolean, ConversationBusyError> => {
      if (refusal instanceof ConversationBusyError) return Effect.fail(refusal);
      internalsOf(plane).logger.warn(`[m4trix] refused ${name}: ${refusal.message}`, {
        event: name,
        runId: meta.runId,
      });
      return Effect.succeed(false);
    };

    const begin: BeginRun = (event, channels, publish, settings) =>
      Effect.suspend(() => {
        const { runId, contextId, principalId } = event.meta;
        try {
          const checked: CheckedRun = {
            meta: { runId, contextId },
            event,
            channels,
            to: [],
            publish,
            principal:
              settings.principal ?? (principalId === undefined ? undefined : { id: principalId }),
            limits: settings.limits ?? {},
            timeouts: { ...own.timeouts, ...settings.timeouts },
            until: undefined,
            policy: settings.isAlone
              ? 'queue'
              : policyFor(settings.whenBusy ?? network.getWhenBusy(), event, 'publish'),
            isAlone: settings.isAlone ?? false,
            isIdGiven: !settings.isIdMade,
            stops: [],
            tracer: settings.tracer ?? own.tracer,
            isUnattended: true,
          };
          const { run, carryOut, delivered } = claim(checked, settings.begun);
          fork(carryOut);
          return Effect.matchEffect(run.accepted, {
            onSuccess: () => Effect.orDie(delivered),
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
      begin,
      fork,
      awaitIdle: FiberSet.awaitEmpty(running),
    };
  });
