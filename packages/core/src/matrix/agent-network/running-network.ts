import { Context, Deferred, Effect, Exit, Layer, Option, type Schema as S } from 'effect';
import * as Duration from 'effect/Duration';
import * as Scope from 'effect/Scope';
import type { EventEnvelope } from '../agent-builder.js';
import type { AnyContextFold, FoldReadStateOf } from '../context/context-fold.js';
import { createFoldReader } from '../context/fold-reader.js';
import {
  assertLayersProvided,
  type DependencyLayerDef,
  holdLayers,
  type LayerInstancesFromDeps,
} from '../dependency-layer.js';
import { millisOf } from '../duration.js';
import { expose } from '../io/expose.js';
import type {
  InteractiveProxyHandle,
  ProxyConsumer,
  SseProxyConsumer,
  SseProxyHandle,
} from '../io/proxy-consumer.js';
import { assertPrincipal } from '../principal.js';
import { guardNetworkTracer, tracerFailureLogger } from '../tracing/network-tracer.js';
import type { AgentNetwork } from './agent-network.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import {
  type ConversationScope,
  eventsOfConversations,
  type FollowOptions,
} from './conversation-events.js';
import { deleteConversation } from './delete-conversation.js';
import type { Envelope } from './envelope.js';
import { createEventPlane, type EventPlane, startAgents } from './event-plane.js';
import { assertContextId } from './given-ids.js';
import { handOverRuns, warnOfUnanswered } from './hand-over-runs.js';
import { type EventHistory, storeKeyOf } from './history.js';
import { assertOpen, closeToNewRuns, internalsOf, runStreams } from './plane-internals.js';
import { createRecovery, pickRecovery, type RecoveryOptions } from './recovery.js';
import type { AwaitedEvents, AwaitedResult } from './replies.js';
import { answerOf } from './run-answers.js';
import {
  type ActingPrincipal,
  cancelRunningRun,
  type ReplyTarget,
  replyToRun,
  type UnboundEvent,
} from './run-control.js';
import { pickRunLimits, type RunLimitOptions } from './run-lifecycle.js';
import { foldReadReporter } from './run-metrics.js';
import type { RunHandle, RunTimeouts, RunUntilOptions, StartRunOptions } from './run-options.js';
import { type ClaimedRun, pickTimeouts, principalMeta } from './run-starter.js';
import { startOnce } from './start-once.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { StoreTimeoutError } from './stores/bounded-store.js';

type LayerDef = DependencyLayerDef<string, unknown, S.Constraint>;
type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Options of `network.start()`. The limits and timeouts hold for the app's runs. */
export type NetworkStartOptions<TDeps extends LayerDef = never> = ([TDeps] extends [never]
  ? { layers?: Record<string, never> }
  : {
      /** What the layers of `AgentNetwork.dependsOn(...)` are made of: `{ Db: Db.make({ … }) }`. */
      layers: LayerInstancesFromDeps<TDeps>;
    }) & {
  /**
   * How many events each agent's mailbox (per run) may have waiting before who publishes from
   * outside waits. Default 16. It says nothing about who reads events (`plane.subscribe`, a
   * stream): readers hold back nobody.
   */
  mailboxCapacity?: number;
  /**
   * Carries on the runs of a process that is gone: it crashed, was killed, or was silent for longer
   * than its `lease` (see `AgentNetwork.setup`). On by default, in every app whose store other
   * processes share. An agent that had not finished handles its event again: see
   * `AgentBuilder.afterCrash` and `ctx.once` for what must not happen twice. `false`: this app takes
   * none over, and leaves none to others when it stops (see `RunningNetwork.stop`). A run that is in
   * its way it ends as failed, with the kind `abandoned`.
   *
   * ```ts
   * const app = await network.start({
   *   recovery: {
   *     keep: ({ userId }) => ({ userId }),
   *     principal: async (id, { kept }) => ({ id, ...(await loadUser(kept?.userId)) }),
   *   },
   * });
   * ```
   */
  recovery?: false | RecoveryOptions;
} & RunTimeouts &
  RunLimitOptions;

