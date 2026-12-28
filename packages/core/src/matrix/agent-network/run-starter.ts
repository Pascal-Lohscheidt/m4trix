import {
  Cause,
  Deferred,
  Effect,
  Exit,
  FiberSet,
  Result,
  type Schema as S,
  type Scope,
} from 'effect';
import { millisOf } from '../duration.js';
import { assertPrincipal, type Principal } from '../principal.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import type { AgentNetwork } from './agent-network.js';
import type { AgentNetworkEventDef, EventMeta } from './agent-network-event.js';
import { type Askers, createAskers } from './askers.js';
import { type ConfiguredChannel, channelAcceptsEvent } from './channel.js';
import type { ChildRun } from './child-runs.js';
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
import { NoListenerError, RunEndedError, RunIdInUseError } from './run-errors.js';
import {
  isReservedEventName,
  isRunEndEnvelope,
  outcomeError,
  outcomeTraceStatus,
  pickRunLimits,
  ReservedEventNameError,
  type RunLimitOptions,
  type RunOutcome,
} from './run-lifecycle.js';
import { recordRun } from './run-log.js';
import type { RunEventsOptions, RunHandle, RunTimeouts, StartRunOptions } from './run-options.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

type StartRequest = {
  /** Who starts the run, for messages: `app.start`. */
  readonly caller: string;
  readonly event: Pick<UnboundEvent, 'name' | 'payload'>;
  readonly options: StartRunOptions | undefined;
  /**
   * The channels its event goes to, for agents that came with a tool. Without any that is the main
   * one, on which an agent has to listen to it.
   */
  readonly to?: ReadonlyArray<ConfiguredChannel>;
  /** Told when it begins and ends. Default: the app's. */
  readonly tracer?: NetworkTracer;
  /** A request starts it: no agent has to listen to its event, and a failure is logged. */
  readonly byRequest?: boolean;
  /** For a run begun in another one. */
  readonly begunBy?: {
    /** What its start event says of who emits it. */
    readonly meta: Partial<EventMeta>;
    /** Checks the start event as an emit; throws `EmitValidationError`. */
    readonly prepare: (envelope: Envelope) => void;
    /** Aborted when the call it is begun in is over. */
    readonly within: AbortSignal | undefined;
  };
};

/** A run that can start: what it was given is checked, nothing has happened yet. */
export type CheckedRun = {
  readonly meta: RunMeta;
  /** The event it starts with, ready to be published. */
  readonly event: Envelope;
  /** Publishes it; succeeds with whether it was taken. */
  readonly publish: Effect.Effect<boolean, unknown>;
  /** See `StartRequest`. */
  readonly to: ReadonlyArray<ConfiguredChannel>;
  readonly principal: Principal | undefined;
  readonly limits: RunLimitOptions;
  readonly timeouts: RunTimeouts;
  readonly until: AwaitedEvents | undefined;
  /** What cancels it, and with which reason. */
  readonly stops: ReadonlyArray<readonly [AbortSignal, 'client-abort' | 'parent-ended']>;
  readonly tracer: NetworkTracer;
  /** Nobody who began it is told how it ends: when it fails, that is logged. */
  readonly isUnattended: boolean;
};

