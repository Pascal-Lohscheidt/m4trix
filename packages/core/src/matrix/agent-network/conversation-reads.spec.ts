import { describe, expect, it, vi } from 'vitest';
import { type LogPage, readAfter, readEnd, readOfRun } from './conversation-reads.js';
import { PositionNotFoundError } from './run-errors.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const key = { namespace: 'anonymous', contextId: 'chat' };

/** The log of a run in another process, and what adds to it. */
function setUp() {
  const store = createInMemoryNetworkStore();
  const log = { store, conversation: { contextId: 'chat' } };
  let isHere = false;
  const read = vi.fn((from: string | undefined): Promise<LogPage> => readAfter(log, from));
  const shared = { read, end: () => readEnd(log) };
  const reader = readOfRun(log, 'r', { shared, isHere: () => isHere });
  return {
    ...{ store, read, reader },
    add: (eventId: string, runId = 'r', name = 'said') =>
      store.append(key, { name, payload: {}, meta: { runId, contextId: 'chat', eventId } }),
    comeHere: () => {
      isHere = true;
    },
    readOn: async (last?: string) => (await reader.readOn(last)).events.map((e) => e.meta.eventId),
  };
}

describe('reading a run of another process on', () => {
  it('reads it once, and then what is new in its conversation', async () => {
    const { store, add, readOn, reader, comeHere } = setUp();
    const readRun = vi.spyOn(store, 'readRun');
    await add('e1');
    await add('e2');
    expect(await readOn('e1')).toEqual(['e2']);
    const reads = readRun.mock.calls.length;
    await add('of another', 'other');
    await add('e3');
    expect(await readOn('e2')).toEqual(['e3']);
    expect(await readOn('e3')).toEqual([]);
    expect(readRun).toHaveBeenCalledTimes(reads);

    // Here it is told of what is new, so nobody has to look.
    comeHere();
    expect(await readOn('e2')).toEqual(['e3']);
    expect(reader.place()).toBeUndefined();
  });

  it('begins anew when its conversation was deleted', async () => {
    const { store, add, readOn } = setUp();
    await add('e1');
    await readOn();
    await store.deleteContext?.(key);
    await add('e2');
    expect(await readOn()).toEqual(['e2']);
  });

  it('fails when the store does', async () => {
    const { add, readOn, read } = setUp();
    await add('e1');
    await readOn();
    read.mockRejectedValueOnce(new Error('the store is away'));
    await expect(readOn('e1')).rejects.toThrow('the store is away');
    read.mockRejectedValueOnce(new PositionNotFoundError('chat'));
    expect(await readOn()).toEqual(['e1']);
  });
});
