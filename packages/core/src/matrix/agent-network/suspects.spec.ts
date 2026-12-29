import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALONE_MS, createSuspects } from './suspects.js';
import type { Tree } from './tree-attempts.js';

const EVERY = 2_000;
const treeOf = (name: string) => [{ runId: name }] as unknown as Tree;
const nameOf = (tree: Tree): string => (tree[0] as { runId: string }).runId;

/** Those in `stuck` are at work, and come no further. Those in `gone` are not to begin any more. */
const setUp = () => {
  const [stuck, gone] = [new Set<string>(), new Set<string>()];
  const [begun, lasted] = [[] as string[], [] as string[]];
  const isStuck = vi.fn(async (tree: Tree) => stuck.has(nameOf(tree)));
  const findUnwanted = vi.fn(
    async (trees: readonly Tree[]) => new Set(trees.filter((tree) => gone.has(nameOf(tree)))),
  );
  const suspects = createSuspects({
    isStuck,
    findUnwanted,
    onLasted: async (tree) => void lasted.push(nameOf(tree)),
    everyMs: EVERY,
  });
  const add = (name: string, times = 0, begin = async (): Promise<string> => name) =>
    suspects.inTurn(treeOf(name), times, () => {
      begun.push(name);
      return begin();
    });
  return { suspects, stuck, gone, begun, lasted, isStuck, findUnwanted, add };
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('suspects', () => {
  it('begin once there is nothing else to begin', async () => {
    const { suspects, begun, add } = setUp();
    const first = add('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(begun).toEqual([]);
    suspects.mayBegin(true);
    expect(await first).toBe('a');
    suspects.mayBegin(false);
    void add('b');
    await vi.advanceTimersByTimeAsync(ALONE_MS);
    expect(begun).toEqual(['a']);
    suspects.stop();
  });

  it('begin one after the other: when the one before got further, or was at work for a minute', async () => {
    const { suspects, stuck, begun, lasted, add } = setUp();
    for (const name of ['a', 'b', 'c']) {
      stuck.add(name);
      void add(name);
    }
    suspects.mayBegin(true);
    await vi.advanceTimersByTimeAsync(3 * EVERY);
    expect(begun).toEqual(['a']);
    stuck.delete('a');
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(begun).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(ALONE_MS - 1);
    expect(begun).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(begun).toEqual(['a', 'b', 'c']);
    expect(lasted).toEqual(['b']);
  });

  it('are not looked after when nobody waits', async () => {
    const { suspects, stuck, begun, lasted, isStuck, add } = setUp();
    suspects.mayBegin(true);
    stuck.add('a');
    await add('a');
    await vi.advanceTimersByTimeAsync(10 * ALONE_MS);
    expect(isStuck).not.toHaveBeenCalled();
    await add('b');
    expect([begun, lasted]).toEqual([['a', 'b'], ['a']]);
  });

  it('begin last when others have begun while they were at work before', async () => {
    const { suspects, begun, add } = setUp();
    void add('twice', 2);
    void add('once', 1);
    void add('never');
    void add('never either');
    suspects.mayBegin(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(begun).toEqual(['never', 'never either', 'once', 'twice']);
  });

  it('make way for the next one when they cannot begin', async () => {
    const { suspects, stuck, begun, add } = setUp();
    stuck.add('a');
    const first = add('a', 0, () => Promise.reject(new Error('not now')));
    const second = add('b');
    suspects.mayBegin(true);
    await expect(first).rejects.toThrow('not now');
    expect(await second).toBe('b');
    expect(begun).toEqual(['a', 'b']);
  });

  it('wait again when there is something else to begin meanwhile', async () => {
    const { suspects, begun, isStuck, add } = setUp();
    suspects.mayBegin(true);
    await add('a');
    isStuck.mockImplementationOnce(async () => {
      suspects.mayBegin(false);
      return false;
    });
    const second = add('b');
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(begun).toEqual(['a']);
    suspects.mayBegin(true);
    expect(await second).toBe('b');
  });

  it('do not begin any more once the app stops', async () => {
    const { suspects, stuck, begun, add } = setUp();
    suspects.mayBegin(true);
    stuck.add('a');
    await add('a');
    void add('b');
    await vi.advanceTimersByTimeAsync(EVERY);
    suspects.stop();
    stuck.delete('a');
    await vi.advanceTimersByTimeAsync(ALONE_MS);
    expect(begun).toEqual(['a']);
  });

  it('leave the line when they are not wanted any more', async () => {
    const { suspects, stuck, gone, begun, findUnwanted, add } = setUp();
    suspects.mayBegin(true);
    stuck.add('a');
    await add('a');
    const [second, third] = [add('b'), add('c')];
    await vi.advanceTimersByTimeAsync(2 * EVERY);
    // One question about all of them.
    expect(findUnwanted.mock.calls.map(([trees]) => trees.map(nameOf))).toEqual([
      ['b', 'c'],
      ['b', 'c'],
    ]);
    gone.add('b');
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(await second).toBeUndefined();
    await vi.advanceTimersByTimeAsync(ALONE_MS);
    expect(await third).toBe('c');
    expect(begun).toEqual(['a', 'c']);
    // Nobody waits any more.
    findUnwanted.mockClear();
    await vi.advanceTimersByTimeAsync(ALONE_MS);
    expect(findUnwanted).not.toHaveBeenCalled();
  });

  it('leave it also while there is something else to begin', async () => {
    const { suspects, gone, begun, add } = setUp();
    gone.add('a');
    const first = add('a');
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(await first).toBeUndefined();
    suspects.mayBegin(true);
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(begun).toEqual([]);
  });

  it('do not begin while somebody finds out whether they are wanted', async () => {
    const { suspects, begun, findUnwanted, add } = setUp();
    let answer = (_: ReadonlySet<Tree>): void => {};
    findUnwanted.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve as typeof answer;
        }),
    );
    const [first, second] = [add('a'), add('b')];
    await vi.advanceTimersByTimeAsync(EVERY);
    suspects.mayBegin(true);
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(begun).toEqual([]);
    const [[trees] = [[]]] = findUnwanted.mock.calls;
    answer(new Set(trees.slice(0, 1)));
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(await first).toBeUndefined();
    expect(await second).toBe('b');
    expect(begun).toEqual(['b']);
  });
});
