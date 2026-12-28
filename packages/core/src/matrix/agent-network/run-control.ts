import { Effect, Result } from 'effect';
import { assertPrincipal, type Principal } from '../principal.js';
import type { AgentNetwork } from './agent-network.js';
import type { EventMeta } from './agent-network-event.js';
import { type ChannelName, channelAcceptsEvent } from './channel.js';
import type { Envelope } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { acceptPublish, internalsOf } from './plane-internals.js';
import { cancelWherever } from './run-handle.js';
import { isReservedEventName, ReservedEventNameError } from './run-lifecycle.js';
import type { RunNamed } from './run-places.js';
import type { RunningRun } from './run-registry.js';
import type { RunElsewhere } from './runs-elsewhere.js';

/**
 * What server code does to runs that are going on, whichever plane they are on, and in whichever
 * process: the same for an app and an exposed handle.
 */

/** An event without its meta, as `Event.make(...)` returns it. */
export type UnboundEvent = {
  name: string;
  payload: unknown;
  /** An event made with `makeBound` is refused: where it goes is not up to the event here. */
  meta?: never;
};

/**
 * Which request to answer: the `meta` of the event an agent asked with (what a client got over
 * its stream, or an `events()` reader), or the parts of it that are listed here.
 */
export type ReplyTarget = Pick<EventMeta, 'runId'> &
  Partial<Pick<EventMeta, 'contextId' | 'correlationId' | 'eventId'>>;

/** Who a call acts for; without one, for anonymous runs. */
export type ActingPrincipal = {
  /**
   * The principal the call acts for, as your own server code authenticated it: a run of another
   * one counts as not found.
   */
  principal?: Principal;
};

/**
 * A run that goes on in another process. `plane`: that of the app which asks, if there is one: what
 * is to be done for the runs of a process that is gone is done there.
 */
const reachRun = (
  network: AgentNetwork,
  plane: EventPlane | undefined,
  run: RunNamed,
): Promise<RunElsewhere | undefined> =>
  plane
    ? internalsOf(plane).reach(run)
    : network.getRunPlaces().reach(run, { isStopped: () => false });

/**
 * @internal Cancels the run `runId` of `principal` (reason `requested`), wherever it goes on.
 * Resolves `true` when it ended it, `false` when there is no such run any more, or it is somebody
 * else's.
 */
export async function cancelRunningRun(
  network: AgentNetwork,
  runId: string,
  { principal }: ActingPrincipal = {},
  plane?: EventPlane,
): Promise<boolean> {
  if (principal !== undefined) assertPrincipal(principal, 'cancel');
  const principalId = principal?.id;
  const running = network.getRunRegistry().find(runId, principalId);
  if (running) return cancelWherever(running.run, 'requested');
  const elsewhere = await reachRun(network, plane, { runId, principalId });
  return elsewhere ? elsewhere.cancel('requested') : false;
}

/** @internal The run `runId` of `principalId` that is going on; with a `contextId`, only in that. */
export function findRunning(
  network: AgentNetwork,
  { runId, contextId }: { readonly runId: string; readonly contextId: string | undefined },
  principalId: string | undefined,
): RunningRun | undefined {
  const running = network.getRunRegistry().find(runId, principalId);
  if (!running || running.run.outcome()) return undefined;
  return contextId === undefined || running.meta.contextId === contextId ? running : undefined;
}

/**
 * @internal Publishes `event` to `channel` (without one, only to who waits for it) in the run, with
 * `meta` on top of the run's own. `accept` says what form its payload has (see `acceptPublish`,
 * `acceptWire`). Rejects, publishing nothing, for an event that is refused (see `PublishError`).
 * `false` when the run did not take it, or `isWanted` says that nobody waits for it: it is not
 * published then.
 */
export async function publishIntoRun(
  { plane, meta: runMeta, principalId }: RunningRun,
  channel: ChannelName | undefined,
  event: Pick<Envelope, 'name' | 'payload'>,
  meta: Partial<EventMeta>,
  {
    accept = acceptPublish,
    isWanted = () => true,
  }: {
    readonly accept?: typeof acceptPublish;
    readonly isWanted?: (event: Envelope) => boolean;
  } = {},
): Promise<boolean> {
  if (isReservedEventName(event.name)) throw new ReservedEventNameError(event.name);
  const accepted = accept(plane, {
    name: event.name,
    meta: { ...meta, ...runMeta, ...(principalId !== undefined && { principalId }) },
    payload: event.payload,
  });
  if (Result.isFailure(accepted)) throw accepted.failure;
  if (!isWanted(accepted.success)) return false;
  return Effect.runPromise(
    channel === undefined
      ? plane.publishToChannels([], accepted.success)
      : plane.publish(channel, accepted.success),
  );
}

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** @internal See `RunningNetwork.reply`. */
export async function replyToRun(
  network: AgentNetwork,
  to: ReplyTarget,
  event: UnboundEvent,
  { principal }: ActingPrincipal = {},
): Promise<boolean> {
  if (principal !== undefined) assertPrincipal(principal, 'reply');
  // Often what a client sent back: taken for what it says only as far as it is a string.
  const said: Partial<Record<keyof ReplyTarget, unknown>> = to ?? {};
  const runId = stringOf(said.runId);
  const contextId = stringOf(said.contextId);
  const correlationId = stringOf(said.correlationId);
  const causationId = stringOf(said.eventId);
  const running =
    runId === undefined ? undefined : findRunning(network, { runId, contextId }, principal?.id);
  if (!running) return false;
  const main = network.getMainChannel();
  return publishIntoRun(
    running,
    // The agent that asks gets its answer whether or not the main channel takes the event.
    main && channelAcceptsEvent(main, event.name) ? main.name : undefined,
    event,
    {
      ...(correlationId !== undefined && { correlationId }),
      ...(causationId !== undefined && { causationId }),
    },
    { isWanted: running.run.takeAnswer },
  );
}
