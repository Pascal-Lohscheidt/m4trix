import { describe, expect, it, vi } from 'vitest';
import { createKeptCalls } from './kept-calls.js';
import { resolveRunLimits } from './run-lifecycle.js';
import type { CalledNote } from './run-notes.js';
import { createRunRecords } from './run-records.js';

/** The calls of a run in this process, where earlier ones have noted `before`. */
function calls(before: readonly CalledNote[] = []) {
  const run = createRunRecords(resolveRunLimits({})).record('r');
  const notes: CalledNote[] = [];
  const kept = createKeptCalls(run, {
    before: () => before,
    note: async (_, n, note) => {
      expect(n).toBe(before.length + notes.length);
      notes.push(note);
    },
    settled: async () => {},
  });
  return { run, kept, notes };
}

describe('what is kept of a call', () => {
  it('is nothing while the run goes on here', async () => {
    const { kept, notes } = calls();
    const say = vi.fn();
    await kept.keep('c', { ready: undefined, work: async () => 'done', say });
    expect(say).toHaveBeenCalledExactlyOnceWith('done');
    expect(notes).toEqual([]);
    expect(kept.keptOf('c')).toBeUndefined();
  });

  it('is what the last note says, unless the tool has begun after that', () => {
    const waits: CalledNote = { state: 'waits' };
    const over: CalledNote = { state: 'over', result: 1 };
    expect(calls([waits]).kept.keptOf('c')).toBe(waits);
    expect(calls([waits, { state: 'begun' }]).kept.keptOf('c')).toBeUndefined();
    expect(calls([waits, { state: 'begun' }, over]).kept.keptOf('c')).toBe(over);
  });

  it('is noted before a tool begins that had waited, or it does not begin', async () => {
    const work = vi.fn(async () => 'done');
    const say = vi.fn();
    const first = calls([{ state: 'waits' }]);
    await first.kept.keep('c', { ready: undefined, work, say });
    expect(first.notes).toEqual([{ state: 'begun' }]);
    expect(work).toHaveBeenCalledOnce();

    // The store did not take the note, which ends the run.
    const second = calls([{ state: 'waits' }]);
    second.run.outcome = { status: 'cancelled', payload: { reason: 'requested' } };
    await expect(second.kept.keep('c', { ready: undefined, work, say })).rejects.toThrow();
    expect(work).toHaveBeenCalledOnce();
  });

  it.each([
    ['is noted once, however often its run is handed over', [{ state: 'waits' }], []],
    ['is noted again when the tool may have begun since', [{ state: 'waits' }, { state: 'begun' }]],
    ['is noted for a call that has not begun', []],
  ] as Array<[string, CalledNote[], CalledNote[]?]>)('%s', async (_, before, noted) => {
    const { run, kept, notes } = calls(before);
    run.isHandedOver = true;
    const work = vi.fn(async () => 'done');
    await kept.keep('c', { ready: undefined, work, say: vi.fn() });
    expect(work).not.toHaveBeenCalled();
    expect(notes).toEqual(noted ?? [{ state: 'waits' }]);
  });

  it('knows nothing of calls that are over, or that nobody has made', () => {
    const { run, kept } = calls();
    run.isHandedOver = true;
    kept.cut('c');
    kept.cut(undefined);
    expect(kept.isEnding('c')).toBe(false);
    expect(kept.isEnding(undefined)).toBe(false);
  });
});
