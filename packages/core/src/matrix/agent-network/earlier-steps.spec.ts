import { describe, expect, it, vi } from 'vitest';
import {
  createEarlierEmits,
  createEarlierSteps,
  type EarlierStep,
  type Step,
} from './earlier-steps.js';

const step = (payload: unknown, name = 'a', toolCallId?: string): Step => ({
  name,
  toolCallId,
  payload,
});
/** Steps that are known by what they are in `ids`. */
const steps = (
  ids: Record<string, Step>,
  isSideBySide?: (line: readonly string[]) => boolean,
): ReturnType<typeof createEarlierSteps<string>> =>
  createEarlierSteps(
    Object.entries(ids).map(([it, its]): EarlierStep<string> => ({ ...its, it })),
    isSideBySide,
  );
const same = (it: string) => ({ it, isOther: false });
const other = (it: string) => ({ it, isOther: true });

describe('the steps of an earlier process', () => {
  it('are found one after the other when they are the same', () => {
    const { find } = steps({ one: step({ n: 1 }), two: step({ n: 1 }) });
    expect(find(step({ n: 1 }))).toEqual(same('one'));
    expect(find(step({ n: 1 }))).toEqual(same('two'));
    expect(find(step({ n: 1 }))).toBeUndefined();
  });

  it('are apart for each event and each call of a tool', () => {
    const { find } = steps({
      own: step({ n: 1 }),
      x: step({ n: 1 }, 'a', 'x'),
      b: step({ n: 1 }, 'b'),
    });
    expect(find(step({ n: 1 }, 'a', 'x'))).toEqual(same('x'));
    expect(find(step({ n: 1 }, 'a', 'x'))).toBeUndefined();
    expect(find(step({ n: 1 }, 'b'))).toEqual(same('b'));
    expect(find(step({ n: 1 }))).toEqual(same('own'));
    expect(find(step({ n: 1 }, 'c'))).toBeUndefined();
  });

  it('are found by their payload in any order', () => {
    const { find } = steps({ one: step({ n: 1, m: 1 }), two: step({ n: 2, m: 1 }) });
    expect(find(step({ m: 1, n: 2 }))).toEqual(same('two'));
    expect(find(step({ n: 1, m: 1 }))).toEqual(same('one'));
  });

  it('are else the ones with most in common, the first one of those', () => {
    const { find } = steps({
      one: step({ n: 1, m: 1, at: 1 }),
      two: step({ n: 2, m: 1, at: 2 }),
      three: step({ n: 3, m: 1, at: 3 }),
    });
    expect(find(step({ n: 2, m: 1, at: 4 }))).toEqual(other('two'));
    expect(find(step({ n: 4, m: 1, at: 4 }))).toEqual(other('one'));
  });

  it.each([
    ['fields', { n: 1 }, { n: 2 }],
    ['texts', 'one', 'two'],
    ['lists', [1], [2]],
    ['kinds', { n: 1 }, null],
  ])('are not those that have nothing in common, which is said (%s)', (_, stored, now) => {
    const { find, doubtful } = steps({ one: step(stored), b: step(1, 'b') });
    expect(find(step(now))).toBeUndefined();
    expect(doubtful()).toEqual(['a']);
    // It is here after all: the other one was new.
    expect(find(step(stored))).toEqual(same('one'));
    expect(doubtful()).toEqual([]);
  });

  it('are the ones that nobody has read rather than those with another payload', () => {
    const { find } = steps({ read: step({ n: 1, m: 1 }), unread: step(undefined) });
    expect(find(step({ n: 2, m: 1 }))).toEqual(same('unread'));
    expect(find(step({ n: 2, m: 1 }))).toEqual(other('read'));
  });

  it('are only the same ones when they were taken side by side', () => {
    const isSideBySide = vi.fn((line: readonly string[]) => line.length > 1);
    const { find } = steps(
      { one: step({ n: 1, m: 1 }), b: step({ n: 1, m: 1 }, 'b'), two: step({ n: 2, m: 1 }) },
      isSideBySide,
    );
    expect(find(step({ n: 2, m: 1 }))).toEqual(same('two'));
    expect(isSideBySide).not.toHaveBeenCalled();
    expect(find(step({ n: 3, m: 1 }))).toBeUndefined();
    // With those that are found already.
    expect(isSideBySide).toHaveBeenLastCalledWith(['one', 'two']);
    expect(find(step({ n: 3, m: 1 }, 'b'))).toEqual(other('b'));
    expect(find(step({ n: 1, m: 1 }))).toEqual(same('one'));
  });
});

