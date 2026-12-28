import { Effect } from 'effect';
import { describe, expect, test } from 'vitest';
import { createRunStreams } from './run-streams.js';

/** Whether `effect` succeeds right away. */
const isDone = (effect: Effect.Effect<void>): Promise<boolean> =>
  Effect.runPromise(
    Effect.raceFirst(effect.pipe(Effect.as(true)), Effect.sleep('5 millis').pipe(Effect.as(false))),
  );

describe('the streams of a plane', () => {
  test('awaitNone waits for the last one to be over, for whoever waits', async () => {
    const streams = createRunStreams();
    expect(await isDone(streams.awaitNone)).toBe(true);

    const [closeFirst, closeSecond] = [streams.open(), streams.open()];
    const waiting = Promise.all([
      Effect.runPromise(streams.awaitNone),
      Effect.runPromise(streams.awaitNone),
    ]);
    closeFirst();
    expect(await isDone(streams.awaitNone)).toBe(false);
    closeSecond();
    await waiting;
    expect(await isDone(streams.awaitNone)).toBe(true);
  });

  test('finished tells that no more events will come, also when asked later', async () => {
    const streams = createRunStreams();
    expect(await isDone(streams.finished)).toBe(false);
    streams.finish();
    streams.finish();
    expect(await isDone(streams.finished)).toBe(true);
  });
});
