import { describe, expect, test, vi } from 'vitest';
import { createCallScope } from './call-scope.js';

describe('createCallScope', () => {
  test('its signal aborts at the end of the call, and says which', () => {
    const scope = createCallScope('tool call');
    const signal = scope.signal();
    expect(signal.aborted).toBe(false);
    expect(scope.signal()).toBe(signal);

    scope.end();
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toEqual(new Error('The tool call that began this run is over'));
  });

  test('is aborted from the start when it is asked for after the end', () => {
    const scope = createCallScope('invocation');
    scope.end();
    expect(scope.signal().aborted).toBe(true);
  });

  test('ends with the outer signal, and leaves nothing on it', () => {
    const outer = new AbortController();
    const removed = vi.spyOn(outer.signal, 'removeEventListener');
    const added = vi.spyOn(outer.signal, 'addEventListener');
    // One that never needs its signal does not listen at all.
    createCallScope('tool call', outer.signal).end();
    expect(added).not.toHaveBeenCalled();

    const [ended, open] = [1, 2].map(() => createCallScope('tool call', outer.signal));
    ended?.signal();
    ended?.end();
    expect(removed).toHaveBeenCalledTimes(1);
    const signal = open?.signal();
    outer.abort();

    expect(signal?.aborted).toBe(true);
    expect(removed).toHaveBeenCalledTimes(2);
    expect(createCallScope('tool call', outer.signal).signal().aborted).toBe(true);
  });
});
