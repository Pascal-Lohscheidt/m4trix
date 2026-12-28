import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationTails } from './conversation-tail.js';
import { FAKED, HALF_PAST, letTimePass } from './fake-clock.spec-helper.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { watchConversation } from './taken-elsewhere.js';

const key = { namespace: 'anonymous', contextId: 'chat' };
const EVERY = 1_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED], now: HALF_PAST });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

function setUp() {
  const inner = createInMemoryNetworkStore({ durable: true });
  const readContext = vi.fn<AgentNetworkStore['readContext']>(inner.readContext);
  const tails = createConversationTails({
    store: { ...inner, readContext },
    everyMs: EVERY,
    logger: { error: () => {} },
  });
  const seen: string[] = [];
  const watch = watchConversation(tails, { contextId: 'chat' }, ({ meta }) => {
    seen.push(meta.eventId as string);
  });
  const add = async (...ids: string[]): Promise<void> => {
    for (const eventId of ids) {
      const meta = { runId: 'r', contextId: 'chat', eventId };
      await inner.append(key, { name: 'said', payload: {}, meta } satisfies StoredEvent);
    }
  };
  const look = () => vi.advanceTimersByTimeAsync(EVERY);
  return { inner, readContext, tails, seen, watch, add, look };
}

describe('a conversation that is watched', () => {
  it('tells what is added to it, and nothing of before', async () => {
    const { seen, watch, add, look, readContext } = setUp();
    await add('before');
    await watch.begin();
    await watch.begin();
    expect(readContext).toHaveBeenCalledTimes(1);
    await add('e1', 'e2');
    await look();
    await look();
    expect(seen).toEqual(['e1', 'e2']);
    // More than the store gives at once.
    const many = Array.from({ length: 250 }, (_, n) => `n${n}`);
    await add(...many);
    await look();
    expect(seen).toEqual(['e1', 'e2', ...many]);
    watch.stop();
  });

  it('is read by nobody when it was never begun, or is watched no more', async () => {
    const { seen, watch, add, look, readContext, tails } = setUp();
    await look();
    expect(readContext).not.toHaveBeenCalled();
    await watch.begin();
    watch.stop();
    await add('e1');
    readContext.mockClear();
    await look();
    expect(readContext).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
    expect(tails.size()).toBe(0);
  });

  it('tells nothing any more when it is stopped while the store is asked', async () => {
    const { inner, seen, watch, add, look, readContext } = setUp();
    await add('before');
    await watch.begin();
    const many = Array.from({ length: 250 }, (_, n) => `n${n}`);
    await add(...many);
    let answer = (): void => {};
    const isAnswered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let asked = 0;
    readContext.mockImplementation(async (...args) => {
      asked++;
      // The first of the pages comes at once.
      if (asked > 1) await isAnswered;
      return inner.readContext(...args);
    });
    await look();
    const first = [...seen];
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(250);
    watch.stop();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(first);
  });

  it('begins when the store is back, and looks on when that was away again', async () => {
    const { inner, seen, watch, add, readContext } = setUp();
    let answers = 0;
    readContext.mockImplementation(async (...args) => {
      if (answers-- <= 0) throw new Error('down');
      return inner.readContext(...args);
    });
    /** Time for all the times that a read is tried. */
    const wait = () => letTimePass(new Promise((resolve) => setTimeout(resolve, 5 * EVERY)), 20);
    await add('before');
    await letTimePass(expect(watch.begin()).rejects.toThrow('down'), 20);
    answers = 1;
    await watch.begin();

    const many = Array.from({ length: 250 }, (_, n) => `n${n}`);
    await add(...many);
    await wait();
    expect(seen).toEqual([]);
    // Away in the middle of what is new.
    answers = 1;
    await wait();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThan(250);
    answers = Number.POSITIVE_INFINITY;
    await wait();
    expect(seen).toEqual(many);
    watch.stop();
  });

  it('has to begin again when the conversation was deleted', async () => {
    const { inner, seen, watch, add, look } = setUp();
    await add('before');
    await watch.begin();
    await inner.deleteContext?.(key);
    await look();
    await look();
    expect(vi.getTimerCount()).toBe(0);
    await watch.begin();
    await add('e1');
    await look();
    expect(seen).toEqual(['e1']);
    watch.stop();
  });
});