/** A run that has its id: from here on it ends, one way or the other. */
export type ClaimedRun = {
  readonly meta: RunMeta;
  /** The event it starts with. */
  readonly event: Envelope;
  readonly run: TrackedRun;
  /** Publishes the start event, and takes the run through to its end, traced. */
  readonly carryOut: Effect.Effect<void>;
  /** Succeeds once `carryOut` has come to its end. */
  readonly carriedOut: Effect.Effect<void>;
  /**
   * Succeeds once the start event is delivered, with whether it was taken; with `false` when the run
   * was over before.
   */
  readonly delivered: Effect.Effect<boolean, unknown>;
  readonly outcome: () => Promise<RunOutcome>;
  /** The event it was to run `until`, once that came. */
  readonly answer: () => Envelope | undefined;
  /** Records its events from now on, for the handle it returns. */
  readonly follow: () => RunHandle;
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
   * Makes it a run, begun in another one with `child`. Throws `RunIdInUseError`, and
   * `NetworkStoppedError` on a plane that takes no new runs.
   */
  readonly claim: (checked: CheckedRun, child?: ChildRun) => ClaimedRun;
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

/** The answer of a run started to wait for `until`. Throws `RunEndedError` when it gave none. */
export async function answerOf<TUntil extends AwaitedEvents>(
  { meta, outcome, answer }: ClaimedRun,
  until: TUntil,
  caller: string,
): Promise<AwaitedResult<TUntil>> {
  const ended = await outcome();
  const found = answer();
  if (!found) throw new RunEndedError(meta.runId, ended, awaitedNames(until, caller));
  return awaitedResult(until, found) as AwaitedResult<TUntil>;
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
    const runPromise = Effect.runPromiseWith(context);
    const runFork = Effect.runForkWith(context);
    const running = yield* FiberSet.make<void, never>();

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
        ...(begunBy && !isAwaiting && { idleTimeout: undefined }),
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
      return {
        meta,
        event: start,
        to,
        publish:
          channel && !begunBy
            ? plane.publish(channel.name, start)
            : internalsOf(plane).publishFromRun(channel ? [channel] : to, start, () => {}),
        principal,
        limits,
        timeouts,
        until,
        stops: [
          ...(signal ? [[signal, 'client-abort'] as const] : []),
          ...(begunBy?.within ? [[begunBy.within, 'parent-ended'] as const] : []),
        ],
        tracer: request.tracer ?? own.tracer,
        // Of its agents a tool only says that they failed: what of, may not be for everybody.
        isUnattended: byRequest || to.length > 0,
      };
    };

    const claim = (checked: CheckedRun, child?: ChildRun): ClaimedRun => {
      const { meta, event, principal, limits, until, stops, tracer } = checked;
      const { runId } = meta;
      for (const [signal] of stops) signal.throwIfAborted();
      // While the network stops, the runs that go on may still begin others.
      if (!child) assertOpen(plane);
      if (network.getRunRegistry().isUsed(runId)) throw new RunIdInUseError(runId);

      // A run from here on. Claimed in the same tick as checked: no other call gets its id.
      const startId = event.meta.eventId as string;
      const names = until && awaitedNames(until, 'until');
      if (until) internalsOf(plane).expectEvents(until);
      const run = claimRun(plane, {
        meta,
        principal,
        startId,
        limits,
        maxDuration: checked.timeouts.maxDuration,
        child,
        until: names,
      });
      let answer: Envelope | undefined;
      if (names) {
        run.listen((envelope) => {
          const isStart = envelope.meta.eventId === startId;
          if (!isStart && names.has(envelope.name) && !isLastWord(envelope)) answer ??= envelope;
        });
      }
      const askers = createAskers();
      const outcome = async (): Promise<RunOutcome> => {
        askers.asked();
        await runPromise(run.awaitConcluded);
        return run.outcome() as RunOutcome;
      };

      const listening = stops.map(([signal, reason]) => {
        const stop = (): void => {
          runFork(run.cancel(reason));
        };
        signal.addEventListener('abort', stop, { once: true });
        return () => signal.removeEventListener('abort', stop);
      });
      const parent = child && {
        runId: child.parent.meta.runId,
        agentId: child.agentId,
        ...(child.tool && { tool: child.tool }),
        scope: child.scope,
      };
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
        yield* Effect.promise(() =>
          tracer.onRunStart({ ...meta, event: event.name, ...(parent && { parent }) }),
        );
        // Cancelled before it began (a slow `onRunStart`): nothing may follow a run's end.
        if (run.outcome()) yield* Deferred.succeed(delivered, false);
        // On its own: a slow transport may take the event after the run is over.
        else yield* Effect.forkIn(deliver, scope);
        yield* run.awaitConcluded;
        const ended = run.outcome() as RunOutcome;
        for (const stopListening of listening) stopListening();
        if (ended.status === 'failed') {
          const { logger } = internalsOf(plane);
          if (checked.isUnattended) logFailure(logger, meta, ended);
          else askers.failed(() => logFailure(logger, meta, ended, { isUnasked: true }));
        }
        yield* Effect.promise(() =>
          tracer.onRunEnd(meta, outcomeError(ended), { status: outcomeTraceStatus(ended) }),
        );
        // A tree of runs is flushed as one, by its outermost.
        if (!parent) yield* Effect.promise(() => tracer.flush());
      }).pipe(Effect.ensuring(Deferred.succeed(carriedOut, undefined)));

      const follow = (): RunHandle => {
        const { log } = recordRun(
          plane,
          run,
          { ...meta, ...principalMeta(principal), ...(parent && { parentRunId: parent.runId }) },
          { children: true },
        );
        const eventsOf = (
          only: ReadonlyArray<EventDef> | undefined,
          { children = false }: RunEventsOptions = {},
        ): AsyncIterable<Envelope> => {
          const names = only && new Set(only.map((def) => def.name));
          const accepts = (envelope: Envelope): boolean => {
            if (names && !names.has(envelope.name)) return false;
            if (envelope.meta.runId === runId && isRunEndEnvelope(envelope)) askers.asked();
            return true;
          };
          const onReader = () => {
            const letGo = askers.hold();
            // What follows the loop goes on first: it may ask.
            return () => setTimeout(letGo, 0);
          };
          return log.read(accepts, { children, onReader });
        };
        return {
          ...meta,
          outcome,
          cancel: () => runPromise(run.cancel('requested')),
          events: ((
            first?: ReadonlyArray<EventDef> | RunEventsOptions,
            second?: RunEventsOptions,
          ) =>
            first === undefined || 'length' in first
              ? eventsOf(first, second)
              : eventsOf(undefined, first)) as RunHandle['events'],
        };
      };

      return {
        meta,
        event,
        run,
        carryOut,
        carriedOut: Deferred.await(carriedOut),
        delivered: Deferred.await(delivered),
        outcome,
        answer: () => answer,
        follow,
        askers,
      };
    };

    const fork = (effect: Effect.Effect<void>): void => {
      runFork(FiberSet.run(running, effect));
    };

    const begin: BeginRun = (event, publish, settings) =>
      Effect.suspend(() => {
        const { runId, contextId, principalId } = event.meta;
        try {
          const { carryOut, delivered } = claim({
            meta: { runId, contextId },
            event,
            to: [],
            publish,
            principal:
              settings.principal ?? (principalId === undefined ? undefined : { id: principalId }),
            limits: settings.limits ?? {},
            timeouts: { ...own.timeouts, ...settings.timeouts },
            until: undefined,
            stops: [],
            tracer: settings.tracer ?? own.tracer,
            isUnattended: true,
          });
          fork(carryOut);
          return Effect.orDie(delivered);
        } catch (error) {
          if (!(error instanceof RunIdInUseError)) throw error;
          internalsOf(plane).logger.warn(`[m4trix] refused ${event.name}: ${error.message}`, {
            event: event.name,
            runId,
          });
          return Effect.succeed(false);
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
