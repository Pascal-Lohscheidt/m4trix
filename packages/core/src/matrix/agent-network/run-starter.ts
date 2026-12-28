import { Effect, FiberSet, Result, type Schema as S, type Scope } from 'effect';
import * as Duration from 'effect/Duration';
import { assertPrincipal, type Principal } from '../principal.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import type { AgentNetwork } from './agent-network.js';
import type { AgentNetworkEventDef, EventMeta } from './agent-network-event.js';
import { type ConfiguredChannel, channelAcceptsEvent } from './channel.js';
import type { ChildRun } from './child-runs.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane, RunLimits } from './event-plane.js';
import {
  acceptPublish,
  claimRun,
  completeRunOn,
  inspectRun,
  internalsOf,
  isTransientEvent,
  listenToRun,
  setRunLimits,
  type TrackedRun,
  trackRun,
} from './plane-internals.js';
import { type AwaitedEvents, type AwaitedResult, awaitedNames, awaitedResult } from './replies.js';
import type { UnboundEvent } from './run-control.js';
import { NoListenerError, RunEndedError, RunIdInUseError } from './run-errors.js';
import {
  isReservedEventName,
  outcomeError,
  outcomeTraceStatus,
  pickRunLimits,
  ReservedEventNameError,
  type RunLimitOptions,
  type RunOutcome,
  runEndEnvelope,
} from './run-lifecycle.js';
import { createRunLog } from './run-log.js';
import type {
  RunEventsOptions,
  RunHandle,
  RunTimeoutOptions,
  StartRunOptions,
} from './run-options.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

type StartRequest = {
  /** Who starts the run, for messages: `app.start`. */
  readonly caller: string;
  readonly event: UnboundEvent;
  readonly options: StartRunOptions | undefined;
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
  readonly publish: Effect.Effect<unknown, unknown>;
  readonly principal: Principal | undefined;
  readonly limits: RunLimitOptions;
  readonly timeouts: RunLimits;
  readonly until: AwaitedEvents | undefined;
  /** What cancels it, and with which reason. */
  readonly stops: ReadonlyArray<readonly [AbortSignal, 'client-abort' | 'parent-ended']>;
};

/** A run that has its id: from here on it ends, one way or the other. */
export type ClaimedRun = {
  readonly meta: RunMeta;
  readonly run: TrackedRun;
  /** Publishes the start event, and takes the run through to its end, traced. */
  readonly carryOut: Effect.Effect<void>;
  /** Resolves once the start event is stored, or the run was over before it could be. */
  readonly begun: () => Promise<unknown>;
  readonly outcome: () => Promise<RunOutcome>;
  /** The event it was to run `until`, once that came. */
  readonly answer: () => Envelope | undefined;
  /** Records its events from now on, for the handle. */
  readonly follow: () => RunHandle;
};

/** Starts the runs of a plane: those of the app, and those its agents begin. */
export type RunStarter = {
  /** Throws for anything it cannot start a run with. */
  readonly check: (request: StartRequest) => CheckedRun;
  /** Makes it a run, begun in another one with `child`. Throws `RunIdInUseError`. */
  readonly claim: (checked: CheckedRun, child?: ChildRun) => ClaimedRun;
  /** Runs `effect` until it is done or the agents of the plane are stopped. */
  readonly fork: (effect: Effect.Effect<void>) => void;
  /** Succeeds once nothing it was given to run is going on. */
  readonly awaitIdle: Effect.Effect<void>;
};

/** `duration` in milliseconds; throws for what is none. */
export function millisOf(duration: Duration.Input, what: string): number {
  const millis = Duration.fromInput(duration).pipe((option) =>
    option._tag === 'Some' ? Duration.toMillis(option.value) : Number.NaN,
  );
  if (millis >= 0) return millis;
  throw new Error(`${what} must be a duration such as '30 seconds', got ${String(duration)}`);
}