describe('thousands of steps', () => {
  const COUNT = 2_000;
  /** Payloads that count how often one of them is looked at. */
  const counted = (from: number) => {
    const reads = { count: 0 };
    const payloads = Array.from({ length: COUNT }, (_, i) => ({
      get n() {
        reads.count++;
        return from + i;
      },
      kind: 'line',
    }));
    return { reads, payloads };
  };

  it.each([
    ['the same', 0],
    ['others', COUNT],
  ])('are not each compared with all (%s this time)', (_, from) => {
    const { reads, payloads } = counted(0);
    const now = counted(from).payloads;
    const { emit } = createEarlierEmits(payloads.map((payload) => step(payload)));
    const publish = vi.fn();
    for (const payload of now) emit(step(payload), publish);
    expect(publish).not.toHaveBeenCalled();
    expect(reads.count).toBeLessThan(100 * COUNT);

    reads.count = 0;
    const areSideBySide = vi.fn(() => false);
    const { find } = steps(
      Object.fromEntries(payloads.map((payload, i) => [`${i}`, step(payload)])),
      areSideBySide,
    );
    const found = now.map((payload) => find(step(payload))?.it);
    expect(found).toEqual(payloads.map((_, i) => `${i}`));
    expect(reads.count).toBeLessThan(100 * COUNT);
    expect(areSideBySide.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe('the emits of an earlier process', () => {
  /** What is published when the payloads `now` are emitted and the log has `stored`. */
  const emitAll = (stored: readonly unknown[], now: readonly unknown[]) => {
    const { emit, others } = createEarlierEmits(stored.map((payload) => step(payload)));
    const published: unknown[] = [];
    for (const payload of now) emit(step(payload), () => published.push(payload));
    return { published, others: others() };
  };

  it('are not published again, in whatever order they come', () => {
    expect(emitAll([1, 2], [1, 2, 3])).toEqual({ published: [3], others: [] });
    expect(emitAll([3, 1], [0, 1, 2, 3])).toEqual({ published: [2, 0], others: [] });
    expect(emitAll([2, 1], [0, 1, 2])).toEqual({ published: [0], others: [] });
    expect(emitAll([1, 1], [1, 1, 1])).toEqual({ published: [1], others: [] });
    // Two that were new take the places of others until those come.
    expect(emitAll([3, 4, 5], [1, 3, 2, 4, 5])).toEqual({ published: [1, 2], others: [] });
  });

  it('count as they are stored when they are other ones this time', () => {
    expect(emitAll([1, 2], ['one', 'two', 'three'])).toEqual({
      published: ['three'],
      others: ['a', 'a'],
    });
    // One of them was the same, so the other one takes its place.
    expect(emitAll([1, 2], ['one', 1])).toEqual({ published: [], others: ['a'] });
    expect(emitAll([{ n: 1 }, { n: 2, m: 1 }], [{ n: 3, m: 1 }, { n: 1 }])).toEqual({
      published: [],
      others: ['a'],
    });
  });

  it('are apart for each event and each call of a tool', () => {
    const { emit, others } = createEarlierEmits([step(1), step(1, 'a', 'x')]);
    const published = vi.fn();
    emit(step(2), published);
    emit(step(1, 'a', 'x'), published);
    emit(step(1, 'b'), published);
    expect(published).toHaveBeenCalledTimes(1);
    expect(others()).toEqual(['a']);
  });
});
