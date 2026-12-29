import type { Schema as S } from 'effect';
import type * as Duration from 'effect/Duration';
import type { EventEnvelope } from '../agent-builder.js';
import type { Principal } from '../principal.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import type { AwaitedEvents, AwaitedResult } from './replies.js';
import type { RunLimitOptions, RunOutcome } from './run-lifecycle.js';
import type { WhenBusy } from './when-busy.js';

/** Starting a run and following it: what the app and the agents in it have in common. */

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/**
 * When a run ends that no agent and no event ends: of every run of an app, of an exposed one, or of
 * one.
 *
 * Nothing is left to do in a run once its start event and all emits are delivered, no agent works on
 * one or waits for an `ask`, and the runs begun in it are over. What an agent does after its logic
 * has returned does not count: let it wait for that.
 */
export type RunTimeouts = {
  /**
   * How long a run stays open for events from outside when nothing is left to do in it. After that
   * a run that waits for an event to end it (`endsOn`, `until`) fails (`m4trix:run.failed`, kind
   * `idle-timeout`); any other is complete (`m4trix:run.completed`, reason `settled`). Default: 60
   * seconds for the former; the latter is complete at once. `Infinity` for no limit.
   *
   * A run that only tells that a detached run is over (`ChildRunEnded`) is complete at once in any
   * case: nobody waits for an answer there.
   *
   * Events from outside are meant for the outermost run: one begun in it (`ctx.start`) that waits
   * for no event only stays open when it is given an `idleTimeout` of its own.
   */
  idleTimeout?: Duration.Input;
  /**
   * Fails a run (kind `max-duration`) that is still going after this long, whatever it does.
   * Default `'10 minutes'`; `Infinity` for no limit.
   */
  maxDuration?: Duration.Input;
};

/** Options of `app.start()`. The limits and timeouts are this run's, over those of the app. */
export type StartRunOptions = {
  /**
   * The event that completes the run, as `endsOn` does for every run of a network; of a list,
   * whichever comes first. Without it (and `endsOn`) the run is complete when an agent calls
   * `complete()`, or once nothing is left to do in it (see `RunTimeouts`).
   */
  until?: AwaitedEvents;
  /**
   * The conversation the run belongs to: agents read its history. One run goes on in it at a time
   * (see `whenBusy`). Default: a new one.
   */
  contextId?: string;
  /**
   * What to do while another run goes on in the conversation (see `WhenBusy`). Default: as set up
   * for the network, `'queue'` without that: it waits its turn.
   *
   * With `'steer'` all other options are for a run that starts with the event. When a run that goes
   * on takes it, that keeps its own limits and timeouts, and no `signal` or `until` of this call ends
   * it.
   */
  whenBusy?: WhenBusy;
  /**
   * Default: a fresh id. Rejects with `RunIdInUseError` for the id of another run. Like a `contextId`
   * it has 1 to 255 characters.
   */
  runId?: string;
  /**
   * Names this start, so that it may come twice: a request that is sent again, a webhook. The second
   * start with the same key starts nothing. It gets the first run, whether that waits, goes on or is
   * over, waits for nothing itself, and says so with `duplicate: true`. `events()` begins with the
   * first event of the run then, but transient ones that are past are gone. The event of the second
   * start is checked, but not used, and of its options only `signal` and `until` are.
   *
   * Use a new key for everything that is to happen (1 to 255 characters). It counts for one principal
   * and for the `contextId` that you give; without one, for the starts that name none. It is free
   * again when the first start came to nothing, or when the store does not have the conversation of
   * the run any more: it was deleted, or the default store forgot it, 30 minutes after its last event.
   */
  idempotencyKey?: string;
  /** Who the run acts for (`ctx.principal`): its events and history are only theirs. */
  principal?: Principal;
  /** Aborting it cancels the run (`m4trix:run.cancelled`, reason `client-abort`). */
  signal?: AbortSignal;
} & RunTimeouts &
  RunLimitOptions;

/** Options of `app.run()`: those of `app.start()`, and which event to wait for. */
export type RunUntilOptions<TUntil extends AwaitedEvents> = Omit<StartRunOptions, 'until'> & {
  /** The event that ends the run and answers the call; of a list, whichever comes first. */
  until: TUntil;
};

