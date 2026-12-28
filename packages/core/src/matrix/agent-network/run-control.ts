import { Effect, Result } from 'effect';
import { assertPrincipal, type Principal } from '../principal.js';
import type { AgentNetwork } from './agent-network.js';
import type { EventMeta } from './agent-network-event.js';
import { type ChannelName, channelAcceptsEvent } from './channel.js';
import type { Envelope, RunMeta } from './envelope.js';
import { createEventPayloads } from './event-payloads.js';
import type { EventPlane } from './event-plane.js';
import { acceptPublish, acceptWire, internalsOf } from './plane-internals.js';
import { cancelWherever } from './run-handle.js';
import { isReservedEventName, ReservedEventNameError } from './run-lifecycle.js';
import type { RunNamed } from './run-places.js';
import { type Conversation, hasBegunHere, type RunningRun } from './run-registry.js';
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
 * @internal A run that goes on in another process, with `isOver` also one that did; `undefined` at once
 * when there is no other one. `plane`: that of the app which asks, if there is one: what is to be done
 * for the runs of a process that is gone is done there.
 */
export const reachRun = (
  network: AgentNetwork,
  plane: EventPlane | undefined,
  run: RunNamed,
  options?: { readonly isOver?: boolean },
): Promise<RunElsewhere | undefined> | undefined =>
  plane
    ? internalsOf(plane).reach(run, options)
    : network.getRunPlaces().reach(run, { isStopped: () => false }, options);

/** @internal A run that is not in this process, whether it goes on or not. `plane`: see `reachRun`. */
export const runElsewhere = (
  network: AgentNetwork,
  plane: EventPlane | undefined,
  run: RunMeta & Conversation,
): RunElsewhere =>
  plane
    ? internalsOf(plane).elsewhere(run)
    : network.getRunPlaces().elsewhere(run, { isStopped: () => false });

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
 * `meta` on top of the run's own. With `isWire` its payload is JSON, not a value (see `acceptWire`).
 * Rejects, publishing nothing, for an event that is refused (see `PublishError`). `false` when the run
 * did not take it, or `isWanted` says that nobody waits for it: it is not published then.
 */
export async function publishIntoRun(
  { plane, run, meta: runMeta, principalId }: RunningRun,
  channel: ChannelName | undefined,
  event: Pick<Envelope, 'name' | 'payload'>,
  meta: Partial<EventMeta>,
  {
    isWire = false,
    isWanted = () => true,
  }: {
    readonly isWire?: boolean;
    readonly isWanted?: (event: Envelope) => boolean | Promise<boolean>;
  } = {},
): Promise<boolean> {
  if (isReservedEventName(event.name)) throw new ReservedEventNameError(event.name);
  const accepted = (isWire ? acceptWire : acceptPublish)(plane, {
    name: event.name,
    meta: { ...meta, ...runMeta, ...(principalId !== undefined && { principalId }) },
    payload: event.payload,
  });
  if (Result.isFailure(accepted)) throw accepted.failure;
  const behind = run.behind();
  if (behind) await behind;
  const wanted = isWanted(accepted.success);
  // At once, when that is known.
  if (!(typeof wanted === 'boolean' ? wanted : await wanted)) return false;
  return Effect.runPromise(
    channel === undefined
      ? plane.publishToChannels([], accepted.success)
      : plane.publish(channel, accepted.success),
  );
}

/**
 * @internal `event` as it is sent to a run in another process. With `isWire` its payload is JSON, not
 * a value. Throws for an event that is refused, like `publishIntoRun`, as far as this process knows
 * what it looks like.
 */
export function toSend(
  network: AgentNetwork,
  plane: EventPlane | undefined,
  { name, payload }: Pick<Envelope, 'name' | 'payload'>,
  { meta }: Pick<RunElsewhere, 'meta'>,
  isWire = false,
): Pick<Envelope, 'name' | 'payload'> {
  if (isReservedEventName(name)) throw new ReservedEventNameError(name);
  const payloads = plane
    ? internalsOf(plane).payloads
    : createEventPayloads(network, (name) => isTransientIn(network, name));
  const sent = payloads.toSend({ name, payload, meta }, isWire);
  if (Result.isFailure(sent)) throw sent.failure;
  return { name, payload: sent.success };
}

const isTransientIn = (network: AgentNetwork, name: string): boolean =>
  [...network.getAgentRegistrations().values()].some(({ agent }) =>
    agent.getTransientEvents?.().includes(name),
  );

/**
 * @internal Where the answer `event` to an `ask` is published. The agent that asks gets it whether or
 * not the main channel takes it.
 */
export function replyChannelOf(network: AgentNetwork, event: string): ChannelName | undefined {
  const main = network.getMainChannel();
  return main && channelAcceptsEvent(main, event) ? main.name : undefined;
}

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** @internal See `RunningNetwork.reply`. */
export async function replyToRun(
  network: AgentNetwork,
  target: ReplyTarget,
  event: UnboundEvent,
  { principal }: ActingPrincipal = {},
  plane?: EventPlane,
): Promise<boolean> {
  if (principal !== undefined) assertPrincipal(principal, 'reply');
  // Often what a client sent back: taken for what it says only as far as it is a string.
  const said: Partial<Record<keyof ReplyTarget, unknown>> = target ?? {};
  const runId = stringOf(said.runId);
  const contextId = stringOf(said.contextId);
  const correlationId = stringOf(said.correlationId);
  const causationId = stringOf(said.eventId);
  if (runId === undefined) return false;
  const principalId = principal?.id;
  const meta = {
    ...(correlationId !== undefined && { correlationId }),
    ...(causationId !== undefined && { causationId }),
  };
  const running = findRunning(network, { runId, contextId }, principalId);
  if (running && hasBegunHere(running)) {
    const { takeAnswer } = running.run;
    const channel = replyChannelOf(network, event.name);
    return publishIntoRun(running, channel, event, meta, { isWanted: takeAnswer });
  }
  const elsewhere = await reachRun(network, plane, { runId, contextId, principalId });
  return elsewhere ? elsewhere.reply({ ...toSend(network, plane, event, elsewhere), meta }) : false;
}