/** The history of a conversation read from outside its runs (`app.history`). */
export type ConversationHistory = Pick<EventHistory, 'context' | 'latest'>;

/** A started network (`await network.start()`). */
export type RunningNetwork<TDeps extends LayerDef = never> = {
  /**
   * Starts a run with `event`, published to the main channel, and resolves with a handle to follow
   * it once the event is stored, or as soon as the run has to wait for another one in its
   * conversation (see `whenBusy`). With `whenBusy: 'steer'` it resolves once a run has the event: that
   * can take as long as an agent is at work.
   *
   * ```ts
   * const run = await app.start(Question.make({ text }), { contextId });
   * for await (const { payload } of run.events([Token])) process.stdout.write(payload.text);
   * const outcome = await run.outcome();
   * ```
   *
   * Rejects, starting nothing, with `NetworkStoppedError` after `stop()`, `RunIdInUseError`,
   * `ConversationBusyError` when `whenBusy` says so, `NoListenerError`, `InvalidEventError` for an
   * event that does not match its schema, and `NonJsonPayloadError` for one that does but cannot be
   * stored.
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
   * With `whenBusy: 'steer'` it is the first one after the event in the run that has it, which goes on
   * then. Unless an agent that is at work takes the event, it waits there until nothing else goes on:
   * so this is not the answer to something else.
   *
   * Rejects with `RunEndedError` when the run ends without one, and like `start`. In an agent, use
   * `ctx.run`: `app.run` in the conversation of the agent's own run would wait for that run, and that
   * for it, until its `maxDuration`.
   */
  run<const TUntil extends AwaitedEvents>(
    event: UnboundEvent,
    options: RunUntilOptions<TUntil>,
  ): Promise<AwaitedResult<TUntil>>;
  /**
   * Answers an agent's `ask` from outside: `to` is the `meta` of the event it asked with, as a
   * client got it over its stream. Resolves `true` when an `ask` that still waited took `event` as
   * its answer; it is published into that run like any other then. Else `false`, and nothing is
   * published: the ask has its answer or was given up, the run is over or belongs to somebody else,
   * or `to` is no such `meta` (never told apart). Rejects, publishing nothing, with
   * `InvalidEventError` for an event that does not match its schema.
   *
   * ```ts
   * await app.reply(request.meta, ApprovalGiven.make({ approved: true }), { principal });
   * ```
   *
   * With a store that several processes share, the run may go on in another one: that gets the answer
   * within two seconds. When it says nothing for six seconds, `reply` resolves with `false`, and the
   * answer is not taken later either: send it again. After a `true` the run can still end before the
   * answer is stored, when it is stopped or its process dies in that moment. A payload with a secret
   * (`S.Redacted`) is refused then, as the store would keep it. Rejects when the store does not answer.
   */
  reply(to: ReplyTarget, event: UnboundEvent, options?: ActingPrincipal): Promise<boolean>;
  /**
   * Stops a run that is still going or waits for its turn, e.g. for a "Stop" button: its agents'
   * `signal`s abort, they finish (see `AgentRunControls.signal`), and it ends with
   * `m4trix:run.cancelled`, reason `requested`. Resolves `true` once it is over. Resolves `false`
   * when there is no such run, when it is being stopped already, or belongs to somebody else. An event
   * that steers (`whenBusy`) is stopped by its own `runId` while it waits; once a run has taken it, by
   * the id of that run.
   *
   * With a store that several processes share, the run may go on in another one: that gets the request
   * within two seconds. When it says nothing for six seconds, `cancel` resolves with `true`: the store
   * has the request, and the run ends as soon as somebody has read it. Rejects when the store does not
   * take it.
   */
  cancel(runId: string, options?: ActingPrincipal): Promise<boolean>;
  /**
   * Deletes a conversation, and those that belong to it: of its child runs, detached ones too. All
   * that goes on in them or waits there is cancelled before (reason `deleted`), and no agent is told
   * of that. A child run that was given a `contextId` keeps its history.
   *
   * ```ts
   * await app.deleteConversation({ contextId, principal });
   * ```
   *
   * What another process has at work there ends the same way with its next durable event, when the
   * store has `runs` (see `AgentNetworkStore`). What waits there in another process begins in its turn.
   *
   * Rejects, stopping nothing, when the store has no `deleteContext`, and with the error of the store
   * when that fails: call it again then.
   *
   * A network keeps no list of the conversations of a user. To delete all of them, take the ids from
   * your own database, or delete the rows of the user in Postgres (see the guide of that store).
   */
  deleteConversation(scope: ConversationScope): Promise<void>;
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
   * The events of a conversation from now on, across all its runs, whoever starts them: every durable
   * one once, in the order of the store, and transient ones while you read. With `after`, it begins
   * after that event instead; `{ after: { contextId } }` is the beginning of the conversation. It goes
   * on until you stop reading or the app stops. Payloads are values, as agents get them.
   *
   * ```ts
   * for await (const { payload } of app.events({ contextId, principal }, { events: [Answer] })) {
   *   await notify(payload.text);
   * }
   * ```
   *
   * To miss nothing between two readers, go on after the last stored event you had:
   * `{ after: event.meta }`. A transient one, such as a token, is never stored: the conversation does
   * not have it. Reading rejects with `PositionNotFoundError` for an event that the conversation does
   * not have, or does not have any more: it was deleted or it expired, also while you read. It rejects
   * with the error of the store when that fails several times in a row.
   *
   * Whoever does not read, or reads slowly, holds back nobody: later it gets what the store has. Of
   * the transient events it gets those that are among the newest 1000 events. While it is read, the
   * runs in the conversation have a reader, so none is cancelled for want of one (see
   * `reconnectWindow` of `registerSSEStream`).
   *
   * With a store that several processes share, it has the runs of all of them. What another process
   * stores comes one or two seconds later, and transient events stay in their process. That takes one
   * query a second for all conversations that are followed in a process, and a read of each one in
   * which something is new.
   *
   * A run that waits for its turn (see `whenBusy`) is there as `m4trix:run.queued`. That is not stored,
   * and neither is the end of a run that is stopped while it waits: they are nothing to go on `after`.
   * The `meta.causationId` of `m4trix:run.queued` is the `eventId` of the event that waits. With
   * `'steer'` that event may come in another run.
   */
  events<const E extends EventDef>(
    scope: ConversationScope,
    options: FollowOptions & {
      /** Only the events of these definitions, typed. */
      readonly events: ReadonlyArray<E>;
    },
  ): AsyncIterable<EventEnvelope<E>>;
  events(scope: ConversationScope, options?: FollowOptions): AsyncIterable<Envelope>;
  /**
   * Reads a conversation through a fold, as an agent does with `folds.<name>()`: its state now,
   * read-only. Rejects for a run-scoped fold.
   */
  fold<F extends AnyContextFold>(fold: F, scope: ConversationScope): Promise<FoldReadStateOf<F>>;
  /**
   * Stops the network: it starts no new runs, cancels those that wait for their turn (an event that
   * steers a run of another process waits on there), gives those going on up to `drain` to end
   * (default: no time), and releases everything, so a script can exit.
   *
   * What becomes of the runs that go on after that depends on who else could carry them on:
   *
   * - **Other processes share the store,** and this app takes part in `recovery`: they are handed
   *   over. The `signal`s of their agents abort, what these have emitted is stored, and the next
   *   process goes on with them at once. `app.run` and `outcome()` reject here with a
   *   `NetworkStoppedError` whose `goesOnElsewhere` is `true`. This takes 10 seconds at most, also
   *   when an agent does not heed its `signal`, or when the store does not answer.
   * - **Else** they are cancelled (`m4trix:run.cancelled`, reason `shutdown`).
   *
   * Then it closes the layers that were made with `close` (see `DependencyLayer`), for 5 seconds at
   * most.
   *
   * Resolves when all is done. Calling it again returns the same promise; a shorter `drain` then cuts
   * the first one short.
   */
  stop(options?: { drain?: Duration.Input }): Promise<void>;
  /** The low-level event plane, for Effect code and custom proxies. */
  readonly plane: EventPlane;
};

