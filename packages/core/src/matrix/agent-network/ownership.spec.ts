import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKED } from './fake-clock.spec-helper.js';
import { createOwnership, type NewRun } from './ownership.js';
import { createDoor } from './processes.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { RunFencedError, type RunLedger, type RunRecord } from './stores/run-ledger.js';

const SECOND = 1_000;
const key = { namespace: 'anonymous', contextId: 'c' };

const newRun = (runId: string): NewRun => ({
  key: { ...key, contextId: `context of ${runId}` },
  runId,
  slot: 'exclusive',
  data: { start: { eventId: runId, name: 'go' } },
});

/** An ownership over a ledger in memory, whose members may be replaced. */
function create({
  durable = true,
  leaseMs = 30 * SECOND,
  wrap = () => ({}),
}: {
  readonly durable?: boolean;
  readonly leaseMs?: number;
  readonly wrap?: (ledger: RunLedger) => Partial<RunLedger>;
} = {}) {
  let ahead = 0;
  const clock = { currentTimeMillisUnsafe: () => Date.now() + ahead };
  const inner = createInMemoryNetworkStore({ durable, clock }).runs as RunLedger;
  const heartbeat = vi.fn(inner.heartbeat);
  const owned = vi.fn(inner.owned);
  const release = vi.fn(inner.release);
  const ledger: RunLedger = { ...inner, heartbeat, owned, release, ...wrap(inner) };
  const logger = { error: vi.fn() };
  const ownership = createOwnership({ ledger, network: () => 'network', leaseMs, logger });
  const lost: string[] = [];
  return {
    inner,
    ledger,
    logger,
    ownership,
    heartbeat,
    owned,
    release,
    lost,
    open: async (runId: string): Promise<RunRecord> =>
      (await ownership.open(newRun(runId), () => void lost.push(runId))).run,
    /** Somebody else takes over all there is, as if this process had been silent for a minute. */
    takeOver: (leaseMs = 3_600 * SECOND) => {
      ahead += 60 * SECOND;
      return inner.claim({ owner: 'other', leaseMs, network: 'network', limit: 10 });
    },
  };
}

