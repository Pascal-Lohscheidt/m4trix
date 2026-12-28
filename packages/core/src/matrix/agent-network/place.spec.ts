import { Effect, Semaphore } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { type Place, withPlace } from './place.js';

/** An invocation driven from outside: it does what it is told, in its place. */
function invocation(permits: Semaphore.Semaphore) {
  let place: Place | undefined;
  let finish = (): void => {};
  const abort = new AbortController();
  const over = Effect.runPromiseExit(
    withPlace(permits, (given) =>
      Effect.callback<void>((resume) => {
        place = given;
        finish = () => resume(Effect.void);
      }),
    ),
    { signal: abort.signal },
  );
  return {
    isAtWork: () => place !== undefined,
    /** Begins a wait; what it returns ends it, and resolves once the invocation may go on. */
    wait: () => {
      const back = (place as Place).leave();
      return (signal?: AbortSignal) => Effect.runPromise(back, { signal });
    },
    finish: async () => {
      finish();
      await over;
    },
    abort: async () => {
      abort.abort();
      await over;
    },
  };
}

/** How many places are free right now. */
const freeOf = (permits: Semaphore.Semaphore, all: number): number => {
  for (let n = all; n > 0; n--) {
    if (Effect.runSync(permits.takeIfAvailable(n))) {
      Effect.runSync(permits.release(n));
      return n;
    }
  }
  return 0;
};
/** True once `promise` is done, `false` when it takes longer than a few turns. */
const isDone = async (promise: Promise<unknown>): Promise<boolean> => {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  return done;
};

describe('withPlace', () => {
  test('a place is taken before the invocation begins, and free again after it', async () => {
    const permits = Semaphore.makeUnsafe(1);
    const [first, second] = [invocation(permits), invocation(permits)];
    await vi.waitFor(() => expect(first.isAtWork()).toBe(true));
    expect(second.isAtWork()).toBe(false);

    await first.finish();
    await vi.waitFor(() => expect(second.isAtWork()).toBe(true));
    await second.abort();
    expect(freeOf(permits, 1)).toBe(1);
  });

  test('aborted while it waits for one, an invocation leaves none behind', async () => {
    const permits = Semaphore.makeUnsafe(1);
    const [first, second] = [invocation(permits), invocation(permits)];
    await vi.waitFor(() => expect(first.isAtWork()).toBe(true));
    await second.abort();
    await first.finish();

    expect(second.isAtWork()).toBe(false);
    expect(freeOf(permits, 1)).toBe(1);
  });

  test('in a wait another one has the place; the invocation goes on once it is free again', async () => {
    const permits = Semaphore.makeUnsafe(1);
    const [first, second] = [invocation(permits), invocation(permits)];
    await vi.waitFor(() => expect(first.isAtWork()).toBe(true));
    const back = first.wait();
    await vi.waitFor(() => expect(second.isAtWork()).toBe(true));

    const goesOn = back();
    expect(await isDone(goesOn)).toBe(false);
    await second.finish();
    await goesOn;
    expect(freeOf(permits, 1)).toBe(0);
    await first.finish();
    expect(freeOf(permits, 1)).toBe(1);
  });

  test('two waits at once: none is held until both are over, and then one', async () => {
    const permits = Semaphore.makeUnsafe(3);
    const it = invocation(permits);
    await vi.waitFor(() => expect(it.isAtWork()).toBe(true));
    const [one, other] = [it.wait(), it.wait()];
    expect(freeOf(permits, 3)).toBe(3);
    await one();
    expect(freeOf(permits, 3)).toBe(3);
    await other();
    expect(freeOf(permits, 3)).toBe(2);

    // Once more, and both over at once.
    const both = [it.wait(), it.wait()];
    await Promise.all(both.map((back) => back()));
    expect(freeOf(permits, 3)).toBe(2);
    await it.finish();
    expect(freeOf(permits, 3)).toBe(3);
  });

  test('both over while no place is free: they wait for one place, not for each other', async () => {
    const permits = Semaphore.makeUnsafe(1);
    const [first, second] = [invocation(permits), invocation(permits)];
    await vi.waitFor(() => expect(first.isAtWork()).toBe(true));
    const [one, other] = [first.wait(), first.wait()];
    await vi.waitFor(() => expect(second.isAtWork()).toBe(true));

    const both = Promise.all([one(), other()]);
    expect(await isDone(both)).toBe(false);
    await second.finish();
    await both;
    expect(freeOf(permits, 1)).toBe(0);
    await first.finish();
    expect(freeOf(permits, 1)).toBe(1);
  });

  test('a wait that begins while the invocation is in the queue leaves the place to others', async () => {
    const permits = Semaphore.makeUnsafe(1);
    const [first, second] = [invocation(permits), invocation(permits)];
    await vi.waitFor(() => expect(first.isAtWork()).toBe(true));
    const one = first.wait();
    await vi.waitFor(() => expect(second.isAtWork()).toBe(true));
    const goesOn = one();
    const other = first.wait();
    await second.finish();
    await goesOn;
    expect(freeOf(permits, 1)).toBe(1);

    await other();
    expect(freeOf(permits, 1)).toBe(0);
    await first.finish();
    expect(freeOf(permits, 1)).toBe(1);
  });

  test('an end of the invocation, or of its way back, frees everything', async () => {
    const permits = Semaphore.makeUnsafe(1);
    const [first, second] = [invocation(permits), invocation(permits)];
    await vi.waitFor(() => expect(first.isAtWork()).toBe(true));
    const [one, other] = [first.wait(), first.wait()];
    await vi.waitFor(() => expect(second.isAtWork()).toBe(true));

    // One is cut short in the queue, the other is still in it when the invocation ends.
    const cut = new AbortController();
    const aborted = one(cut.signal).catch(() => 'aborted');
    const late = other();
    cut.abort();
    expect(await aborted).toBe('aborted');
    await first.finish();
    await second.finish();
    await late;
    expect(freeOf(permits, 1)).toBe(1);

    // A wait that ends after its invocation takes none.
    const third = invocation(permits);
    await vi.waitFor(() => expect(third.isAtWork()).toBe(true));
    const back = third.wait();
    await third.finish();
    await back();
    expect(freeOf(permits, 1)).toBe(1);
  });
});