/** What `run.events()` gives besides the events of the run itself. */
export type RunEventsOptions = {
  /**
   * Also the events of the runs begun in it with `ctx.run` and `ctx.start`, and in those, as they
   * come. Tell them apart by `meta.runId`; `meta.parentRunId` says which run began one. Default
   * `false`: only that they began and ended (`m4trix:child.started`, `m4trix:child.ended`).
   *
   * A detached run goes on without the run it was begun in. So its events, which have no
   * `parentRunId`, are among those of the conversation (`app.events`), not of the run.
   */
  children?: boolean;
};

/**
 * A run started with `app.start()` or `ctx.start()`. With `whenBusy: 'steer'` it can be one that went
 * on already and has taken the event: then all of this is about that run.
 */
export type RunHandle = {
  /** With `'steer'` not always the one you gave: that is for a run that starts with the event. */
  readonly runId: string;
  readonly contextId: string;
  /**
   * True when a start before this one had the same `idempotencyKey`: this is the run of that one. A
   * run that waits for its turn may still turn into the one that another process began with the key
   * at the same time. Then this changes, and `runId`.
   */
  readonly duplicate: boolean;
  /**
   * Resolves with how the run ended, once it has. Never rejects: a failed run is an outcome. When
   * nobody asks for it, or reads the `events()` up to the last one, the `logger` gets a failure:
   * ask right after `app.start()`, or in an agent before its logic is done.
   */
  outcome(): Promise<RunOutcome>;
  /** Stops the run (reason `requested`). `false` when it had ended, or was being stopped, already. */
  cancel(): Promise<boolean>;
  /**
   * The run's events, from its start event to its run-end event (`m4trix:run.*`), after which the
   * iteration ends. Of a run that has taken the event (`'steer'`), from that event on. It starts from
   * the beginning whenever and as often as it is called: durable events are all there, of the
   * transient ones (token deltas) the newest 1000. Reading slowly, or not at all, never holds back
   * the run. Payloads are values, as agents get them.
   */
  events(options?: RunEventsOptions): AsyncIterable<Envelope>;
  /** Only the events of these definitions, typed: `for await (const e of run.events([Token]))`. */
  events<const E extends EventDef>(
    only: ReadonlyArray<E>,
    options?: RunEventsOptions,
  ): AsyncIterable<EventEnvelope<E>>;
};

/**
 * Options of `ctx.start()`: those of `app.start()`, but for the principal, which is that of the run
 * it is called in, and the `idempotencyKey`.
 *
 * What holds for that run holds for this one, unless you give it its own: every limit, and
 * `maxDuration`. Only `idleTimeout` is the app's when left out, and only for a run that waits for an
 * event (see `RunTimeouts`). `maxDepth` counts from the start of the outermost run, so it can be
 * lower than that of the run it is called in, not higher.
 *
 * A `detached` run is one of the app: it has the limits and timeouts of that, unless you give it its
 * own.
 */
export type ChildRunOptions = Omit<StartRunOptions, 'principal' | 'idempotencyKey'> & {
  /** Has the run go on when the one is over that it is started in (see `StartFn`). */
  detached?: boolean;
};

/** Options of `ctx.run()`: those of `ctx.start()`, and which event to wait for. */
export type ChildRunUntilOptions<TUntil extends AwaitedEvents = AwaitedEvents> = Omit<
  ChildRunOptions,
  'until' | 'detached'
> & {
  /** The event that ends the run and answers the call; of a list, whichever comes first. */
  until: TUntil;
};

