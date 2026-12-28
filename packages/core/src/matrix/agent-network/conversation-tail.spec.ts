import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogPlace } from './conversation-reads.js';
import { createConversationTails } from './conversation-tail.js';
import { FAKED } from './fake-clock.spec-helper.js';
import { PositionNotFoundError } from './run-errors.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const conversation = { contextId: 'chat' };
const key = { namespace: 'anonymous', contextId: 'chat' };
const EVERY = 1_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

const pass = (millis: number) => vi.advanceTimersByTimeAsync(millis);

function setUp() {
  const inner = createInMemoryNetworkStore({ durable: true });
  let isAway = false;
  const readContext = vi.fn<AgentNetworkStore['readContext']>(async (...asked) => {
    if (isAway) throw new Error('the store is away');
    return inner.readContext(...asked);
  });
  const error = vi.fn();
  const tails = createConversationTails({
    store: { ...inner, readContext },
    everyMs: EVERY,
    logger: { error },
  });
  /** Somebody who waits for more, and reads on when there is some. */
  const follow = (from?: LogPlace, isStopped = () => false) => {
    let place: { at: LogPlace } | undefined = { at: from };
    const read: string[] = [];
    const looks: boolean[] = [];
    const tail = tails.open(conversation, {
      place: () => place,
      onLook: async (isNew) => {
        looks.push(isNew);
        if (!isNew || !place) return;
        const page = await tail.read(place.at).catch(() => undefined);
        place = page && { at: page.to };
        read.push(...(page?.events ?? []).map(({ meta }) => meta.eventId as string));
      },
      isStopped,
    });
    tail.resume();
    return { tail, read, looks, place: () => place };
  };
  return {
    ...{ inner, readContext, tails, error, follow },
    add: (...ids: string[]) =>
      Promise.all(
        ids.map((eventId) =>
          inner.append(key, {
            name: 'said',
            payload: {},
            meta: { runId: 'r', contextId: 'chat', eventId },
          } satisfies StoredEvent),
        ),
      ),
    setAway: (away: boolean) => {
      isAway = away;
    },
  };
}

