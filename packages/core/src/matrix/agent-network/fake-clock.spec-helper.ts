import { vi } from 'vitest';

/** What the types of this package leave out, since it runs without Node too. */
declare const setImmediate: (goOn: () => void) => void;

/** The timers of the runtime and of a spec. Promises go on as they always do. */
export const FAKED = ['setTimeout', 'clearTimeout', 'Date'] as const;

/**
 * When time begins for a spec about processes that share a store. They look at each full second
 * whether another one has added something: so from here on, all have looked once a second has passed.
 */
export const HALF_PAST = Date.UTC(2026, 0, 1, 12, 0, 0, 500);

/**
 * Lets time pass until `done` is settled, `step` milliseconds at a time, as fast as what goes on in
 * between allows: a timeout of seconds takes a moment. Needs `vi.useFakeTimers({ toFake: [...FAKED] })`.
 */
export async function letTimePass<T>(done: Promise<T>, step = 1): Promise<T> {
  let isDone = false;
  const stop = (): void => {
    isDone = true;
  };
  done.then(stop, stop);
  while (!isDone) {
    vi.advanceTimersByTime(step);
    // What waits for promises, and for the scheduler of Effect, gets its turn.
    for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return done;
}