/**
 * How long `stop()` waits for traces and streams of runs that are over, and then for the store to
 * learn of the end of those that it does not know of yet.
 */
const STOP_GRACE = Duration.seconds(5);

/**
 * Rejects when the store cannot work the way it is, such as one without its tables. One that does
 * not answer now may do so once a run needs it.
 */
async function assertStoreWorks(store: AgentNetworkStore): Promise<void> {
  try {
    await store.check?.();
  } catch (error) {
    if (!(error instanceof StoreTimeoutError)) throw error;
  }
}

/**
 * Starts `network`: its agents listen on one event plane until `app.stop()`. Checks the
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
  const timeouts = pickTimeouts(options, where);
  const recovering = pickRecovery(options?.recovery, where);
  const anyNetwork = network as unknown as AgentNetwork;
  const logger = network.getLogger();
  const networkTracer = guardNetworkTracer(network.getNetworkTracer(), tracerFailureLogger(logger));

  return Effect.gen(function* () {
    const store = network.getBoundedStore();
    yield* Effect.promise(() => assertStoreWorks(store));
    // Everything of the app lives in it until `stop()` closes it.
    const scope = yield* Scope.make();
    const tracingLayer = network.getTracingLayer();
    const context = Context.merge(
      yield* Effect.context<never>(),
      tracingLayer ? yield* Layer.buildWithScope(tracingLayer, scope) : Context.empty(),
    );
    const ownership = anyNetwork.getRunPlaces().createOwnership();
    const plane = yield* createEventPlane({
      network: anyNetwork,
      capacity: options?.mailboxCapacity,
      store,
      networkTracer,
      limits,
      isApp: true,
      ownership,
    });
    const starter = yield* startAgents(anyNetwork, plane, {
      ...{ networkTracer, layers, timeouts },
      ...(recovering && { principalOf: recovering.principal, keep: recovering.keep }),
    }).pipe(Scope.provide(scope), Effect.provideContext(context));
    const { runs } = store;
    const recovery =
      recovering && runs?.durable
        ? createRecovery({
            ...{ network: anyNetwork, plane, starter, ownership, store },
            ledger: runs,
            settings: recovering,
          })
        : undefined;
    recovery?.begin();
    const runPromise = Effect.runPromiseWith(context);
    const runFork = Effect.runForkWith(context);

    /** Starts a run with what `use` makes of it before anything happened in it (see `startOnce`). */
    const startRun = <A>(
      caller: string,
      event: UnboundEvent,
      runOptions: StartRunOptions | undefined,
      use: (claimed: ClaimedRun) => A,
    ) => {
      // First of all: a stopped app checks nothing any more.
      assertOpen(plane);
      const checked = starter.check({ caller, event, options: runOptions });
      return startOnce({ network: anyNetwork, plane, starter }, checked, use);
    };

    /** Resolved once the time to drain is up. */
    const drained = Deferred.makeUnsafe<void>();
    const handover =
      recovery &&
      handOverRuns({
        ...{ registry: network.getRunRegistry(), plane, starter, ownership, recovery, logger },
        scope,
        drained: Deferred.await(drained),
      });
    const cancelRuns = Effect.gen(function* () {
      // The runs begun in others end with those.
      const going = network
        .getRunRegistry()
        .on(plane)
        .filter(({ isChild }) => !isChild);
      const eachRun = (effect: (run: (typeof going)[number]['run']) => Effect.Effect<unknown>) =>
        Effect.forEach(going, ({ run }) => effect(run), {
          concurrency: 'unbounded',
          discard: true,
        });
      // The report of a detached run may still get to a run that goes on.
      const waiting = going.filter(({ place }) => place?.isWaiting() && !place.isReport);
      yield* Effect.forEach(waiting, ({ run }) => run.refuse, {
        concurrency: 'unbounded',
        discard: true,
      });
      yield* eachRun((run) => run.awaitConcluded).pipe(Effect.raceFirst(Deferred.await(drained)));
      yield* eachRun((run) => Effect.andThen(run.cancel('shutdown'), run.awaitConcluded));
      // The runs are over: their traces and what streams still have to send follow.
      runStreams(plane).finish();
      yield* Effect.all([starter.awaitIdle, runStreams(plane).awaitNone], {
        concurrency: 'unbounded',
        discard: true,
      }).pipe(Effect.timeoutOption(STOP_GRACE));
      warnOfUnanswered(network.getRunRegistry().on(plane), logger);
      yield* Scope.close(scope, Exit.void);
      yield* plane.shutdown;
      yield* Effect.promise(ownership.stop).pipe(Effect.timeoutOption(STOP_GRACE));
    });
    const giveUpLayers = holdLayers(network.getDependencyLayers(), layers, (layer, error) =>
      logger.error(`[m4trix] could not close the layer "${layer}"`, error),
    );
    // Last of all: what agents, tools and the store used until then.
    const closeLayers = Effect.flatMap(
      Effect.timeoutOption(Effect.promise(giveUpLayers), STOP_GRACE),
      (closed) =>
        Effect.sync(() => {
          if (Option.isNone(closed)) {
            logger.warn('[m4trix] stopped before all layers were closed: that takes too long');
          }
        }),
    );
    let stopping: Promise<void> | undefined;
    const stop: RunningNetwork['stop'] = async ({ drain = 0 } = {}) => {
      const millis = millisOf(drain, 'app.stop: drain');
      closeToNewRuns(plane, { handsOver: recovery !== undefined });
      recovery?.stop();
      const timeUp = Deferred.succeed(drained, undefined);
      if (millis === 0) runFork(timeUp);
      else if (Number.isFinite(millis)) {
        runFork(Effect.forkIn(Effect.delay(timeUp, Duration.millis(millis)), scope));
      }
      stopping ??= runPromise(Effect.ensuring(handover ?? cancelRuns, closeLayers));
      return stopping;
    };

    const historyOf = (scope: ConversationScope & { runId?: string }, caller: string) => {
      const { contextId, runId = '', principal } = scope;
      assertContextId(contextId, caller);
      if (principal !== undefined) assertPrincipal(principal, caller);
      return plane.history({ runId, contextId, ...principalMeta(principal) });
    };

    const app: RunningNetwork<TDeps> = {
      start: async (event, startOptions) => {
        const run = await startRun('app.start', event, startOptions, (claimed) => claimed.follow());
        return runPromise('started' in run ? run.started : run.first.follow());
      },
      run: async (event, runOptions) => {
        const { until, signal } = runOptions;
        const run = await startRun('app.run', event, runOptions, (claimed) => {
          const answer = answerOf(claimed, until, 'app.run', signal);
          // When it is refused, the start says so.
          answer.catch(() => {});
          return answer;
        });
        return 'started' in run ? run.started : answerOf(run.first, until, 'app.run', signal);
      },
      reply: (to, event, replyOptions) => replyToRun(anyNetwork, to, event, replyOptions, plane),
      cancel: (runId, cancelOptions) => cancelRunningRun(anyNetwork, runId, cancelOptions, plane),
      deleteConversation: (scope) => deleteConversation(anyNetwork, scope),
      expose: (consumer: ProxyConsumer<TDeps>) =>
        expose(network, consumer, { plane, starter }) as SseProxyHandle,
      history: (scope: ConversationScope & { runId?: string }) => {
        const history = historyOf(scope, 'app.history');
        const { context: readContext, latest } = history;
        // Without a run there is no `run()` to read.
        return (
          scope.runId === undefined ? { context: readContext, latest } : history
        ) as EventHistory;
      },
      events: eventsOfConversations(anyNetwork, plane),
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
