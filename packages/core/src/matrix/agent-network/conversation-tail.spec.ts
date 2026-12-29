import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogPlace } from './conversation-reads.js';
import { createConversationTails } from './conversation-tail.js';
import { FAKED, HALF_PAST } from './fake-clock.spec-helper.js';
import { storeKeyOf } from './history.js';
import { PositionNotFoundError } from './run-errors.js';
import type { Conversation } from './run-registry.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const conversation = { contextId: 'chat' };
const key = { namespace: 'anonymous', contextId: 'chat' };
const EVERY = 1_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED], now: HALF_PAST });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

const pass = (millis: number) => vi.advanceTimersByTimeAsync(millis);

/** With a store that has to be asked about each conversation by itself. */
function setUp() {
  const inner = createInMemoryNetworkStore({ durable: true });
  let isAway = false;
  const readContext = vi.fn<AgentNetworkStore['readContext']>(async (...asked) => {
    if (isAway) throw new Error('the store is away');
    return inner.readContext(...asked);
  });
  const error = vi.fn();
  const tails = createConversationTails({
    store: { ...inner, readContext, readEnds: undefined },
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
      onLook: async (asOf) => {
        looks.push(asOf !== undefined);
        if (asOf === undefined || !place) return;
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

  it('is read once for all of them, also when the store takes longer than a second', async () => {
    const { inner, readContext, follow, add } = setUp();
    const all = [follow('0:0'), follow('0:0')];
    await add('e1');
    readContext.mockImplementation(async (...asked) => {
      await new Promise((resolve) => setTimeout(resolve, 2 * EVERY));
      return inner.readContext(...asked);
    });
    await pass(3 * EVERY);
    for (const { read } of all) expect(read).toEqual(['e1']);
    expect(readContext).toHaveBeenCalledTimes(1);
    for (const { tail } of all) tail.stop();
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

  it('looks within a second when the clock was put back', async () => {
    const { follow, add } = setUp();
    const reader = follow();
    reader.tail.pause();
    vi.setSystemTime(Date.now() - 3_600_000);
    await add('e1');
    reader.tail.resume();
    await pass(EVERY);
    expect(reader.read).toEqual(['e1']);
    reader.tail.stop();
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

/** With a store that says of many conversations at once where they end (`readEnds`). */
describe('the tails of many conversations', () => {
  const COUNT = 50;
  const chat = (index: number) => ({ contextId: `chat-${index}` });

  function setUpMany() {
    const inner = createInMemoryNetworkStore({ durable: true });
    const readEnds = vi.fn(inner.readEnds as NonNullable<AgentNetworkStore['readEnds']>);
    const readContext = vi.fn(inner.readContext);
    const error = vi.fn();
    const tails = createConversationTails({
      store: { ...inner, readContext, readEnds },
      everyMs: EVERY,
      logger: { error },
    });
    const add = (where: Conversation, eventId: string) =>
      inner.append(storeKeyOf(where), {
        name: 'said',
        payload: {},
        meta: { runId: 'r', contextId: where.contextId, eventId },
      });
    /** Somebody who has read the conversation to its end, and reads on when there is more. */
    const follow = async (where: Conversation) => {
      let at = (await inner.readContext(storeKeyOf(where), { limit: 1 })).after;
      const read: string[] = [];
      const looks: boolean[] = [];
      const tail = tails.open(where, {
        place: () => ({ at }),
        onLook: async (asOf) => {
          looks.push(asOf !== undefined);
          if (asOf === undefined) return;
          const page = await tail.read(at).catch(() => undefined);
          at = page?.to;
          read.push(...(page?.events ?? []).map(({ meta }) => meta.eventId as string));
        },
        isStopped: () => false,
      });
      tail.resume();
      return { tail, read, looks };
    };
    /** One follower for each of the conversations, which have an event each. They come one by one. */
    const followAll = async () => {
      const followers: Array<Awaited<ReturnType<typeof follow>>> = [];
      for (let index = 0; index < COUNT; index++) {
        await add(chat(index), 'first');
        followers.push(await follow(chat(index)));
        await pass(EVERY / COUNT);
      }
      await pass(EVERY);
      readEnds.mockClear();
      readContext.mockClear();
      return followers;
    };
    return { inner, readEnds, readContext, error, tails, add, follow, followAll };
  }

  it('takes one question a second, and a read of those with something new', async () => {
    const { readEnds, readContext, followAll, add, tails } = setUpMany();
    const followers = await followAll();
    await pass(10 * EVERY);
    expect(readEnds).toHaveBeenCalledTimes(10);
    expect(new Set(readEnds.mock.calls.map(([keys]) => keys.length))).toEqual(new Set([COUNT]));
    expect(readContext).not.toHaveBeenCalled();

    await add(chat(7), 'second');
    await add(chat(9), 'second');
    await pass(EVERY);
    expect(readEnds).toHaveBeenCalledTimes(11);
    expect(readContext.mock.calls.map(([key]) => key.contextId)).toEqual(['chat-7', 'chat-9']);
    expect(followers.map(({ read }) => read.length)).toEqual(
      Array.from({ length: COUNT }, (_, index) => (index === 7 || index === 9 ? 1 : 0)),
    );
    await pass(EVERY);
    expect(readContext).toHaveBeenCalledTimes(2);

    // Nobody asks about those that nobody follows.
    for (const { tail } of followers.slice(10)) tail.stop();
    for (const { tail } of followers.slice(5, 10)) tail.pause();
    await pass(EVERY);
    expect(readEnds.mock.lastCall?.[0].map(({ contextId }) => contextId)).toEqual(
      Array.from({ length: 5 }, (_, index) => `chat-${index}`),
    );
    readEnds.mockClear();
    for (const { tail } of followers) tail.stop();
    await pass(5 * EVERY);
    expect(readEnds).not.toHaveBeenCalled();
    expect(tails.size()).toBe(0);
  });

  it('asks about 1,000 of them at a time', async () => {
    const { readEnds, follow } = setUpMany();
    const followers = await Promise.all(
      Array.from({ length: 1_001 }, (_, index) => follow(chat(index))),
    );
    await pass(EVERY);
    expect(readEnds.mock.calls.map(([keys]) => keys.length)).toEqual([1_000, 1]);
    expect(followers.every(({ looks }) => looks.length === 1 && looks[0] === false)).toBe(true);
    for (const { tail } of followers) tail.stop();
  });

  it('tells who follows one that is deleted, or begins anew', async () => {
    const { inner, follow, followAll, add } = setUpMany();
    const followers = await followAll();
    const empty = await follow({ contextId: 'new' });
    await inner.deleteContext?.(storeKeyOf(chat(3)));
    await add({ contextId: 'new' }, 'first');
    await pass(EVERY);
    expect(empty.read).toEqual(['first']);
    expect(followers[3]?.looks.at(-1)).toBe(true);
    expect(followers[4]?.looks.at(-1)).toBe(false);
    await add(chat(3), 'again');
    await pass(EVERY);
    expect(followers[3]?.read).toEqual(['again']);
    for (const { tail } of [empty, ...followers]) tail.stop();
  });

  it('says once for all of them that the store is away, and goes on when that is back', async () => {
    const { readEnds, readContext, error, followAll, add } = setUpMany();
    const followers = await followAll();
    const ask = readEnds.getMockImplementation() as NonNullable<AgentNetworkStore['readEnds']>;
    readEnds.mockRejectedValue(new Error('the store is away'));
    await add(chat(1), 'second');
    await pass(20 * EVERY);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toContain(
      'what is new in the conversations that are followed',
    );
    // Nor is it asked about each of them now.
    expect(readContext).not.toHaveBeenCalled();
    expect(new Set(followers.flatMap(({ looks }) => looks))).toEqual(new Set([false]));

    readEnds.mockImplementation(ask);
    await pass(5 * EVERY);
    expect(followers[1]?.read).toEqual(['second']);
    readEnds.mockRejectedValue(new Error('the store is away'));
    await pass(5 * EVERY);
    expect(error).toHaveBeenCalledTimes(2);
    for (const { tail } of followers) tail.stop();
    await pass(5 * EVERY);
  });

  it('says nothing of a store that is away when all have left meanwhile', async () => {
    const { readEnds, error, follow } = setUpMany();
    readEnds.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3 * EVERY));
      throw new Error('the store is away');
    });
    const [one, other] = [await follow(chat(1)), await follow(chat(2))];
    await pass(2 * EVERY);
    expect(readEnds).toHaveBeenCalledTimes(1);
    one.tail.stop();
    other.tail.stop();
    await pass(60 * EVERY);
    expect(error).not.toHaveBeenCalled();

    const [stays, leaves] = [await follow(chat(1)), await follow(chat(2))];
    await pass(2 * EVERY);
    leaves.tail.stop();
    await pass(60 * EVERY);
    expect(error).toHaveBeenCalledTimes(1);
    stays.tail.stop();
    await pass(60 * EVERY);
  });

  it('asks no more of a store that is silent when all have left, so the process can exit', async () => {
    const { readEnds, readContext, follow, add } = setUpMany();
    const answerNever = async (): Promise<never> => {
      await new Promise((resolve) => setTimeout(resolve, 10 * EVERY));
      throw new Error('no answer within 10 seconds');
    };
    readEnds.mockImplementation(answerNever);
    const one = await follow(chat(1));
    await pass(2 * EVERY);
    one.tail.stop();
    await pass(60 * EVERY);
    expect(readEnds).toHaveBeenCalledTimes(1);

    // The same while it reads what is new.
    readEnds.mockReset();
    const strange = { contextId: 'chat', principalId: 'user\0' };
    const other = await follow(strange);
    readContext.mockReset();
    readContext.mockImplementation(answerNever);
    await add(strange, 'first');
    await pass(2 * EVERY);
    other.tail.stop();
    await pass(60 * EVERY);
    expect(readContext).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves out one whose id is no text, which a database refuses with all the others', async () => {
    const { readEnds, readContext, follow, add } = setUpMany();
    const strange = { contextId: 'chat', principalId: 'user\0' };
    const [one, other] = [await follow(strange), await follow(chat(0))];
    await add(strange, 'first');
    await add(chat(0), 'first');
    await pass(EVERY);
    expect([one.read, other.read]).toEqual([['first'], ['first']]);
    expect(readEnds.mock.calls).toEqual([[[storeKeyOf(chat(0))]]]);
    readContext.mockClear();
    await pass(3 * EVERY);
    expect(readContext.mock.calls.map(([key]) => key)).toEqual(Array(3).fill(storeKeyOf(strange)));
    one.tail.stop();
    other.tail.stop();
  });

  it('takes `null` for a conversation without events, as many a database says it', async () => {
    const { readEnds, readContext, follow } = setUpMany();
    readEnds.mockImplementation(async (keys) => keys.map(() => null) as never[]);
    const { tail, looks } = await follow(chat(0));
    await pass(2 * EVERY);
    expect(looks).toEqual([false, false]);
    expect(readContext).not.toHaveBeenCalled();
    tail.stop();
  });

  it('asks nothing for a follower that does not know its place yet', async () => {
    const { readEnds, tails } = setUpMany();
    const onLook = vi.fn();
    const nowhere = { place: () => undefined, onLook, isStopped: () => false };
    const tail = tails.open(chat(0), nowhere);
    tail.resume();
    await pass(2 * EVERY);
    expect(onLook.mock.calls).toEqual([[undefined], [undefined]]);
    expect(readEnds).not.toHaveBeenCalled();
    tail.stop();
  });

  it('does not wait for the others when somebody comes back to one', async () => {
    const { readEnds, follow, followAll, add } = setUpMany();
    const followers = await followAll();
    const back = await follow({ contextId: 'other' });
    back.tail.pause();
    await pass(10.5 * EVERY);
    await add({ contextId: 'other' }, 'first');
    readEnds.mockClear();
    back.tail.resume();
    await pass(EVERY / 100);
    expect(back.read).toEqual(['first']);
    expect(readEnds).toHaveBeenCalledTimes(1);
    for (const { tail } of [back, ...followers]) tail.stop();
  });
});
