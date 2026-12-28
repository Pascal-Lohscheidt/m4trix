import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { Deferred, Effect, Queue } from 'effect';

export interface PersistenceMessage {
  runId: string;
  artifactPath: string;
  payload: unknown;
}

/** Lines to write, in order, and marks that tell when everything before them is written. */
export type PersistenceQueue = Queue.Queue<
  PersistenceMessage | { flushed: Deferred.Deferred<void> }
>;

async function appendJsonLine(artifactPath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(artifactPath), { recursive: true });
  await appendFile(artifactPath, `${JSON.stringify(payload)}\n`, 'utf8');
}

/** A line that cannot be written is reported, and the next ones are written all the same. */
async function writeMessage({ artifactPath, payload, runId }: PersistenceMessage): Promise<void> {
  try {
    await appendJsonLine(artifactPath, {
      runId,
      ts: Date.now(),
      ...(typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? payload
        : {}),
    });
  } catch (error) {
    console.error(`Could not write a line of ${artifactPath}: ${String(error)}`);
  }
}

export const createPersistenceWorker = (
  queue: PersistenceQueue,
): Effect.Effect<never, never, never> =>
  Effect.forever(
    Effect.gen(function* () {
      const message = yield* Queue.take(queue);
      if ('flushed' in message) {
        yield* Deferred.succeed(message.flushed, undefined);
        return;
      }
      yield* Effect.promise(() => writeMessage(message));
    }),
  );

/** Waits until everything that is in the queue now is written. */
export const flushPersistence = (queue: PersistenceQueue): Effect.Effect<void, never, never> =>
  Effect.gen(function* () {
    const flushed = yield* Deferred.make<void>();
    yield* Queue.offer(queue, { flushed });
    yield* Deferred.await(flushed);
  });
