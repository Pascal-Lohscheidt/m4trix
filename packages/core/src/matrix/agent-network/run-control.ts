import { Effect, Result } from 'effect';
import { assertPrincipal, type Principal } from '../principal.js';
import type { AgentNetwork } from './agent-network.js';
import type { EventMeta } from './agent-network-event.js';
import { type ChannelName, channelAcceptsEvent } from './channel.js';
import type { Envelope } from './envelope.js';
import { acceptPublish } from './plane-internals.js';
import { isReservedEventName, ReservedEventNameError } from './run-lifecycle.js';
import type { RunningRun } from './run-registry.js';

/**
 * What server code does to runs that are going on in this process, whichever plane they are on:
 * the same for an app and an exposed handle.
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
 * @internal Cancels the runs `runId` of `principal` (reason `requested`). Succeeds with `true` when
 * it ended one, `false` when none is going on here or it is somebody else's.
 */
export async function cancelRunningRuns(
  network: AgentNetwork,
  runId: string,
  { principal }: ActingPrincipal = {},
): Promise<boolean> {
  if (principal !== undefined) assertPrincipal(principal, 'cancel');
  const runs = network.getRunRegistry().find(runId, principal?.id);
  const ended = await Promise.all(
    runs.map(({ run }) => Effect.runPromise(run.cancel('requested'))),
  );
  return ended.includes(true);
}

/**
 * @internal Publishes `event` to `channel` (without one, only to who waits for it) in each of
 * `runs`, with `meta` on top of the run's own. `accept` says what form its payload has (see
 * `acceptPublish`, `acceptWire`). Rejects, publishing nothing, for an event that is refused (see
 * `PublishError`). `false` when no run took it.
 */
export async function publishIntoRuns(
  runs: readonly RunningRun[],
  channel: ChannelName | undefined,
  event: Pick<Envelope, 'name' | 'payload'>,
  meta: Partial<EventMeta>,
  accept = acceptPublish,
): Promise<boolean> {
  if (isReservedEventName(event.name)) throw new ReservedEventNameError(event.name);
  const events = runs.map(({ plane, meta: runMeta, principalId }) => {
    const envelope: Envelope = {
      name: event.name,
      meta: { ...meta, ...runMeta, ...(principalId !== undefined && { principalId }) },
      payload: event.payload,
    };
    const accepted = accept(plane, envelope);
    if (Result.isFailure(accepted)) throw accepted.failure;
    return { plane, accepted: accepted.success };
  });
  const published = await Promise.all(
    events.map(({ plane, accepted }) =>
      Effect.runPromise(
        channel === undefined
          ? plane.publishToChannels([], accepted)
          : plane.publish(channel, accepted),
      ),
    ),
  );
  return published.includes(true);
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
  const contextId = stringOf(to.contextId);
  const correlationId = stringOf(to.correlationId);
  const causationId = stringOf(to.eventId);
  const runs = network
    .getRunRegistry()
    .find(to.runId, principal?.id)
    .filter((run) => contextId === undefined || run.meta.contextId === contextId);
  const main = network.getMainChannel();
  return publishIntoRuns(
    runs,
    // The agent that asks gets its answer whether or not the main channel takes the event.
    main && channelAcceptsEvent(main, event.name) ? main.name : undefined,
    event,
    {
      ...(correlationId !== undefined && { correlationId }),
      ...(causationId !== undefined && { causationId }),
    },
  );
}
