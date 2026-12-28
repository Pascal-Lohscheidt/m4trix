import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLater } from './later.js';

describe('createLater', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Fails `times` times, and says when it was tried. */
  const failing = (times: number, later = createLater({ firstMs: 100, mostMs: 400 })) => {
    const begun = Date.now();
    const triedAt: number[] = [];
    const attempt = (): void => {
      triedAt.push(Date.now() - begun);
      if (triedAt.length < times) later.run(attempt);
    };
    later.run(attempt);
    return { later, triedAt };
  };

  it('waits twice as long each time, up to the most', () => {
    const { triedAt } = failing(5);
    vi.advanceTimersByTime(10_000);
    expect(triedAt).toEqual([100, 300, 700, 1_100, 1_500]);
  });

  it('waits as at first again once something has worked', () => {
    const { later, triedAt } = failing(4);
    vi.advanceTimersByTime(299);
    later.reset();
    vi.advanceTimersByTime(10_000);
    expect(triedAt).toEqual([100, 300, 400, 600]);
  });

  it('tries all at once that waits', () => {
    const later = createLater({ firstMs: 100, mostMs: 400 });
    const tried: string[] = [];
    later.run(() => tried.push('a'));
    vi.advanceTimersByTime(50);
    later.run(() => tried.push('b'));
    vi.advanceTimersByTime(50);
    expect(tried).toEqual(['a', 'b']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs nothing any more once it is stopped', () => {
    const { later, triedAt } = failing(1);
    later.stop();
    later.run(() => triedAt.push(0));
    vi.advanceTimersByTime(10_000);
    expect(triedAt).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
