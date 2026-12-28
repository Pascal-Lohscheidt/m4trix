import type { Envelope } from './envelope.js';
import type { EventPayloads } from './event-payloads.js';
import {
  type ChildEndedPayload,
  type ChildStartedPayload,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/** What agents are told of the end of a run that one of them has begun (`m4trix:child.ended`). */

/** The answers of runs that are over, by the payload of the `m4trix:child.ended` that names them. */
const answers = new WeakMap<object, Envelope>();

/**
 * What `m4trix:child.ended` says of the run `about`. Its `answer`, the event it was to run `until`,
 * is only named in it (see `triggerOf`).
 */
export function endedPayload(
  about: ChildStartedPayload,
  outcome: RunOutcome,
  answer: Envelope | undefined,
  payloads: Pick<EventPayloads, 'wire'>,
): ChildEndedPayload {
  const { usage } = outcome.payload;
  const payload: ChildEndedPayload = {
    ...about,
    status: outcome.status,
    ...(usage && { usage }),
    ...(outcome.status === 'failed' && { error: outcome.payload.error }),
    // Stamped when it was published.
    ...(answer && {
      result: { name: answer.name, meta: { eventId: answer.meta.eventId as string } },
    }),
  };
  if (answer) answers.set(payload, payloads.wire(answer));
  return payload;
}

/** Gives `triggerOf` the `answer` of a run that ended in another process, as the store has it. */
export function rememberAnswer(ended: object, answer: StoredEvent): void {
  const { channels: _channels, ...envelope } = answer;
  answers.set(ended, envelope);
}

/**
 * `envelope` as the logic of an agent gets it: with the answer of a run that is over. Everything
 * else (mailboxes, stores, streams, traces) only holds which event that was, as it may have been
 * published where nobody who sees the parent's events was meant to look.
 */
export function triggerOf(envelope: Envelope): Envelope {
  const answer = answers.get(envelope.payload as object);
  if (!answer) return envelope;
  return { ...envelope, payload: { ...(envelope.payload as ChildEndedPayload), result: answer } };
}

/**
 * True for the event that says that a detached run is over. The runtime makes it, but in the run that
 * has it, it is an event like one from outside.
 */
export const isReport = ({ name, payload }: Pick<Envelope, 'name' | 'payload'>): boolean =>
  name === RunLifecycleEvent.childEnded && (payload as ChildEndedPayload).detached === true;