it('asks the ledger nothing before its first run', async () => {
  const { ownership, owned } = create();
  expect(await ownership.strays()).toEqual([]);
  expect(await ownership.count()).toBe(0);
  expect(owned).not.toHaveBeenCalled();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the sign of life of a process', () => {
  it('is given every two seconds while it has an open run, however many', async () => {
    const { ownership, open, heartbeat } = create();
    expect(vi.getTimerCount()).toBe(0);
    const first = await open('a');
    await vi.advanceTimersByTimeAsync(700);
    const second = await open('b');
    expect(heartbeat).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(5);
    expect(heartbeat).toHaveBeenCalledWith({
      owner: expect.any(String),
      leaseMs: 30 * SECOND,
    });

    await ownership.close(first);
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(7);
    await ownership.close(second);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('comes in time for a short lease', async () => {
    const { open, heartbeat } = create({ leaseMs: SECOND });
    await open('a');
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(5);
  });

  it('is nothing that a store of one process has to know', async () => {
    const { ownership, open, heartbeat } = create({ durable: false });
    const run = await open('a');
    expect(vi.getTimerCount()).toBe(0);
    expect(heartbeat).not.toHaveBeenCalled();
    await ownership.close(run);
  });

  it('is tried again when it fails, which is logged once until one works', async () => {
    let isDown = true;
    const { open, logger } = create({
      wrap: ({ heartbeat }) => ({
        heartbeat: async (beat) => {
          if (isDown) throw new Error('no connection');
          return heartbeat(beat);
        },
      }),
    });
    await open('a');
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(logger.error.mock.calls).toEqual([
      [
        '[m4trix] the store did not take the sign of life of this process, trying again. After ' +
          '30000ms without one, other processes take over its runs:',
        expect.objectContaining({ message: 'no connection' }),
      ],
    ]);
    isDown = false;
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    isDown = true;
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it('does not wait for one that hangs for longer than a third of the lease', async () => {
    const heartbeat = vi.fn<RunLedger['heartbeat']>(() => new Promise(() => {}));
    const { open } = create({ wrap: () => ({ heartbeat }) });
    await open('a');
    await vi.advanceTimersByTimeAsync(11 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(2);
  });

  it('goes on when the clock is set back', async () => {
    const { open, heartbeat } = create();
    await open('a');
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    vi.setSystemTime(Date.now() - 3_600 * SECOND);
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(3);
  });
});

describe('a process that was silent for longer than its lease', () => {
  it('learns which runs it has lost, and asks only then', async () => {
    const { open, takeOver, owned, lost } = create();
    await open('a');
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(owned).not.toHaveBeenCalled();

    await takeOver();
    await open('b');
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(lost).toEqual(['a']);
    expect(owned).toHaveBeenCalledTimes(1);
  });

  it('keeps those that nobody has taken', async () => {
    const { open, ownership, lost, owned } = create();
    const run = await open('a');
    vi.setSystemTime(Date.now() + 120 * SECOND);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(owned).toHaveBeenCalledTimes(1);
    expect(lost).toEqual([]);
    await ownership.close(run);
  });

  it('asks again when it got no answer', async () => {
    let calls = 0;
    const { open, takeOver, lost } = create({
      wrap: ({ owned }) => ({
        owned: async (owner) => {
          if (++calls === 1) throw new Error('no connection');
          return owned(owner);
        },
      }),
    });
    await open('a');
    await takeOver();
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(lost).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(lost).toEqual(['a']);
  });

  it('does not take a run for lost that is closed or opened meanwhile', async () => {
    const answers: Array<() => void> = [];
    /** The store does what it is asked at once, and says so when the test wants it to. */
    const late = async <A>(done: Promise<A>): Promise<A> => {
      const answer = await done;
      await new Promise<void>((resolve) => void answers.push(resolve));
      return answer;
    };
    const { open, ownership, takeOver, lost } = create({
      wrap: ({ owned, close }) => ({
        owned: (owner) => late(owned(owner)),
        close: (run, end) => late(close(run, end)),
      }),
    });
    await open('gone');
    await takeOver();
    const closed = ownership.close(await open('closing'));
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    await open('later');
    expect(answers).toHaveLength(2);
    for (const answer of answers) answer();
    await closed;
    await vi.advanceTimersByTimeAsync(0);
    expect(lost).toEqual(['gone']);
  });
});

describe('whether a run is still of this process', () => {
  /** The process stands still, and the clock goes on. */
  const standStill = (ms: number): void => {
    vi.setSystemTime(Date.now() + ms);
  };

  it('is known without a question for as long as it says that it is there', async () => {
    const { ownership, open, heartbeat, owned } = create();
    const run = await open('a');
    expect(ownership.isHeld(run)).toBe(true);
    await vi.advanceTimersByTimeAsync(100 * SECOND);
    const later = await open('b');
    heartbeat.mockClear();
    expect([ownership.isHeld(run), ownership.isHeld(later)]).toEqual([true, true]);
    expect(heartbeat).not.toHaveBeenCalled();
    expect(owned).not.toHaveBeenCalled();
  });

  it('is asked once for all when it stood still', async () => {
    const { ownership, open, heartbeat } = create();
    const [first, second] = [await open('a'), await open('b')];
    standStill(30 * SECOND);
    // One that it opens now says nothing of the others.
    const third = await open('c');
    expect(ownership.isHeld(third)).toBe(true);
    const answers = [ownership.isHeld(first), ownership.isHeld(second)];
    expect(answers).toEqual([expect.any(Promise), expect.any(Promise)]);
    expect(await Promise.all(answers)).toEqual([true, true]);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(ownership.isHeld(first)).toBe(true);
  });

  it('is asked once half of the lease is over since it began, as the ledger may leave that much', async () => {
    const { ownership, open, heartbeat } = create();
    const run = await open('a');
    standStill(15 * SECOND - 1);
    expect(ownership.isHeld(run)).toBe(true);
    standStill(1);
    expect(await ownership.isHeld(run)).toBe(true);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    // An answer to that says it for the whole lease.
    standStill(30 * SECOND - 1);
    expect(ownership.isHeld(run)).toBe(true);
  });

  it('is not so when another process has the run', async () => {
    const { ownership, open, takeOver, lost } = create();
    const run = await open('a');
    standStill(60 * SECOND);
    await takeOver();
    expect(await ownership.isHeld(run)).toBe(false);
    expect(lost).toEqual(['a']);
    expect(await ownership.isHeld(run)).toBe(false);
  });

  it('is asked again when the process stood still while it waited for the answer', async () => {
    const answer = createDoor();
    let calls = 0;
    const { ownership, open, takeOver } = create({
      wrap: ({ owned }) => ({
        owned: async (owner) => {
          const said = await owned(owner);
          if (++calls === 1) await answer.opened;
          return said;
        },
      }),
    });
    const run = await open('a');
    standStill(60 * SECOND);
    const isHeld = ownership.isHeld(run);
    await vi.advanceTimersByTimeAsync(0);
    standStill(60 * SECOND);
    await takeOver();
    answer.open();
    expect(await isHeld).toBe(false);
    expect(calls).toBe(2);
  });

  it('is asked until the store answers', async () => {
    let isDown = true;
    const { ownership, open } = create({
      wrap: ({ heartbeat }) => ({
        heartbeat: async (beat) => {
          if (isDown) throw new Error('no connection');
          return heartbeat(beat);
        },
      }),
    });
    const run = await open('a');
    standStill(60 * SECOND);
    const answered = vi.fn();
    void Promise.resolve(ownership.isHeld(run)).then(answered);
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    expect(answered).not.toHaveBeenCalled();
    isDown = false;
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(answered).toHaveBeenCalledWith(true);
  });

  it('is asked also when the clock was set back', async () => {
    const { ownership, open, heartbeat } = create();
    const run = await open('a');
    standStill(-3_600 * SECOND);
    expect(await ownership.isHeld(run)).toBe(true);
    expect(heartbeat).toHaveBeenCalledTimes(1);
  });

  it('is not so once the run is closed, or the app has stopped', async () => {
    const { ownership, open } = create();
    const [closed, left] = [await open('a'), await open('b')];
    await ownership.close(closed);
    expect(await ownership.isHeld(closed)).toBe(false);
    await ownership.stop();
    expect(await ownership.isHeld(left)).toBe(false);
  });

  it('is still so for a stopped app that has not let go of its runs yet', async () => {
    const closing = createDoor();
    const { ownership, open } = create({
      wrap: ({ close }) => ({
        close: async (run, end) => {
          await closing.opened;
          return close(run, end);
        },
      }),
    });
    const [over, left] = [await open('a'), await open('b')];
    void ownership.settle(over, () => ownership.close(over));
    const stopped = ownership.stop();
    expect(ownership.isHeld(left)).toBe(true);
    closing.open();
    await stopped;
    expect(await ownership.isHeld(left)).toBe(false);
  });

  it('is nothing to ask a store of one process', async () => {
    const { ownership, open, heartbeat } = create({ durable: false });
    const run = await open('a');
    standStill(3_600 * SECOND);
    expect(ownership.isHeld(run)).toBe(true);
    expect(heartbeat).not.toHaveBeenCalled();
  });
});

describe('a run that this process claims back before it knows that it had lost it', () => {
  /** A run that others had meanwhile, as the ledger gave it to this process then and gives it now. */
  const claimedBack = async () => {
    const all = create();
    const former = await all.open('a');
    await all.takeOver(1);
    await vi.advanceTimersByTimeAsync(1);
    const [now] = await all.ownership.claim(10);
    expect([former.epoch, now?.epoch]).toEqual([1, 3]);
    return { ...all, former, now: now as RunRecord };
  };

  it('is lost for who had it, and held for who has it now', async () => {
    const { ownership, lost, now, heartbeat } = await claimedBack();
    expect(lost).toEqual([]);
    const onLost = vi.fn();
    ownership.hold(now, onLost);
    expect(lost).toEqual(['a']);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(5);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('stays with who has it now, whatever the other one still does to it', async () => {
    const { ownership, former, now, inner } = await claimedBack();
    const settled = vi.fn();
    ownership.settled(former).then(settled);
    ownership.hold(now, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledTimes(1);

    ownership.forget(former);
    await expect(ownership.close(former)).rejects.toThrow(RunFencedError);
    const end = vi.fn(async () => {});
    await ownership.settle(former, end);
    expect(end).not.toHaveBeenCalled();
    expect(ownership.isOver(former)).toBe(false);
    expect(await ownership.settleNow(former)).toBe(false);
    expect(ownership.isStray(former)).toBe(false);
    expect(ownership.isStray(now)).toBe(false);
    expect(await inner.get(now.key, 'a')).toMatchObject({ open: true, epoch: 3 });
    expect(vi.getTimerCount()).toBe(1);

    await ownership.close(now);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is found also when the answer to that claim got lost', async () => {
    const { ownership, now } = await claimedBack();
    expect(await ownership.strays()).toEqual([now]);
    ownership.hold(now, () => {});
    expect(await ownership.strays()).toEqual([]);
  });
});

describe('a message for a run', () => {
  const started = async (options: Parameters<typeof create>[0] = {}) => {
    const all = create(options);
    const got: string[] = [];
    const done = new Map<string, () => void>();
    const { run } = await all.ownership.open(
      newRun('a'),
      () => {},
      ({ id }, isDone) => {
        got.push(id);
        done.set(id, isDone);
      },
    );
    const send = (id: string) => all.inner.send(run.key, run.runId, { id, body: { say: id } });
    return { ...all, run, got, send, isDone: (id: string) => done.get(id)?.() };
  };

  it('comes with the sign of life, once, in the order they were sent', async () => {
    const { got, send } = await started();
    await send('first');
    await send('second');
    expect(got).toEqual([]);

    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(got).toEqual(['first', 'second']);
    await send('third');
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(got).toEqual(['first', 'second', 'third']);
  });

  it('is acknowledged with the next one after it was dealt with', async () => {
    const { heartbeat, send, isDone, run, inner, ownership } = await started();
    await send('first');
    await send('second');
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    isDone('first');
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(heartbeat).toHaveBeenLastCalledWith(
      expect.objectContaining({
        acknowledge: [{ run: expect.objectContaining({ runId: 'a' }), id: 'first' }],
      }),
    );
    // Said once, when the store has taken it.
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(heartbeat.mock.lastCall?.[0]).not.toHaveProperty('acknowledge');

    expect(await ownership.close(run)).toMatchObject([{ id: 'second' }]);
    expect(await inner.close(run)).toMatchObject([{ id: 'second' }]);
  });

  it('is acknowledged again when the store did not take it', async () => {
    let isDown = false;
    const { send, isDone, inner, run } = await started({
      wrap: ({ heartbeat }) => ({
        heartbeat: async (beat) => {
          if (isDown) throw new Error('down');
          return heartbeat(beat);
        },
      }),
    });
    await send('first');
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    isDone('first');
    isDown = true;
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    isDown = false;
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(await inner.close(run)).toEqual([]);
  });

  it('is acknowledged with the end of the run, if that comes first', async () => {
    const { send, isDone, ownership, run } = await started();
    await send('first');
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    isDone('first');
    await send('late');
    expect(await ownership.close(run)).toMatchObject([{ id: 'late', body: { say: 'late' } }]);
    // Nothing is left to say it to.
    isDone('first');
  });

  it('is not handed over any more while the run is closed: who closes it gets it', async () => {
    const door = createDoor();
    const { send, ownership, run, got } = await started({
      wrap: ({ close }) => ({
        close: async (...args) => {
          await door.opened;
          return close(...args);
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(SECOND);
    const closed = ownership.close(run);
    await send('late');
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    door.open();
    expect(await closed).toMatchObject([{ id: 'late' }]);
    expect(got).toEqual([]);
  });

  it('is there at once for a run that was taken over', async () => {
    const { send, inner, takeOver, run } = await started();
    await send('first');
    await takeOver();
    await inner.release('other');
    const next = create({ wrap: () => inner });
    const records = await next.ownership.claim(10);
    expect(await next.ownership.sentTo(records)).toMatchObject([{ id: 'first' }]);
    expect(await next.ownership.sentTo([])).toEqual([]);
    expect(records).toMatchObject([{ runId: run.runId, epoch: 3 }]);
  });

  it('waits until somebody goes on with a run that was taken over', async () => {
    const { send, inner, takeOver } = await started();
    await send('first');
    await takeOver();
    await inner.release('other');
    const next = create({ wrap: () => inner });
    const [record] = await next.ownership.claim(10);
    next.ownership.hold(record as RunRecord, () => {});
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    const got = vi.fn();
    next.ownership.hold(record as RunRecord, () => {}, got);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(got.mock.calls).toMatchObject([[{ id: 'first' }, expect.any(Function)]]);
  });
});

describe('something the store has to be told of a run that is over', () => {
  it('is told again until it is taken', async () => {
    const { ownership, open } = create();
    const run = await open('a');
    let calls = 0;
    const end = async (): Promise<void> => {
      if (++calls < 3) throw new Error('no connection');
      await ownership.close(run);
    };
    await ownership.settle(run, end);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(calls).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
    expect(await ownership.count()).toBe(0);
  });

  it('does not matter any more once somebody else has it', async () => {
    const { ownership, open, takeOver } = create();
    const run = await open('a');
    await takeOver();
    const end = vi.fn(() => ownership.close(run));
    await ownership.settle(run, end);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(end).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is looked at again when there is more to do by the time that this is done', async () => {
    const { ownership, open } = create();
    const run = await open('a');
    const answer = createDoor();
    const settling = [
      // It finds nothing to close.
      ownership.settle(run, () => answer.opened),
      ownership.settle(run, () => ownership.close(run)),
    ];
    answer.open();
    await Promise.all(settling);
    expect(await ownership.count()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is settled once all that is to be done then is done', async () => {
    const { ownership, open } = create();
    const run = await open('a');
    const said: string[] = [];
    const settling = ownership.settle(run, async () => {
      await ownership.close(run);
      await vi.advanceTimersByTimeAsync(10);
      said.push('told');
    });
    await ownership.settled(run).then(() => said.push('settled'));
    await settling;
    expect(said).toEqual(['told', 'settled']);
  });

  it('is closed also when somebody has found nothing of it', async () => {
    const { ownership, open } = create();
    const run = await open('a');
    let isDown = true;
    await ownership.settle(run, async () => {
      if (isDown) throw new Error('no connection');
      await ownership.close(run);
    });
    ownership.forget(run);
    isDown = false;
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(await ownership.count()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not keep others waiting that the store would take', async () => {
    const { ownership, open } = create();
    const [bad, good] = [await open('bad'), await open('good')];
    let isDown = true;
    const fail = async (): Promise<void> => {
      throw new Error('no');
    };
    await ownership.settle(bad, fail);
    await ownership.settle(good, async () => {
      if (isDown) return fail();
      await ownership.close(good);
    });
    isDown = false;
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    expect(await ownership.count()).toBe(1);
  });

  it('can be asked for at once', async () => {
    const { ownership, open } = create();
    const run = await open('a');
    expect(await ownership.settleNow(run)).toBe(false);
    let isDown = true;
    await ownership.settle(run, async () => {
      if (isDown) throw new Error('no connection');
      await ownership.close(run);
    });
    expect(await ownership.settleNow(run)).toBe(false);
    isDown = false;
    expect(await Promise.all([ownership.settleNow(run), ownership.settleNow(run)])).toEqual([
      true,
      true,
    ]);
    expect(await ownership.settleNow(run)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is tried once when nobody else is there to take the run', async () => {
    const { ownership, open, logger } = create({ durable: false });
    const end = vi.fn(async () => {
      throw new Error('no');
    });
    await ownership.settle(await open('a'), end);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(end).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      '[m4trix] could not close run a:',
      expect.objectContaining({ message: 'no' }),
    );
  });
});

describe('a run that is left to others by itself', () => {
  /** The run `a` with one that was begun in it, and `b`. */
  const begin = async (options: Parameters<typeof create>[0] = {}) => {
    const it = create(options);
    const [root, other] = [await it.open('a'), await it.open('b')];
    const { run: child } = await it.ownership.open(
      { ...newRun('a/1'), slot: 'none', parent: root },
      () => void it.lost.push('a/1'),
    );
    return { ...it, root, other, child };
  };
  const down = new Error('no connection');

  it('goes with those begun in it, and the others stay', async () => {
    const { ownership, inner, heartbeat, lost, root, other, child } = await begin();
    expect(await ownership.leave(root)).toBe(true);
    for (const run of [root, child]) {
      expect(await inner.get(run.key, run.runId)).toMatchObject({ epoch: 1, claimable: true });
      expect(await ownership.isHeld(run)).toBe(false);
    }
    expect(ownership.isHeld(other)).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(await inner.owned(ownership.owner())).toEqual([other]);
    expect(vi.getTimerCount()).toBe(1);

    expect(await ownership.leave(other)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(lost).toEqual([]);
  });

  it('is no loss, also when a sign of life says so before the ledger has answered', async () => {
    const answer = createDoor();
    const { ownership, lost, root, takeOver } = await begin({
      wrap: ({ releaseRun }) => ({
        releaseRun: async (run) => {
          await releaseRun?.(run);
          await answer.opened;
        },
      }),
    });
    const leaving = ownership.leave(root);
    // It was silent for so long that it looks what it still has.
    await takeOver();
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(lost).toEqual(['b']);
    answer.open();
    expect(await leaving).toBe(true);
    expect(lost).toEqual(['b']);
  });

  it('is told first how those in it have ended, if that was still to be done', async () => {
    let isDown = true;
    const { ownership, inner, root, child } = await begin();
    await ownership.settle(child, async () => {
      if (isDown) throw down;
      await ownership.close(child);
    });
    isDown = false;
    expect(await ownership.leave(root)).toBe(true);
    expect(await inner.get(child.key, child.runId)).toMatchObject({ open: false });
    expect(await inner.get(root.key, root.runId)).toMatchObject({ open: true, claimable: true });
  });

  it('is nothing to give up when all of it is over', async () => {
    const releaseRun = vi.fn(async () => {});
    const { ownership, inner, root, child } = await begin({ wrap: () => ({ releaseRun }) });
    let isDown = true;
    for (const run of [child, root]) {
      await ownership.settle(run, async () => {
        if (isDown) throw down;
        await ownership.close(run);
      });
    }
    isDown = false;
    expect(await ownership.leave(root)).toBe(true);
    expect(await inner.get(root.key, root.runId)).toMatchObject({ open: false });
    expect(releaseRun).not.toHaveBeenCalled();
  });

  it('is left with the rest when the ledger fails, which is said once', async () => {
    const { ownership, inner, logger, root, other } = await begin({
      wrap: () => ({
        releaseRun: async () => {
          throw down;
        },
      }),
    });
    expect(await ownership.leave(root)).toBe(false);
    expect(await ownership.leave(other)).toBe(false);
    expect(logger.error.mock.calls).toEqual([[expect.stringContaining('leave run a to'), down]]);
    expect(await inner.get(root.key, root.runId)).toMatchObject({ claimable: false });
    await ownership.stop();
    expect(await inner.get(root.key, root.runId)).toMatchObject({ claimable: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is left with the rest when the ledger cannot give up one alone', async () => {
    const { ownership, inner, logger, root } = await begin({
      wrap: () => ({ releaseRun: undefined }) as never,
    });
    expect(await ownership.leave(root)).toBe(false);
    expect(ownership.isHeld(root)).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
    await ownership.stop();
    expect(await inner.get(root.key, root.runId)).toMatchObject({ claimable: true });
  });

  it('is nothing to talk about when that fails after all have been left', async () => {
    const answer = createDoor();
    const { ownership, logger, root } = await begin({
      wrap: () => ({
        releaseRun: async () => {
          await answer.opened;
          throw down;
        },
      }),
    });
    const leaving = ownership.leave(root);
    await ownership.stop();
    answer.open();
    expect(await leaving).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
    expect(await ownership.leave(root)).toBe(false);
  });

  it('is that of its namespace: another one may have a run with that id', async () => {
    const { ownership, inner, root } = await begin();
    const key = { namespace: 'principal:bob', contextId: 'c' };
    const { run: theirs } = await ownership.open({ ...newRun('a'), key }, () => {});
    expect(await ownership.leave(root)).toBe(true);
    expect(ownership.isHeld(theirs)).toBe(true);
    expect(await inner.get(key, 'a')).toMatchObject({ claimable: false });
  });
});

describe('a stopped app', () => {
  it('has nothing to say to the store when nothing of it is left', async () => {
    const { ownership, open, release } = create();
    await ownership.close(await open('a'));
    await ownership.stop();
    expect(release).not.toHaveBeenCalled();
  });

  it('tries a last time, and leaves the rest to others at once', async () => {
    const { ownership, open, inner } = create();
    const [first, second] = [await open('a'), await open('b')];
    let isDown = true;
    await ownership.settle(first, async () => {
      if (isDown) throw new Error('no connection');
      await ownership.close(first);
    });
    isDown = false;
    await ownership.stop();
    expect(vi.getTimerCount()).toBe(0);

    expect(await inner.get(first.key, 'a')).toMatchObject({ open: false });
    expect(await inner.get(second.key, 'b')).toMatchObject({ open: true, claimable: true });
  });

  it('gives each its last chance, whatever becomes of the others', async () => {
    const { ownership, open, inner } = create();
    const [bad, good] = [await open('bad'), await open('good')];
    let isDown = true;
    const fail = async (): Promise<void> => {
      throw new Error('no');
    };
    await ownership.settle(bad, fail);
    await ownership.settle(good, () => (isDown ? fail() : ownership.close(good)));
    isDown = false;
    await ownership.stop();
    expect(await inner.get(good.key, 'good')).toMatchObject({ open: false });
    expect(await ownership.claim(10)).toEqual([]);
  });

  it('does not fail when the store does', async () => {
    const { ownership, open, logger } = create({
      wrap: () => ({
        release: async () => {
          throw new Error('no connection');
        },
      }),
    });
    await open('a');
    await ownership.stop();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a run that is given up while the ledger is asked for it', () => {
  it('leaves nothing behind once it is closed', async () => {
    const answer = createDoor();
    const { ownership, heartbeat, inner } = create({
      wrap: ({ open }) => ({
        open: async (run) => {
          await answer.opened;
          return open(run);
        },
      }),
    });
    const opening = ownership.open(newRun('a'), () => {});
    ownership.forget(newRun('a'));
    answer.open();
    const { run } = await opening;
    expect(ownership.isStray(run)).toBe(false);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(1);

    await ownership.close(run);
    expect((await inner.get(run.key, 'a'))?.open).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('has no timer when it was closed while somebody tried in vain to close it', async () => {
    const { ownership, inner } = create({
      wrap: ({ open }) => ({
        open: async (run) => {
          await open(run);
          throw new Error('the answer was lost');
        },
      }),
    });
    await expect(ownership.open(newRun('a'), () => {})).rejects.toThrow('the answer was lost');
    await ownership.settle(newRun('a'), async () => {
      await ownership.close({ ...newRun('a'), epoch: 1, owner: ownership.owner() });
      throw new Error('the answer was lost');
    });
    expect((await inner.get(newRun('a').key, 'a'))?.open).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a run of this process that nobody here knows of', () => {
  it('is one whose opening was given up', async () => {
    const { ownership, open, ledger, inner } = create();
    const known = await open('known');
    const { owner } = (await inner.get(known.key, 'known')) as { owner: string };
    const stray = await ledger.open({ ...newRun('stray'), owner, leaseMs: 1, network: 'network' });
    const other = await ledger.open({
      ...newRun('x'),
      owner: 'other',
      leaseMs: 1,
      network: 'network',
    });

    expect(ownership.isStray(stray.run)).toBe(true);
    expect(ownership.isStray(other.run)).toBe(false);
    expect(ownership.isStray((await inner.get(known.key, 'known')) as never)).toBe(false);
    expect((await ownership.strays()).map(({ runId }) => runId)).toEqual(['stray']);
  });

  it('is not one that is being opened, until that is given up', async () => {
    let isFirst = true;
    const { ownership, inner } = create({
      wrap: ({ open }) => ({
        open: async (run) => {
          const answer = await open(run);
          if (isFirst) throw new Error('the answer was lost');
          return answer;
        },
      }),
    });
    await expect(ownership.open(newRun('a'), () => {})).rejects.toThrow('the answer was lost');
    const record = await inner.get(newRun('a').key, 'a');
    expect(ownership.isStray(record as never)).toBe(false);
    expect(await ownership.strays()).toEqual([]);
    isFirst = false;

    ownership.forget(newRun('a'));
    expect(ownership.isStray(record as never)).toBe(true);
  });

  it('is one that it has claimed without knowing, while it still tries to open it', async () => {
    let isAway = true;
    const { ownership, open, takeOver } = create({
      wrap: ({ open }) => ({
        open: async (run) => {
          const answer = await open(run);
          if (isAway) throw new Error('the answer got lost');
          return answer;
        },
      }),
    });
    await expect(open('a')).rejects.toThrow('lost');
    await takeOver(1);
    await vi.advanceTimersByTimeAsync(10);
    isAway = false;
    // As when that answer gets lost, too.
    const claimed = await ownership.claim(10);
    expect(claimed).toMatchObject([{ runId: 'a', epoch: 3 }]);
    expect(await ownership.strays()).toEqual(claimed);
    ownership.hold(claimed[0] as RunRecord, () => {});
    expect(await ownership.strays()).toEqual([]);
  });
});
