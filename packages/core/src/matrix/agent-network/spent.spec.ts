import { describe, expect, it } from 'vitest';
import { createSpending, laterSpent } from './spent.js';

const of = { agentId: 'writer', eventId: 'e1' };
const call = { inputTokens: 10, model: 'small' };

/** The next process, which has what the one before has noted. */
const nextAfter = (spending: ReturnType<typeof createSpending>) =>
  createSpending(of, JSON.parse(JSON.stringify(spending.spent())));

describe('createSpending', () => {
  it('has nothing to say before there is a report', () => {
    const spending = createSpending(of);
    spending.stepDone(undefined);
    expect(spending.usage()).toBeUndefined();
    expect(spending.spent()).toBeUndefined();
  });

  it('goes on from what is noted, and says it again only when there is more', () => {
    const first = createSpending(of);
    first.add(call, undefined);
    const second = nextAfter(first);
    expect(second.usage()).toMatchObject({ totalTokens: 10 });
    expect(second.spent()).toBeUndefined();
    second.add(call, undefined);
    expect(second.spent()).toMatchObject({
      ...of,
      usage: { totalTokens: 20, byModel: { small: { totalTokens: 20 } } },
    });
    // It is a note of that moment.
    expect(first.spent()?.usage.totalTokens).toBe(10);
  });

  it('knows a report again that was made after a step, as often as it was made', () => {
    const first = createSpending(of);
    first.stepDone(undefined);
    first.add(call, undefined);
    first.add(call, undefined);
    const second = nextAfter(first);
    // Until the agent has a step from there, it asks a model of its own.
    expect(second.isCounted(call, undefined)).toBe(false);
    second.stepFound(undefined);
    expect(second.isCounted({ ...call, inputTokens: 11 }, undefined)).toBe(false);
    expect(second.isCounted({ model: 'small', inputTokens: 10 }, undefined)).toBe(true);
    expect(second.isCounted(call, undefined)).toBe(true);
    expect(second.isCounted(call, undefined)).toBe(false);
    second.add(call, undefined);
    // The third one has all of them.
    const third = nextAfter(second);
    third.stepFound(undefined);
    const known = [1, 2, 3, 4].map(() => third.isCounted(call, undefined));
    expect(known).toEqual([true, true, true, false]);
  });

  it('tells the call of one tool from another one, and from the agent', () => {
    const first = createSpending(of);
    first.stepDone('a');
    first.add(call, 'a');
    first.add(call, 'b');
    first.add(call, undefined);
    const second = nextAfter(first);
    for (const who of ['a', 'b', undefined]) second.stepFound(who);
    expect(second.isCounted(call, undefined)).toBe(false);
    expect(second.isCounted(call, 'b')).toBe(false);
    expect(second.isCounted(call, 'a')).toBe(true);
  });
});

describe('laterSpent', () => {
  const spent = (costUsd: number) => {
    const spending = createSpending(of);
    spending.add({ costUsd }, undefined);
    return spending.spent() as NonNullable<ReturnType<typeof spending.spent>>;
  };

  it('is the one with more in it, and the first one of two that say the same', () => {
    const [less, more] = [spent(0.1), spent(0.2)];
    expect(laterSpent(undefined, less)).toBe(less);
    expect(laterSpent(less, more)).toBe(more);
    expect(laterSpent(more, less)).toBe(more);
    expect(laterSpent(more, spent(0.2))).toBe(more);
  });
});
