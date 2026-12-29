import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from './stores/run-ledger.js';
import { createTreeAttempts, type Tree } from './tree-attempts.js';

/** What it does with runs is in `recovery-trouble.integration.spec.ts`. */

const MINUTE = 60_000;

describe('createTreeAttempts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const tree: Tree = [{ runId: 'r' } as RunRecord];
  const attemptsWith = (carryOn: (isRead: () => void) => Promise<boolean>) => {
    const giveUp = vi.fn(async (_: Tree, _why: string) => {});
    const error = vi.fn();
    const attempts = createTreeAttempts({
      carryOn: (_, isRead) => carryOn(isRead),
      giveUp,
      askStore: async () => {},
      onAway: () => {},
      everyMs: 100,
      logger: { error },
    });
    return { attempts, giveUp, error };
  };

  it('holds up the others until it only waits for the app', async () => {
    let read = (): void => {};
    const { attempts } = attemptsWith((isRead) => {
      read = isRead;
      return new Promise(() => {});
    });
    const isThrough = vi.fn();
    void attempts.begin(tree).then(isThrough);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(isThrough).not.toHaveBeenCalled();
    read();
    await vi.advanceTimersByTimeAsync(0);
    expect(isThrough).toHaveBeenCalled();
  });

  it('looks again soon when something in the process is in the way, for as long as that is', async () => {
    let tries = 0;
    const { attempts, giveUp, error } = attemptsWith(async () => ++tries > 6_000);
    await attempts.begin(tree);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(tries).toBe(6_001);
    expect(giveUp).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('gives up after five minutes, with what was thrown last', async () => {
    let tries = 0;
    const { attempts, giveUp } = attemptsWith(() => Promise.reject(`no ${++tries}`));
    await attempts.begin(tree);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(giveUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(giveUp.mock.calls).toEqual([
      [tree, `it could not be carried on for 5 minutes: no ${tries}`],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not count the time in which the computer was asleep', async () => {
    const { attempts, giveUp } = attemptsWith(async () => {
      vi.setSystemTime(Date.now() + 60 * MINUTE);
      throw new Error('no network yet');
    });
    await attempts.begin(tree);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(giveUp).not.toHaveBeenCalled();
  });

  it('does nothing any more once it is stopped', async () => {
    let fail = (_: Error): void => {};
    const carryOn = vi.fn(
      () =>
        new Promise<boolean>((_, reject) => {
          fail = reject;
        }),
    );
    const { attempts, error } = attemptsWith(carryOn);
    void attempts.begin(tree);
    attempts.stop();
    fail(new Error('stopped'));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(error).not.toHaveBeenCalled();
    expect(carryOn).toHaveBeenCalledTimes(1);
  });

  it('also when something was in the way', async () => {
    const carryOn = vi.fn(async () => false);
    const { attempts } = attemptsWith(carryOn);
    const begun = attempts.begin(tree);
    attempts.stop();
    await begun;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(carryOn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
