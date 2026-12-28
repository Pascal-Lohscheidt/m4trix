import { describe, expect, it } from 'vitest';
import { createDetachedKeys } from './detached-runs.js';

describe('createDetachedKeys', () => {
  const step = { name: 'build', toolCallId: undefined, payload: { floor: 1 } };

  it('names the same runs in the same way, in whatever order they are begun', () => {
    const [first, again] = [createDetachedKeys('boss', 'e1'), createDetachedKeys('boss', 'e1')];
    const other = { ...step, payload: { floor: 2 } };
    const keys = [first(step), first(other), first(step)];
    expect(new Set(keys).size).toBe(3);
    expect([again(other), again(step), again(step)]).toEqual([keys[1], keys[0], keys[2]]);
  });

  it('tells agents, events and tool calls apart', () => {
    const keys = [
      createDetachedKeys('boss', 'e1')(step),
      createDetachedKeys('boss', 'e2')(step),
      createDetachedKeys('clerk', 'e1')(step),
      createDetachedKeys('boss', 'e1')({ ...step, toolCallId: 'call-1' }),
    ];
    expect(new Set(keys).size).toBe(4);
  });

  it('has none for a tool call whose id is too long for a store', () => {
    const keyOf = createDetachedKeys('boss', 'e1');
    expect(keyOf({ ...step, toolCallId: 'x'.repeat(500) })).toBeDefined();
    expect(keyOf({ ...step, toolCallId: 'x'.repeat(700) })).toBeUndefined();
  });
});
