import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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

  test('left tells of one run that others can have it, also when asked later', async () => {
    const streams = createRunStreams();
    const early = Effect.runPromise(streams.left('r'));
    streams.leave('r');
    await early;
    expect(await isDone(streams.left('r'))).toBe(true);
    expect(await isDone(streams.left('other'))).toBe(false);
    expect(await isDone(streams.finished)).toBe(false);
    // Those that were not left by themselves are with the last ones.
    streams.finish();
    expect(await isDone(streams.left('other'))).toBe(true);
  });

  describe('awaitAbandoned', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Whether the run `r` counts as abandoned, once `streams` have waited `millis` for a stream. */
    const watch = (streams: ReturnType<typeof createRunStreams>, millis: number) => {
      const watched = { isAbandoned: false };
      const fiber = Effect.runFork(
        Effect.map(streams.awaitAbandoned('r', millis), () => {
          watched.isAbandoned = true;
        }),
      );
      return { watched, stop: () => fiber.interruptUnsafe() };
    };

    test('waits until the run had no stream for that long, all at once', async () => {
      const streams = createRunStreams();
      const { watched } = watch(streams, 100);
      await vi.advanceTimersByTimeAsync(99);
      const [close, closeOther] = [streams.open('r'), streams.open('r')];
      await vi.advanceTimersByTimeAsync(1_000);
      close();
      await vi.advanceTimersByTimeAsync(1_000);
      closeOther();
      // The stream of another run, or of a channel, is none of its own.
      streams.open('other');
      streams.open();
      await vi.advanceTimersByTimeAsync(99);
      expect(watched.isAbandoned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(watched.isAbandoned).toBe(true);
    });

    test('for no time: as soon as the run has no stream', async () => {
      const streams = createRunStreams();
      const close = streams.open('r');
      const { watched } = watch(streams, 0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(watched.isAbandoned).toBe(false);
      close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(watched.isAbandoned).toBe(true);
    });

    test('counts who reads it in another process for as long as that says', async () => {
      const streams = createRunStreams();
      const { watched } = watch(streams, 100);
      await vi.advanceTimersByTimeAsync(50);
      streams.readElsewhere('r', 1_000);
      streams.readElsewhere('other', 5_000);
      await vi.advanceTimersByTimeAsync(900);
      // Again, before that is over.
      streams.readElsewhere('r', 1_000);
      await vi.advanceTimersByTimeAsync(1_099);
      expect(watched.isAbandoned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(watched.isAbandoned).toBe(true);

      // Also when its own process has just had a stream of it.
      streams.readElsewhere('r', 1_000);
      const { watched: later } = watch(streams, 0);
      await vi.advanceTimersByTimeAsync(999);
      expect(later.isAbandoned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(later.isAbandoned).toBe(true);
    });

    test('never ends for longer than a timer can wait, and leaves none when nobody waits', async () => {
      const streams = createRunStreams();
      const { watched, stop } = watch(streams, Number.POSITIVE_INFINITY);
      await vi.advanceTimersByTimeAsync(2 ** 31);
      expect(watched.isAbandoned).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