describe('the tail of a conversation', () => {
  it('is read once a second for all who wait at the same place', async () => {
    const { readContext, follow, add } = setUp();
    await add('e1');
    const first = follow();
    const end = await first.tail.end();
    expect(readContext).toHaveBeenCalledTimes(1);
    const others = [follow(end), follow(end), follow(end)];
    await pass(EVERY);
    // One from the beginning, one from the end; and the first one has read on since.
    expect(first.read).toEqual(['e1']);
    readContext.mockClear();

    await pass(10 * EVERY);
    expect(readContext).toHaveBeenCalledTimes(10);
    await add('e2', 'e3');
    await pass(EVERY);
    for (const { read } of others) expect(read).toEqual(['e2', 'e3']);
    expect(first.read).toEqual(['e1', 'e2', 'e3']);
    expect(readContext).toHaveBeenCalledTimes(11);
    for (const { tail } of [first, ...others]) tail.stop();
  });

  it('is read by nobody while nobody waits, and gone when all have left', async () => {
    const { readContext, tails, follow } = setUp();
    const [one, other] = [follow('0:0'), follow('0:0')];
    one.tail.pause();
    await pass(EVERY);
    expect([one.looks, other.looks]).toEqual([[], [true]]);
    other.tail.pause();
    readContext.mockClear();
    await pass(10 * EVERY);
    expect(readContext).not.toHaveBeenCalled();

    // Time enough has passed: it looks at once.
    one.tail.resume();
    await pass(0);
    expect(readContext).toHaveBeenCalled();
    expect(tails.size()).toBe(1);
    one.tail.stop();
    one.tail.resume();
    expect(tails.size()).toBe(1);
    other.tail.stop();
    expect(tails.size()).toBe(0);
    // Whoever has left cannot leave for those that came later.
    const next = follow('0:0');
    other.tail.stop();
    expect(tails.size()).toBe(1);
    next.tail.stop();
    expect(tails.size()).toBe(0);
  });

  it('gives a conversation that has just begun page by page, from its first event on', async () => {
    const { follow, add } = setUp();
    const reader = follow();
    await pass(EVERY);
    const ids = Array.from({ length: 250 }, (_, n) => `e${n}`);
    await add(...ids);
    await pass(3 * EVERY);
    expect(reader.read).toEqual(ids);
    reader.tail.stop();
  });

  it('asks a question of all once, unless the answer is too old', async () => {
    const { follow } = setUp();
    const [{ tail }, other] = [follow(), follow()];
    const question = vi.fn(async () => 'answer');
    const asked = Date.now();
    expect(await tail.ask('it', asked, question)).toBe('answer');
    expect(await other.tail.ask('it', asked, question)).toBe('answer');
    expect(question).toHaveBeenCalledTimes(1);
    await other.tail.ask('something else', asked, question);
    await other.tail.ask('it', asked + 1, question);
    expect(question).toHaveBeenCalledTimes(3);

    question.mockRejectedValueOnce(new Error('no answer'));
    await expect(tail.ask('it', asked + 2, question)).rejects.toThrow('no answer');
    expect(await other.tail.ask('it', asked, question)).toBe('answer');

    // One that fails after somebody has asked again takes nothing away from that answer.
    question.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error('too late');
    });
    const late = expect(tail.ask('it', asked + 3, question)).rejects.toThrow('too late');
    await pass(5);
    await tail.ask('it', asked + 4, question);
    question.mockClear();
    await pass(10);
    await late;
    await tail.ask('it', asked + 4, question);
    expect(question).not.toHaveBeenCalled();
    tail.stop();
    other.tail.stop();
  });

  it('says once that the store is away, and goes on when that is back', async () => {
    const { error, follow, add, setAway, tails } = setUp();
    const reader = follow();
    await add('e1');
    setAway(true);
    await pass(20 * EVERY);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toContain('conversation "chat", trying again');
    expect(new Set(reader.looks)).toEqual(new Set([false]));

    setAway(false);
    await pass(5 * EVERY);
    expect(reader.read).toEqual(['e1']);
    setAway(true);
    await pass(5 * EVERY);
    expect(error).toHaveBeenCalledTimes(2);
    reader.tail.stop();
    await pass(5 * EVERY);
    expect(tails.size()).toBe(0);
  });

  it('says nothing of a question that is still on its way when all have left', async () => {
    const { error, follow, readContext } = setUp();
    const reader = follow('0:0');
    // It is tried again a few times.
    readContext.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, EVERY));
      throw new Error('the store is away');
    });
    await pass(EVERY);
    expect(readContext).toHaveBeenCalled();
    reader.tail.stop();
    await pass(10 * EVERY);
    expect(error).not.toHaveBeenCalled();
  });

  it('tells who is there when the conversation is deleted, and then has what is new in it', async () => {
    const { inner, follow, add } = setUp();
    await add('e1');
    const reader = follow();
    await pass(EVERY);
    const place = reader.place()?.at;
    await inner.deleteContext?.(key);
    await expect(reader.tail.read(place)).rejects.toThrow(PositionNotFoundError);
    await pass(EVERY);
    expect(reader.looks.at(-1)).toBe(true);
    expect(reader.place()).toBeUndefined();

    // What it had before is not told again to who begins there.
    await add('e2');
    const { events } = await reader.tail.read(undefined);
    expect(events.map(({ meta }) => meta.eventId)).toEqual(['e2']);
    reader.tail.stop();
  });

  it('holds up no process whose app is stopped', () => {
    const { follow } = setUp();
    const letGo = vi.fn();
    const set = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', (...args: Parameters<typeof set>) => {
      const timer = set(...args) as unknown as { unref?: () => void };
      timer.unref = letGo;
      return timer;
    });
    const stopped = follow('0:0', () => true);
    expect(letGo).toHaveBeenCalledTimes(1);
    // Somebody else may need it.
    const other = follow('0:0');
    expect(letGo).toHaveBeenCalledTimes(1);
    other.tail.stop();
    stopped.tail.stop();
    vi.unstubAllGlobals();
  });
});
