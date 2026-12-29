import { describe, expect, test } from 'vitest';
import { isLeftByAll } from './readers-elsewhere.js';
import { type RunCancelledPayload, RunLifecycleEvent } from './run-lifecycle.js';
import type { ReadContextOptions, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const conversation = { contextId: 'c', principalId: 'alice' };
const key = { namespace: 'principal:alice', contextId: 'c' };

/** A conversation with these events, one of each run. */
const storeWith = async (...events: Array<Pick<StoredEvent, 'name' | 'payload'>>) => {
  const store = createInMemoryNetworkStore();
  for (const [i, event] of events.entries()) {
    const meta = { runId: `r${i}`, contextId: 'c', eventId: `e${i}` };
    await store.append(key, { ...event, meta });
  }
  return store;
};
const said = { name: 'said', payload: {} };
const completed = { name: RunLifecycleEvent.completed, payload: { reason: 'settled' } };
const cancelled = (reason: RunCancelledPayload['reason']) => ({
  name: RunLifecycleEvent.cancelled,
  payload: { reason },
});

describe('whether everybody has left a conversation', () => {
  test.each([
    ['is not known without a run that is over', [said], false],
    [
      'is not so when the last one was read to its end',
      [cancelled('client-abort'), completed],
      false,
    ],
    ['is not so when somebody has stopped it', [cancelled('requested')], false],
    ['is so when the last one had no reader', [completed, cancelled('client-abort'), said], true],
    ['or its stream was closed', [cancelled('stream-closed')], true],
    [
      'also when what it had begun ended after it',
      [cancelled('client-abort'), cancelled('parent-ended'), cancelled('parent-ended')],
      true,
    ],
  ])('%s', async (_name, events, expected) => {
    expect(await isLeftByAll(await storeWith(...events), conversation)).toBe(expected);
  });

  test('is not so for another user', async () => {
    const store = await storeWith(cancelled('client-abort'));
    expect(await isLeftByAll(store, { ...conversation, principalId: 'bob' })).toBe(false);
  });

  test('is not known when the store does not answer, and asks for a few events only', async () => {
    const asked: Array<ReadContextOptions | undefined> = [];
    const store = {
      readContext: async (_key: unknown, options?: ReadContextOptions) => {
        asked.push(options);
        throw new Error('no line');
      },
    };
    expect(await isLeftByAll(store, conversation)).toBe(false);
    expect(asked).toEqual([
      expect.objectContaining({ limit: 10, names: expect.not.arrayContaining(['said']) }),
    ]);
  });
});
