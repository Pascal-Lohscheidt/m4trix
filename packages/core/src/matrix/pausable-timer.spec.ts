import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPausableTimer } from './pausable-timer.js';

describe('createPausableTimer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('counts only the time it runs', () => {
    const onOver = vi.fn();
    const timer = createPausableTimer(100, onOver);
    vi.advanceTimersByTime(1_000);
    timer.run(true);
    vi.advanceTimersByTime(60);
    timer.run(false);
    timer.run(false);
    vi.advanceTimersByTime(1_000);
    timer.run(true);
    vi.advanceTimersByTime(10);
    // Running already: it goes on as it is.
    timer.run(true);
    vi.advanceTimersByTime(29);
    expect(onOver).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onOver).toHaveBeenCalledTimes(1);
  });

  test('waits for longer than a timer can', () => {
    const onOver = vi.fn();
    const day = 24 * 60 * 60 * 1_000;
    const timer = createPausableTimer(60 * day, onOver);
    timer.run(true);
    vi.advanceTimersByTime(30 * day);
    timer.run(false);
    vi.advanceTimersByTime(day);
    timer.run(true);
    vi.advanceTimersByTime(30 * day - 1);
    expect(onOver).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onOver).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('is over once, and never after it was stopped', () => {
    const onOver = vi.fn();
    const timer = createPausableTimer(10, onOver);
    timer.run(true);
    vi.advanceTimersByTime(10);
    timer.run(false);
    timer.run(true);
    vi.advanceTimersByTime(100);
    expect(onOver).toHaveBeenCalledTimes(1);

    const stopped = createPausableTimer(10, onOver);
    stopped.run(true);
    stopped.stop();
    stopped.run(true);
    vi.advanceTimersByTime(100);
    expect(onOver).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
