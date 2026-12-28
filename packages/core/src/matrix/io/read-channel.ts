import { Cause, Effect, Exit, Option, Queue, type Scope } from 'effect';
import type { ChannelName } from '../agent-network/channel.js';
import {
  type Envelope,
  type EventPlane,
  runStreams,
  wireEnvelope,
} from '../agent-network/event-plane.js';

/**
 * Subscribes to `channel` until the scope closes: to the events published to it from now on (those
 * `accepts` lets in), in their wire form, as events leave the network. Reading them ends when the
 * app has stopped and nothing is left, or once `signal` aborts; it throws `SlowReaderError` when it
 * fell too far behind. The app waits for it when it stops, so that it gets the last ones.
 */
export const openChannel = (
  plane: EventPlane,
  channel: ChannelName,
  options: {
    readonly accepts?: (envelope: Envelope) => boolean;
    readonly signal?: AbortSignal | null;
  } = {},
): Effect.Effect<AsyncIterable<Envelope>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { accepts, signal } = options;
    const events = yield* plane.subscribe(channel, accepts);
    const { open, finished } = runStreams(plane);
    const close = open();
    yield* Effect.addFinalizer(() => Effect.sync(close));
    // What is still in the queue is taken, also after the end: that may come before a `take` that
    // waited is told of the last one.
    const last = Effect.map(Queue.poll(events), Option.getOrUndefined);
    const next = Effect.raceFirst(Queue.take(events), Effect.andThen(finished, last));
    return {
      async *[Symbol.asyncIterator]() {
        while (!signal?.aborted) {
          const taken = await Effect.runPromiseExit(next, { signal: signal ?? undefined });
          if (Exit.isFailure(taken)) {
            // Aborted, or shut down with the plane: there is nothing more.
            if (Cause.hasInterruptsOnly(taken.cause)) return;
            throw Cause.squash(taken.cause);
          }
          if (!taken.value) return;
          yield wireEnvelope(plane, taken.value);
        }
      },
    };
  });