/**
 * Runs `event` as a run of its own and waits for its answer: the payload of the `until` event, or
 * for a list the event, whose `name` says which it is. For work that should have a conversation,
 * limits and an end of its own, such as a research task a writer hands out.
 *
 * ```ts
 * const report = await run(Research.make({ topic }), { until: ResearchDone, maxTokens: 200_000 });
 * ```
 *
 * - `event` is one of the declared `emits`. It goes to the agents that listen to it on the main
 *   channel, in the same app and for the same principal.
 * - The run has a conversation of its own, which is deleted with that of the run it is called in, and
 *   its agents see nothing of that one. Pass the `contextId` of an earlier one to go on with it.
 * - Only one run goes on in a conversation at a time: with a `contextId` it may have to wait (see
 *   `whenBusy`), never for the run it is called in. When that would have to wait for this one
 *   first, it rejects with `ConversationBusyError`.
 * - It ends with the call it was made in: when the invocation (or tool call) returns without
 *   waiting for it, fails, times out or is aborted, it is cancelled (reason `parent-ended`).
 * - What it uses (`reportUsage`) counts towards the run it is called in as well, budgets included.
 * - While an agent with `.concurrency(n)` waits for it, another invocation gets its place, and it
 *   resolves once there is a place again. In a `Promise.race` with a timer the agent would go on
 *   without one: to wait no longer than that, give the run a `maxDuration`.
 *
 * Rejects with `RunEndedError` when the run ends without an answer, with `NoListenerError`,
 * `RunIdInUseError` or `EmitValidationError` when it cannot start, and with `AgentAbortedError` when
 * the run it is called in ends first: a moment after the agent's `signal` aborted, if the agent goes
 * on until then. In a tool call that timed out or was aborted it rejects like this with the reason of
 * the tool's `signal`. Await a join of several where you make it, or add `.catch(() => {})` to it
 * right there (see `ask`).
 */
export type RunFn<TEvent = never> = <const TUntil extends AwaitedEvents>(
  event: TEvent,
  options: ChildRunUntilOptions<TUntil>,
) => Promise<AwaitedResult<TUntil>>;

/**
 * Starts `event` as a run of its own, like `run`, without waiting for its end: resolves with a
 * handle once it has begun. An agent that listens to `ChildRunEnded` is told of its end.
 *
 * It goes on when the invocation is over, but no longer than the run it was started in: when that
 * ends, it is cancelled (reason `parent-ended`). In a chat every turn is a run, so it ends with the
 * turn, whether or not its answer has come.
 *
 * ```ts
 * await start(Build.make({ commit }), { until: BuildDone });
 * ```
 *
 * With `detached: true` it goes on: for work that takes longer than a turn, so that an agent can say
 * "I started the build", and speak up when it is done.
 *
 * - Its end is told to the conversation it was started from: `ChildRunEnded`, with `detached: true`,
 *   goes to the run that goes on there, like an event with `whenBusy: 'steer'`: an agent at work gets
 *   it when it is done, or takes it before (`ctx.inbox`). When no run goes on, or that ends first, it
 *   begins one. If that run is cancelled before an agent has it, nobody is told again: it is in the
 *   conversation then (`app.history`). Without an agent that listens to it, nothing is stored there,
 *   and a failure is logged unless somebody has asked for the `outcome()`.
 * - The run it is started in does not wait for it, and does not end it. `app.cancel(runId)` does, and
 *   so do `cancel()` of its handle, and a `signal` you give it.
 * - `app.stop()` waits for it as for any other run, for as long as you say with `drain`. Then another
 *   app on the store goes on with it, or it is cancelled when there is none (`recovery: false`).
 * - It has the limits and timeouts of the app, or its own, and what it uses counts for itself. It is
 *   one of the `maxRuns` of the run it is started in. `maxDepth` goes on from there: an agent that
 *   starts itself for ever is stopped. One that starts the next run whenever one is over is not.
 * - It needs a network that is started. In `network.expose(...)`, where everything ends with the
 *   request, `start` rejects.
 */
export type StartFn<TEvent = never> = (
  event: TEvent,
  options?: ChildRunOptions,
) => Promise<RunHandle>;

/**
 * Stands in for `run` of an agent or tool you run by hand, e.g. in a test:
 * `agent.invoke({ triggerEvent, run: async () => ({ text: 'a report' }) })`. What it resolves with
 * is what `run` resolves with, unchecked: a payload, or an event when several could answer.
 */
export type RunHandler<TEvent> = (event: TEvent, options: ChildRunUntilOptions) => Promise<unknown>;

/** Stands in for `start` of an agent or tool you run by hand (see `RunHandler`). */
export type StartHandler<TEvent> = (event: TEvent, options?: ChildRunOptions) => Promise<RunHandle>;
