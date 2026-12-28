import { Effect, Exit, Queue } from 'effect';
import {
  type Envelope,
  type EventPlane,
  runStreams,
  wireEnvelope,
} from '../agent-network/event-plane.js';

/**
 * The next event of a subscription on `plane` in its wire form, as events leave the network;
 * `undefined` when there will be none: the subscription was shut down, or, with `untilFinished`,
 * the app stopped and every event so far was taken.
 */
export async function takeWireEvent(
  plane: EventPlane,
  events: Queue.Dequeue<Envelope>,
  untilFinished = false,
): Promise<Envelope | undefined> {
  const next = Queue.take(events);
  // `next` goes first: what is still in the queue is taken, also after the end.
  const end = runStreams(plane).finished.pipe(Effect.as(undefined));
  const exit = await Effect.runPromiseExit(untilFinished ? Effect.raceFirst(next, end) : next);
  return Exit.isSuccess(exit) && exit.value ? wireEnvelope(plane, exit.value) : undefined;
}
