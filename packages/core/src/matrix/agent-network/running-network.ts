import { Context, Deferred, Effect, Exit, FiberSet, Layer, Result, type Schema as S } from 'effect';
import * as Duration from 'effect/Duration';
import * as Scope from 'effect/Scope';
import type { EventEnvelope } from '../agent-builder.js';
import type { AnyContextFold, FoldReadStateOf } from '../context/context-fold.js';
import { createFoldReader } from '../context/fold-reader.js';
import {
  assertLayersProvided,
  type DependencyLayerDef,
  type LayerInstancesFromDeps,
} from '../dependency-layer.js';
import { expose } from '../io/expose.js';
import type {
  InteractiveProxyHandle,
  ProxyConsumer,
  SseProxyConsumer,
  SseProxyHandle,
} from '../io/proxy-consumer.js';
import { assertPrincipal, type Principal } from '../principal.js';
import { guardNetworkTracer, tracerFailureLogger } from '../tracing/network-tracer.js';
import type { AgentNetwork } from './agent-network.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import { channelAcceptsEvent } from './channel.js';
import type { Envelope } from './envelope.js';
import { createEventPlane, type EventPlane, type RunLimits, startAgents } from './event-plane.js';
import { type EventHistory, storeKeyOf } from './history.js';
import {
  acceptPublish,
  claimRun,
  closeToNewRuns,
  completeRunOn,
  inspectRun,
  internalsOf,
  isTransientEvent,
  listenToRun,
  runStreams,
  setRunLimits,
  trackRun,
} from './plane-internals.js';
import { type AwaitedEvents, type AwaitedResult, awaitedNames, awaitedResult } from './replies.js';
import {
  type ActingPrincipal,
  cancelRunningRuns,
  type ReplyTarget,
  replyToRun,
  type UnboundEvent,
} from './run-control.js';
import { NetworkStoppedError, RunEndedError, RunIdInUseError } from './run-errors.js';
import {
  DEFAULT_RUN_IDLE_TIMEOUT,
  DEFAULT_RUN_MAX_DURATION,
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
import { foldReadReporter } from './run-metrics.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;
type LayerDef = DependencyLayerDef<string, unknown, S.Constraint>;

/** The timeouts of a run (see `RunLimits`): of every run of an app, or of one. */
export type RunTimeoutOptions = {
  /**
   * Fails a run (`m4trix:run.failed`, kind `idle-timeout`) once nothing happens in it for this
   * long: no agent is at work and no event is published. Default `'60 seconds'`; `Infinity` for no
   * limit.
   */
  idleTimeout?: Duration.Input;
  /**
   * Fails a run (kind `max-duration`) that is still going after this long. Default
   * `'10 minutes'`; `Infinity` for no limit.
   */
  maxDuration?: Duration.Input;
};

/** Options of `network.start()`. The limits and timeouts hold for the app's runs. */
export type NetworkStartOptions<TDeps extends LayerDef = never> = ([TDeps] extends [never]
  ? { layers?: Record<string, never> }
  : {
      /** What the layers of `AgentNetwork.dependsOn(...)` are made of: `{ Db: Db.make({ … }) }`. */
      layers: LayerInstancesFromDeps<TDeps>;
    }) & {
  /**
   * How many events each agent's mailbox (per run) and each subscriber may have waiting before
   * publishers wait. Default 16.
   */
  capacity?: number;
} & RunTimeoutOptions &
  RunLimitOptions;

/** Options of `app.start()`. The limits and timeouts are this run's, over those of the app. */
export type StartRunOptions = {
  /** The conversation the run belongs to: agents read its history. Default: a new one. */
  contextId?: string;
  /** Default: a fresh id. Rejects with `RunIdInUseError` for the id of another run. */
  runId?: string;
  /** Who the run acts for (`ctx.principal`): its events and history are only theirs. */
  principal?: Principal;
  /** Aborting it cancels the run (`m4trix:run.cancelled`, reason `client-abort`). */
  signal?: AbortSignal;
} & RunTimeoutOptions &
  RunLimitOptions;

/** Options of `app.run()`: those of `app.start()`, and which event to wait for. */
export type RunUntilOptions<TUntil extends AwaitedEvents> = StartRunOptions & {
  /** The event that ends the run and answers the call; of a list, whichever comes first. */
  until: TUntil;
};

/** A run started with `app.start()`. */
export type RunHandle = {
  readonly runId: string;
  readonly contextId: string;
  /** Resolves with how the run ended, once it has. Never rejects: a failed run is an outcome. */
  outcome(): Promise<RunOutcome>;
  /** Stops the run (reason `requested`). `false` when it had already ended. */
  cancel(): Promise<boolean>;
  /**
   * The run's events, from its start event to its run-end event (`m4trix:run.*`), after which the
   * iteration ends. It starts from the beginning whenever and as often as it is called: durable
   * events are all there, of the transient ones (token deltas) the newest 1000. Reading slowly, or
   * not at all, never holds back the run. Payloads are values, as agents get them.
   */
  events(): AsyncIterable<Envelope>;
  /** Only the events of these definitions, typed: `for await (const e of run.events([Token]))`. */
  events<const E extends EventDef>(only: ReadonlyArray<E>): AsyncIterable<EventEnvelope<E>>;
};

/** Which conversation to read, and whose: without a `principal`, an anonymous one. */
export type ConversationScope = ActingPrincipal & { readonly contextId: string };

/** The history of a conversation read from outside its runs (`app.history`). */
export type ConversationHistory = Pick<EventHistory, 'context' | 'latest'>;

/** A started network (`await network.start()`). */
export type RunningNetwork<TDeps extends LayerDef = never> = {
  /**
   * Starts a run with `event`, published to the main channel, and resolves with a handle to follow
   * it once the event is stored.
   *
   * ```ts
   * const run = await app.start(Question.make({ text }), { contextId });
   * for await (const { payload } of run.events([Token])) process.stdout.write(payload.text);
   * const outcome = await run.outcome();
   * ```
   *
   * Rejects, starting nothing, with `NetworkStoppedError` after `stop()`, `RunIdInUseError`, and
   * `InvalidEventError` for an event that does not match its schema.
   */
  start(event: UnboundEvent, options?: StartRunOptions): Promise<RunHandle>;
  /**
   * Starts a run and resolves with its answer: the payload of the first `until` event, which also
   * ends the run. For a list of events, it resolves with the event, whose `name` says which it is.
   *
   * ```ts
   * const { text } = await app.run(Question.make({ text: 'Hi' }), { until: Answer });
   * ```
   *
   * Rejects with `RunEndedError` when the run ends without one, and like `start`.
   */
  run<const TUntil extends AwaitedEvents>(
    event: UnboundEvent,
    options: RunUntilOptions<TUntil>,
  ): Promise<AwaitedResult<TUntil>>;
  /**
   * Answers an agent's `ask` from outside: `to` is the `meta` of the event it asked with, as a
   * client got it over its stream. `event` is published into that run. Resolves `false` when the
   * run is not going on in this process or belongs to somebody else (never told apart); rejects,
   * publishing nothing, with `InvalidEventError` for an event that does not match its schema.
   *
   * ```ts
   * await app.reply(request.meta, ApprovalGiven.make({ approved: true }), { principal });
   * ```
   */
  reply(to: ReplyTarget, event: UnboundEvent, options?: ActingPrincipal): Promise<boolean>;
  /**
   * Stops a run that is still going, e.g. for a "Stop" button: its agents' `signal`s abort, and it
   * ends with `m4trix:run.cancelled`, reason `requested`. Finds every run of the network in this
   * process. Resolves `false` when there is none or it belongs to somebody else.
   */
  cancel(runId: string, options?: ActingPrincipal): Promise<boolean>;
  /**
   * Streams the app's runs to clients: like `network.expose`, with the agents, layers and timeouts
   * of this app. With `triggerEvents` or `onRequest` every request starts a run; without either, a
   * request reads what is published to its channel, whoever started it.
   */
  expose(consumer: SseProxyConsumer<TDeps>): SseProxyHandle;
  /** Exposes the app through a custom proxy, whose handle may not offer `cancel`. */
  expose(consumer: ProxyConsumer<TDeps>): InteractiveProxyHandle;
  /**
   * The durable events of a conversation, e.g. to show it again. With a `runId`, also those of
   * that run.
   *
   * ```ts
   * const { events } = await app.history({ contextId, principal }).context({ limit: 50 });
   * ```
   */
  history(scope: ConversationScope & { readonly runId: string }): EventHistory;
  history(scope: ConversationScope): ConversationHistory;
  /**
   * Reads a conversation through a fold, as an agent does with `folds.<name>()`: its state now,
   * read-only. Rejects for a run-scoped fold.
   */
  fold<F extends AnyContextFold>(fold: F, scope: ConversationScope): Promise<FoldReadStateOf<F>>;
  /**
   * Stops the network: it starts no new runs, gives those going on up to `drain` to end (default:
   * no time), cancels the rest (`m4trix:run.cancelled`, reason `shutdown`) and releases
   * everything, so a script can exit. Resolves when that is done. Calling it again returns the
   * same promise; a shorter `drain` then cuts the first one short.
   */
  stop(options?: { drain?: Duration.Input }): Promise<void>;
  /** The low-level event plane, for Effect code and custom proxies. */
  readonly plane: EventPlane;
};

/** What `expose()` needs of the app it exposes. */
export type AppHost = {
  readonly plane: EventPlane;
  /** The app's timeouts, for the runs of requests. */
  readonly timeouts: RunLimits;
  /** Throws `NetworkStoppedError` once the app starts no new runs. */
  readonly assertRunning: () => void;
};

/** How long `stop()` waits for traces and streams of runs that are over. */
const STOP_GRACE = Duration.seconds(5);

/** `duration` in milliseconds; throws for what is none. */
function millisOf(duration: Duration.Input, what: string): number {
  const millis = Duration.fromInput(duration).pipe((option) =>
    option._tag === 'Some' ? Duration.toMillis(option.value) : Number.NaN,
  );
  if (millis >= 0) return millis;
  throw new Error(`${what} must be a duration such as '30 seconds', got ${String(duration)}`);
}

/** The timeouts in `options` over `defaults`; throws for what is no duration. */
function resolveTimeouts(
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
const principalMeta = (principal: Principal | undefined): { principalId?: string } =>
  principal === undefined ? {} : { principalId: principal.id };

/**
 * @internal Starts `network`: its agents listen on one event plane until `app.stop()`. Checks the
 * options at once, throwing for bad ones.
 */
export function startNetwork<TDeps extends LayerDef>(
  network: AgentNetwork<TDeps>,
  options: NetworkStartOptions<TDeps> | undefined,
  where: string,
): Effect.Effect<RunningNetwork<TDeps>> {
  const layers = options?.layers as Record<string, unknown> | undefined;
  assertLayersProvided(network.getDependencyLayers(), layers);
  const limits = pickRunLimits(options, where);
  const timeouts = resolveTimeouts(
    options,
    { idleTimeout: DEFAULT_RUN_IDLE_TIMEOUT, maxDuration: DEFAULT_RUN_MAX_DURATION },
    where,
  );
  const anyNetwork = network as unknown as AgentNetwork;
  const logger = network.getLogger();
  const networkTracer = guardNetworkTracer(network.getNetworkTracer(), tracerFailureLogger(logger));

  return Effect.gen(function* () {
    // Everything of the app lives in it until `stop()` closes it.
    const scope = yield* Scope.make();
    const tracingLayer = network.getTracingLayer();
    const context = Context.merge(
      yield* Effect.context<never>(),
      tracingLayer ? yield* Layer.buildWithScope(tracingLayer, scope) : Context.empty(),
    );
    const plane = yield* createEventPlane({
      network: anyNetwork,
      capacity: options?.capacity,
      store: network.getStore(),
      networkTracer,
      limits,
    });
    yield* startAgents(anyNetwork, plane, { networkTracer, layers }).pipe(
      Scope.provide(scope),
      Effect.provideContext(context),
    );
    /** The app's runs, each until it is traced to its end. */
    const runs = yield* FiberSet.make<void, never>().pipe(Scope.provide(scope));
    const runPromise = Effect.runPromiseWith(context);
    const runFork = Effect.runForkWith(context);

    let stopped = false;
    const assertRunning = (): void => {
      if (stopped) throw new NetworkStoppedError();
    };

    /** `start` and `run`: with `until`, the first of those events completes the run. */
    const startRun = async (
      caller: string,
      event: UnboundEvent,
      startOptions: StartRunOptions = {},
      until?: ReadonlySet<string>,
    ): Promise<{ handle: RunHandle; answer: () => Envelope | undefined }> => {
      const { principal, signal } = startOptions;
      assertRunning();
      signal?.throwIfAborted();
      if (principal !== undefined) assertPrincipal(principal, caller);
      const runLimits = pickRunLimits(startOptions, caller);
      const runTimeouts = resolveTimeouts(startOptions, timeouts, caller);
      const meta = {
        runId: startOptions.runId ?? crypto.randomUUID(),
        contextId: startOptions.contextId ?? crypto.randomUUID(),
      };
      const { runId } = meta;
      const startId = crypto.randomUUID();
      if (isReservedEventName(event.name)) throw new ReservedEventNameError(event.name);
      const accepted = acceptPublish(plane, {
        name: event.name,
        meta: { ...meta, ...principalMeta(principal), eventId: startId },
        payload: event.payload,
      });
      if (Result.isFailure(accepted)) throw accepted.failure;
      const main = network.getMainChannel();
      if (!main || !channelAcceptsEvent(main, event.name)) {
        throw new Error(
          `${caller}: the main channel does not accept ${JSON.stringify(event.name)} ` +
            '(mainChannel.events([...]))',
        );
      }
      if (network.getRunRegistry().has(runId) || inspectRun(plane, runId)) {
        throw new RunIdInUseError(runId);
      }

      // A run from here on. Claimed in the same tick as checked: no other call gets its id.
      claimRun(plane, meta, principal);
      setRunLimits(plane, runId, runLimits);
      if (until) completeRunOn(plane, runId, { names: until, startId });
      const run = trackRun(plane, meta);
      const log = createRunLog((name) => isTransientEvent(plane, name));
      let answer: Envelope | undefined;
      let hasBegun!: () => void;
      const begun = new Promise<void>((resolve) => {
        hasBegun = resolve;
      });
      listenToRun(plane, runId, (envelope) => {
        log.add(envelope);
        if (envelope.meta.eventId === startId) hasBegun();
        else if (until?.has(envelope.name)) answer ??= envelope;
      });
      const outcome = async (): Promise<RunOutcome> => {
        await runPromise(run.awaitConcluded);
        return run.outcome() as RunOutcome;
      };
      const abort = (): void => {
        runFork(run.cancel('client-abort'));
      };
      signal?.addEventListener('abort', abort, { once: true });

      const carryOut = Effect.gen(function* () {
        yield* Effect.forkChild(plane.superviseRun(meta, runTimeouts));
        yield* Effect.promise(() => networkTracer.onRunStart(meta));
        // Cancelled before it began (a slow `onRunStart`): nothing may follow a run's end.
        if (!run.outcome()) {
          // On its own: a slow subscriber may take the event after the run is over.
          yield* Effect.forkIn(plane.publish(main.name, accepted.success), scope);
        }
        yield* run.awaitConcluded;
        const ended = run.outcome() as RunOutcome;
        // Already there, unless the store took too long to keep it.
        log.add(runEndEnvelope({ ...meta, ...principalMeta(principal) }, ended));
        signal?.removeEventListener('abort', abort);
        yield* Effect.promise(() =>
          networkTracer.onRunEnd(meta, outcomeError(ended), { status: outcomeTraceStatus(ended) }),
        );
        yield* Effect.promise(() => networkTracer.flush());
      });
      runFork(FiberSet.run(runs, carryOut));

      const handle: RunHandle = {
        ...meta,
        outcome,
        cancel: () => runPromise(run.cancel('requested')),
        events: (only?: ReadonlyArray<EventDef>) => {
          const names = only && new Set(only.map((def) => def.name));
          return log.read((envelope) => !names || names.has(envelope.name)) as AsyncIterable<never>;
        },
      };
      // Stored, or over before it could be (its store failed, it was cancelled at once).
      await Promise.race([begun, outcome()]);
      return { handle, answer: () => answer };
    };

    /** Resolved once the time to drain is up. */
    const drained = Deferred.makeUnsafe<void>();
    const shutdown = Effect.gen(function* () {
      const going = network.getRunRegistry().on(plane);
      const eachRun = (effect: (run: (typeof going)[number]['run']) => Effect.Effect<unknown>) =>
        Effect.forEach(going, ({ run }) => effect(run), {
          concurrency: 'unbounded',
          discard: true,
        });
      yield* eachRun((run) => run.awaitConcluded).pipe(Effect.raceFirst(Deferred.await(drained)));
      yield* eachRun((run) => Effect.andThen(run.cancel('shutdown'), run.awaitConcluded));
      // The runs are over: their traces and what streams still have to send follow.
      runStreams(plane).finish();
      yield* Effect.all([FiberSet.awaitEmpty(runs), runStreams(plane).awaitNone], {
        concurrency: 'unbounded',
        discard: true,
      }).pipe(Effect.timeoutOption(STOP_GRACE));
      yield* Scope.close(scope, Exit.void);
      yield* plane.shutdown;
    });
    let stopping: Promise<void> | undefined;
    const stop: RunningNetwork['stop'] = async ({ drain = 0 } = {}) => {
      const millis = millisOf(drain, 'app.stop: drain');
      stopped = true;
      closeToNewRuns(plane);
      const timeUp = Deferred.succeed(drained, undefined);
      if (millis === 0) runFork(timeUp);
      else if (Number.isFinite(millis)) {
        runFork(Effect.forkIn(Effect.delay(timeUp, Duration.millis(millis)), scope));
      }
      stopping ??= runPromise(shutdown);
      return stopping;
    };

    const historyOf = (scope: ConversationScope & { runId?: string }, caller: string) => {
      const { contextId, runId = '', principal } = scope;
      if (principal !== undefined) assertPrincipal(principal, caller);
      return plane.history({ runId, contextId, ...principalMeta(principal) });
    };
    const host: AppHost = { plane, timeouts, assertRunning };

    const app: RunningNetwork<TDeps> = {
      start: async (event, startOptions) =>
        (await startRun('app.start', event, startOptions)).handle,
      run: async (event, { until, ...startOptions }) => {
        const names = awaitedNames(until, 'app.run');
        const { handle, answer } = await startRun('app.run', event, startOptions, names);
        const outcome = await handle.outcome();
        const found = answer();
        if (!found) throw new RunEndedError(handle.runId, outcome, names);
        return awaitedResult(until, found) as AwaitedResult<typeof until>;
      },
      reply: (to, event, replyOptions) => replyToRun(anyNetwork, to, event, replyOptions),
      cancel: (runId, cancelOptions) => cancelRunningRuns(anyNetwork, runId, cancelOptions),
      expose: (consumer: ProxyConsumer<TDeps>) => expose(network, consumer, host) as SseProxyHandle,
      history: (scope: ConversationScope & { runId?: string }) => {
        const history = historyOf(scope, 'app.history');
        const { context: readContext, latest } = history;
        // Without a run there is no `run()` to read.
        return (
          scope.runId === undefined ? { context: readContext, latest } : history
        ) as EventHistory;
      },
      fold: async (fold, scope) => {
        const history = historyOf(scope, 'app.fold');
        if (fold.scope === 'run') {
          throw new Error(
            `app.fold: the fold ${JSON.stringify(fold.name)} is run-scoped (scope: 'run'), so it ` +
              'has no state outside a run',
          );
        }
        const { foldCache, reportSkip, metric } = internalsOf(plane);
        const read = createFoldReader({
          history,
          cache: {
            cache: foldCache,
            scope: {
              ...storeKeyOf({ contextId: scope.contextId, ...principalMeta(scope.principal) }),
              runId: '',
            },
            runActive: () => false,
          },
          onSkip: reportSkip,
          onRead: foldReadReporter(metric),
        });
        return (await read(fold)) as FoldReadStateOf<typeof fold>;
      },
      stop,
      plane,
    };
    return app;
  });
}