/** The timeouts in `options` over `defaults`; throws for what is no duration. */
export function resolveTimeouts(
  options: RunTimeoutOptions | undefined,
  defaults: RunLimits,
  where: string,
): RunLimits {
  const { idleTimeout = defaults.idleTimeout, maxDuration = defaults.maxDuration } = options ?? {};
  millisOf(idleTimeout, `${where}: idleTimeout`);
  millisOf(maxDuration, `${where}: maxDuration`);
  return { idleTimeout, maxDuration };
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

/** What may start a run: the events agents listen to on the main channel. */
function startEventsOf(
  network: AgentNetwork,
  main: ConfiguredChannel | undefined,
): (name: string) => boolean {
  const names = new Set<string>();
  for (const { agent, subscribedTo } of network.getAgentRegistrations().values()) {
    if (!subscribedTo.some((channel) => channel.name === main?.name)) continue;
    const listensTo = agent.getListensTo?.() ?? [];
    // Without `.listensTo(...)` it gets every event.
    if (listensTo.length === 0) return () => true;
    for (const name of listensTo) names.add(name);
  }
  return (name) => names.has(name);
}

/** The starter of `plane`, for as long as the current scope lives. */
export const createRunStarter = (options: {
  readonly network: AgentNetwork;
  readonly plane: EventPlane;
  /** Of runs that are started without their own. */
  readonly timeouts: RunLimits;
  readonly tracer: NetworkTracer;
}): Effect.Effect<RunStarter, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { network, plane, timeouts, tracer } = options;
    const main = network.getMainChannel();
    const canStart = startEventsOf(network, main);
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(context);
    const runFork = Effect.runForkWith(context);
    const running = yield* FiberSet.make<void, never>();

    const check = ({ caller, event, options = {}, begunBy }: StartRequest): CheckedRun => {
      const { principal, signal, until } = options;
      signal?.throwIfAborted();
      begunBy?.within?.throwIfAborted();
      // That of a run it is begun in was checked when that was started.
      if (principal !== undefined && !begunBy) assertPrincipal(principal, caller);
      if (until !== undefined) awaitedNames(until, caller);
      const limits = pickRunLimits(options, caller);
      const ownTimeouts = resolveTimeouts(options, timeouts, caller);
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
      if (!main || !channelAcceptsEvent(main, event.name)) {
        throw new Error(
          `${caller}: the main channel does not accept ${JSON.stringify(event.name)} ` +
            '(mainChannel.events([...]))',
        );
      }
      if (!canStart(event.name)) throw new NoListenerError(event.name);
      return {
        meta,
        event: start,
        publish: begunBy
          ? internalsOf(plane).publishFromRun([main], start, () => {})
          : plane.publish(main.name, start),
        principal,
        limits,
        timeouts: ownTimeouts,
        until,
        stops: [
          ...(signal ? [[signal, 'client-abort'] as const] : []),
          ...(begunBy?.within ? [[begunBy.within, 'parent-ended'] as const] : []),
        ],
      };
    };

    const claim = (checked: CheckedRun, child?: ChildRun): ClaimedRun => {
      const { meta, event, principal, until, stops } = checked;
      const { runId } = meta;
      for (const [signal] of stops) signal.throwIfAborted();
      if (network.getRunRegistry().has(runId) || inspectRun(plane, runId)) {
        throw new RunIdInUseError(runId);
      }

      // A run from here on. Claimed in the same tick as checked: no other call gets its id.
      claimRun(plane, meta, principal, child);
      setRunLimits(plane, runId, checked.limits);
      const startId = event.meta.eventId as string;
      const names = until && awaitedNames(until, 'until');
      if (until && names) {
        internalsOf(plane).expectEvents(until);
        completeRunOn(plane, runId, { names, startId });
      }
      const run = trackRun(plane, meta);
      let answer: Envelope | undefined;
      let hasBegun!: () => void;
      const stored = new Promise<void>((resolve) => {
        hasBegun = resolve;
      });
      listenToRun(plane, runId, (envelope) => {
        if (envelope.meta.eventId === startId) hasBegun();
        else if (names?.has(envelope.name)) answer ??= envelope;
      });
      const outcome = async (): Promise<RunOutcome> => {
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
        scope: child.scope,
      };
      let onEnd = (_outcome: RunOutcome): void => {};

      const carryOut = Effect.gen(function* () {
        yield* Effect.forkChild(plane.superviseRun(meta, checked.timeouts));
        yield* Effect.promise(() => tracer.onRunStart(parent ? { ...meta, parent } : meta));
        // Cancelled before it began (a slow `onRunStart`): nothing may follow a run's end.
        if (!run.outcome()) {
          // On its own: a slow subscriber may take the event after the run is over.
          yield* Effect.forkIn(checked.publish, scope);
        }
        yield* run.awaitConcluded;
        const ended = run.outcome() as RunOutcome;
        onEnd(ended);
        for (const stopListening of listening) stopListening();
        yield* Effect.promise(() =>
          tracer.onRunEnd(meta, outcomeError(ended), { status: outcomeTraceStatus(ended) }),
        );
        // A tree of runs is flushed as one, by its outermost.
        if (!parent) yield* Effect.promise(() => tracer.flush());
      });

      const follow = (): RunHandle => {
        const log = createRunLog(runId, (name) => isTransientEvent(plane, name));
        listenToRun(plane, runId, log.add, { children: true });
        // Already there, unless the store took too long to keep it.
        onEnd = (ended) =>
          log.add(
            runEndEnvelope(
              {
                ...meta,
                ...principalMeta(principal),
                ...(parent && { parentRunId: parent.runId }),
              },
              ended,
            ),
          );
        const eventsOf = (
          only: ReadonlyArray<EventDef> | undefined,
          { children = false }: RunEventsOptions = {},
        ): AsyncIterable<Envelope> => {
          const names = only && new Set(only.map((def) => def.name));
          return log.read((envelope) => !names || names.has(envelope.name), { children });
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
        run,
        carryOut,
        begun: () => Promise.race([stored, outcome()]),
        outcome,
        answer: () => answer,
        follow,
      };
    };

    return {
      check,
      claim,
      fork: (effect) => {
        runFork(FiberSet.run(running, effect));
      },
      awaitIdle: FiberSet.awaitEmpty(running),
    };
  });
