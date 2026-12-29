import { Effect, type Schema as S } from 'effect';
import * as Duration from 'effect/Duration';
import type { EventEnvelope } from '../agent-builder.js';
import { toMillis } from '../duration.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import type { Envelope } from './envelope.js';

/** Waiting for an event: what `ask` and `app.run` have in common, and `ask` itself. */

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Which event to wait for: the one definition, or whichever of several comes first. */
export type AwaitedEvents = EventDef | ReadonlyArray<EventDef>;

/**
 * What waiting for `TAwaited` gives: the payload of the one definition; for a list, the event
 * itself, whose `name` says which one it is (and narrows its `payload`).
 */
export type AwaitedResult<TAwaited extends AwaitedEvents> =
  TAwaited extends ReadonlyArray<infer E extends EventDef>
    ? EventEnvelope<E>
    : TAwaited extends AgentNetworkEventDef<string, infer PS>
      ? S.Schema.Type<PS>
      : never;

type AwaitedDef<TAwaited extends AwaitedEvents> =
  TAwaited extends ReadonlyArray<infer E extends EventDef>
    ? E
    : TAwaited extends EventDef
      ? TAwaited
      : never;

/** Options of `ask`. */
export type AskOptions<TAwaited extends AwaitedEvents = AwaitedEvents> = {
  /**
   * Decides which reply event of the run is the answer, instead of the request's
   * `meta.correlationId`: for replies that cannot carry it, such as the events of a webhook.
   */
  readonly where?: (event: EventEnvelope<AwaitedDef<TAwaited>>) => boolean;
  /**
   * Rejects with `AskTimeoutError` when no answer came by then. Default: none; the run's own
   * limits end the wait.
   */
  readonly timeout?: Duration.Input;
};

/**
 * Emits `request` (one of the declared `emits`, as `emit` does), then waits for its answer: the
 * first `reply` event of the run with the request's `meta.correlationId`. What handles a request
 * passes that on by itself: an agent's emits carry it, and so does `app.reply(request.meta, event)`
 * for an answer from outside.
 *
 * ```ts
 * const { approved } = await ask(ApprovalRequested.make({ tool }), ApprovalGiven);
 * const reply = await ask(Order.make(order), [Accepted, Refused]); // reply.name says which
 * ```
 *
 * Resolves with the payload of the one `reply` definition, or for a list with the event. Rejects
 * with `EmitValidationError` like `emit`, with `AskFailedError` when an agent fails while it handles
 * the request (or an event the request caused), with `AskTimeoutError` after `timeout`, and with
 * `AgentAbortedError` when the run ends first. A failed answer does not end the run, so one bad
 * item does not spoil a fan-out:
 *
 * ```ts
 * const texts = await Promise.allSettled(sections.map((s) => ask(Draft.make(s), Text)));
 * ```
 *
 * When several agents handle the request, the first answer or failure counts.
 *
 * When the run ends, the agent's `signal` aborts. A moment later each `ask` still open rejects with
 * `AgentAbortedError`, if the agent goes on until then. A rejection that nobody handles ends a Node.js
 * process, so await a join where you make it. When something else comes first that does not take the
 * `signal`, handle its rejection at once:
 *
 * ```ts
 * const texts = Promise.all(sections.map((s) => ask(Draft.make(s), Text)));
 * texts.catch(() => {}); // awaited below, if the run lasts that long
 * const outline = await writeOutline();
 * return [outline, ...(await texts)];
 * ```
 */
export type AskFn<TRequest = never> = <const TAwaited extends AwaitedEvents>(
  request: TRequest,
  reply: TAwaited,
  options?: AskOptions<TAwaited>,
) => Promise<AwaitedResult<TAwaited>>;

/**
 * Answers the asks of an agent or tool you run by hand, e.g. in a test:
 * `agent.invoke({ triggerEvent, ask: async () => ({ approved: true }) })`. What it resolves with is
 * what the `ask` resolves with, unchecked: a payload, or an event when several could answer.
 */
export type AskHandler<TRequest> = (
  request: TRequest,
  reply: AwaitedEvents,
  options?: AskOptions,
) => Promise<unknown>;

/** @internal The names of the events waited for. Throws for an empty list: nothing would come. */
export function awaitedNames(awaited: AwaitedEvents, where: string): ReadonlySet<string> {
  const defs = [awaited].flat() as ReadonlyArray<EventDef>;
  if (defs.length === 0) throw new Error(`${where}: name at least one event to wait for`);
  return new Set(defs.map((def) => def.name));
}

/** @internal See `AwaitedResult`. */
export const awaitedResult = (awaited: AwaitedEvents, event: Envelope): unknown =>
  Array.isArray(awaited) ? event : event.payload;

/**
 * The agent `agentId` failed while it handled the request of an `ask`, or an event the request
 * caused: it threw, or emitted something invalid. The run goes on (`m4trix:agent.error` reports the
 * failure), so an agent that catches this can do without the answer. One that does not fails with
 * it.
 */
export class AskFailedError extends Error {
  readonly _tag = 'AskFailedError' as const;

  constructor(
    /** The request that got no answer. */
    readonly eventName: string,
    /** Name of the agent that failed. */
    readonly agentId: string,
    /** What it threw. */
    readonly cause: unknown,
    /** Name of the event it was handling: the request, or one that this caused. */
    readonly trigger: string = eventName,
  ) {
    const request = trigger === eventName ? '' : ` (for the request ${JSON.stringify(eventName)})`;
    super(
      `Agent ${JSON.stringify(agentId)} failed on ${JSON.stringify(trigger)}${request}: ` +
        (cause instanceof Error ? cause.message : String(cause)),
    );
    this.name = 'AskFailedError';
  }
}

/** An `ask` with a `timeout` (or `plane.publishAndAwait`) got no answer in time. */
export class AskTimeoutError extends Error {
  readonly _tag = 'AskTimeoutError' as const;

  readonly timeoutMs: number;

  constructor(
    /** The event nobody answered. */
    readonly eventName: string,
    timeout: Duration.Input,
  ) {
    super(`No reply to ${JSON.stringify(eventName)} within ${formatDuration(timeout)}`);
    this.name = 'AskTimeoutError';
    this.timeoutMs = toMillis(timeout);
  }
}

const formatDuration = (duration: Duration.Input): string =>
  typeof duration === 'string' ? duration : Duration.format(Duration.fromInputUnsafe(duration));

/** @internal Waits for `reply` to the event `eventName`: as long as it takes without a `timeout`. */
export function awaitReplyWithin(
  reply: Effect.Effect<Envelope>,
  eventName: string,
  timeout: Duration.Input | undefined,
): Effect.Effect<Envelope, AskTimeoutError> {
  if (timeout === undefined) return reply;
  return reply.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(new AskTimeoutError(eventName, timeout)),
    }),
  );
}
