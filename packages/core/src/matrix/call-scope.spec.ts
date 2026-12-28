import { describe, expect, test, vi } from 'vitest';
import type { PlacedCall } from './agent-network/place.js';
import { createCallScope } from './call-scope.js';

describe('createCallScope', () => {
  test('tells who listens once, at the end of the call', () => {
    const scope = createCallScope(new AbortController().signal);
    const [listener, gone] = [vi.fn(), vi.fn()];
    scope.onStop(listener);
    scope.onStop(gone)();
    expect([scope.isStopped(), scope.isOver()]).toEqual([false, false]);

    scope.end();
    scope.end();
    expect([scope.isStopped(), scope.isOver()]).toEqual([true, true]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
  });

  test('stops with its signal, and may still go on then', () => {
    const outer = new AbortController();
    const scope = createCallScope(outer.signal);
    const listener = vi.fn();
    scope.onStop(listener);
    outer.abort('enough');

    expect([scope.isStopped(), scope.isOver()]).toEqual([true, false]);
    expect(scope.reason()).toBe('enough');
    expect(listener).toHaveBeenCalledTimes(1);
    scope.end();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('is one listener on the signal, for as long as somebody listens', () => {
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, 'addEventListener');
    const removed = vi.spyOn(signal, 'removeEventListener');
    const scope = createCallScope(signal);
    const off = Array.from({ length: 20 }, () => scope.onStop(() => {}));
    expect(added).toHaveBeenCalledTimes(1);
    for (const stopListening of off) stopListening();
    off[0]?.();
    expect(removed).toHaveBeenCalledTimes(1);

    scope.onStop(() => {});
    scope.end();
    expect(added).toHaveBeenCalledTimes(2);
    expect(removed).toHaveBeenCalledTimes(2);
  });

  test('ends the waits of its tool call first: who is told finds that done', () => {
    const order: string[] = [];
    const placed = { stopWaiting: () => order.push('waits') } as unknown as PlacedCall;
    const scope = createCallScope(new AbortController().signal, placed);
    expect(scope.placed).toBe(placed);
    scope.onStop(() => order.push('told'));
    scope.end();
    expect(order).toEqual(['waits', 'told']);
  });
});
