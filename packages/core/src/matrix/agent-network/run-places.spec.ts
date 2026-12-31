import { Effect } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import { createAskers } from './askers.js';
import type { Envelope } from './envelope.js';
import { createEventPlane } from './event-plane.js';
import { FAKED } from './fake-clock.spec-helper.js';
import type { TrackedRun } from './plane-internals.js';
import { runDataOf } from './run-data.js';
import { ConversationBusyError, RunIdInUseError } from './run-errors.js';
import { resolveRunLimits } from './run-lifecycle.js';
import { createRunPlaces, type PlaceRequest } from './run-places.js';
import type { RunInTree } from './run-records.js';
import { createRunRegistry } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { boundStore, StoreTimeoutError } from './stores/bounded-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { createProcessRunLedger } from './stores/process-run-ledger.js';
import { RunFencedError, type RunLedger, type RunRecord } from './stores/run-ledger.js';

/** What a test says of a run. */
type RunOptions = Partial<PlaceRequest> & {
  /** How long it takes until it is over when it is cancelled. Default: it is at once. */
  readonly untilCancelled?: Promise<void>;
};

/**
 * What is hard to bring about with a network: what happens while the ledger, which will be a
 * database one day, has not answered. The rest is in `when-busy.*.integration.spec.ts`.
 */

const plane = Effect.runSync(createEventPlane({ network: AgentNetwork.setup(() => {}) }));
const contextId = 'c';

const eventOf = (runId: string, name = 'go'): Envelope & StoredEvent => ({
  name,
  meta: { runId, contextId, eventId: `${runId}-${name}`, ts: 0 },
  payload: {},
});

function gate() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

function createPlaces(
  wrap: (ledger: RunLedger) => Partial<RunLedger> = () => ({}),
  shared?: RunLedger,
) {
  const stored: string[] = [];
  const ledger =
    shared ??
    createProcessRunLedger({
      append: async (_, { meta, name }) => void stored.push(`${meta.runId} ${name}`),
    });
  const registry = createRunRegistry();
  const places = createRunPlaces({
    ledger: { ...ledger, ...wrap(ledger) },
    leaseMs: 30_000,
    store: createInMemoryNetworkStore(),
    logger: { error: () => {}, warn: () => {} },
    registry,
    channels: () => ['main'],
    network: () => 'network',
  });

  /** A run that asks for its place when `take` is called, and is over once it is cancelled. */
  function run(runId: string, { untilCancelled, ...options }: RunOptions = {}) {
    let isOver = false;
    const over = gate();
    const end = (): void => {
      isOver = true;
      over.open();
    };
    const cancelled: string[] = [];
    const positions: number[] = [];
    const place = places.claim({
      meta: { runId, contextId },
      principalId: undefined,
      event: eventOf(runId),
      data: runDataOf({
        event: eventOf(runId),
        principalId: undefined,
        until: undefined,
        limits: resolveRunLimits(),
        timeouts: {},
        begun: undefined,
        agents: [],
      }),
      policy: 'queue',
      isAlone: false,
      isIdGiven: false,
      parent: undefined,
      isOver: () => isOver,
      ended: () => over.opened,
      onWaiting: (position) => void positions.push(position),
      steerer: undefined,
      onLost: () => {},
      ...options,
    });
    const tracked: TrackedRun = {
      outcome: () =>
        isOver ? { status: 'cancelled', payload: { reason: 'requested' } } : undefined,
      elsewhere: () => undefined,
      isDuplicate: () => false,
      isHandedOver: () => false,
      accepted: Effect.void,
      awaitStored: Effect.void,
      neverBegan: () => false,
      steerer: undefined,
      askers: createAskers(),
      awaitTurn: Effect.void,
      awaitEnd: Effect.never,
      awaitConcluded: Effect.never,
      awaitSettled: Effect.void,
      refuse: Effect.void,
      cancel: (reason) =>
        Effect.sync(() => {
          if (isOver || cancelled.length > 0) return false;
          cancelled.push(reason);
          if (untilCancelled) untilCancelled.then(end);
          else end();
          return true;
        }),
      // It is over once its test closes it.
      endAtStart: (why) => void cancelled.push(why() as string),
      listen: () => () => {},
      writing: () => undefined,
      takeAnswer: () => false,
      returnAnswer: () => {},
      behind: () => undefined,
      hold: () => () => {},
      setPrincipal: () => {},
      awaitAnswer: () => () => {},
      supervise: () => Effect.void,
    };
    const leave = registry.add({
      plane,
      meta: { runId, contextId },
      principalId: undefined,
      run: tracked,
      isChild: false,
      place,
    });
    return {
      place,
      leave,
      end,
      cancelled,
      positions,
      take: () => place.take(() => place.open(eventOf(runId))),
      close: async () => {
        end();
        await place.close(eventOf(runId, 'end'));
        leave();
        place.passOn();
      },
    };
  }
  return { ledger, places, run, stored };
}

const sharedLedger = () => createInMemoryNetworkStore({ durable: true }).runs as RunLedger;
const inUse = expect.any(RunIdInUseError);
const nothingLeft = { open: 0, inLine: 0 };

describe('a run that is over while the ledger is asked', () => {
  test('gets no place, and whoever is behind it has its turn', async () => {
    const asked = gate();
    const answer = gate();
    const { places, run } = createPlaces((ledger) => ({
      open: async (input) => {
        if (input.runId === 'b') {
          asked.open();
          await answer.opened;
        }
        return ledger.open(input);
      },
    }));
    const [a, b, c] = [run('a'), run('b'), run('c')];
    expect(await a.take()).toBe(true);
    const taking = [b.take(), c.take()];
    await asked.opened;
    b.end();
    answer.open();
    expect(await taking[0]).toBe(false);
    // It was never told that it waits.
    expect(b.positions).toEqual([]);
    await a.close();
    expect(await taking[1]).toBe(true);
    await c.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('never asks when it was over before, also one that need not wait', async () => {
    const { places, run, stored } = createPlaces();
    for (const options of [{ isAlone: true }, { policy: 'parallel' }, {}] as const) {
      const a = run('a', options);
      a.end();
      expect(await a.take()).toBe(false);
      expect(a.place.hasBegun()).toBe(false);
    }
    expect(stored).toEqual([]);
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

describe('a run that is over', () => {
  test('while one in its way is ended, whose process is gone, asks no more', async () => {
    const asked = gate();
    const answer = gate();
    const { ledger, places, run } = createPlaces((ledger) => ({
      open: async (input) => {
        const { status, run } = await ledger.open(input);
        return { status, run: { ...run, claimable: status === 'busy' } };
      },
      claim: async (options) => {
        asked.open();
        await answer.opened;
        return ledger.claim(options);
      },
    }));
    const gone = eventOf('gone');
    const key = { namespace: 'anonymous', contextId };
    const { run: opened } = await ledger.open({
      ...{ key, runId: 'gone', start: gone, slot: 'exclusive', data: {} },
      ...{ owner: 'other', leaseMs: 1, network: 'network' },
    });
    const a = run('a');
    const taking = a.take();
    await asked.opened;
    a.end();
    await ledger.close(opened, { event: eventOf('gone', 'end') });
    answer.open();
    expect(await taking).toBe(false);
    a.leave();
    expect(await ledger.get(key, 'a')).toBeUndefined();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('is closed when the ledger opens it just after it said that there is no such run', async () => {
    const [opening, asked, answer] = [gate(), gate(), gate()];
    const { ledger, places, run } = createPlaces((ledger) => {
      const open: RunLedger['open'] = async (input) => {
        await opening.opened;
        await ledger.open(input);
        throw new Error('the answer was lost');
      };
      const store = { ...createInMemoryNetworkStore(), runs: { ...ledger, open } };
      let isFirst = true;
      return {
        open: boundStore(store, 10).runs?.open,
        get: async (...of) => {
          const record = await ledger.get(...of);
          if (!isFirst) return record;
          isFirst = false;
          asked.open();
          await answer.opened;
          return record;
        },
      };
    });
    const a = run('a');
    await expect(a.take()).rejects.toThrow(StoreTimeoutError);
    a.end();
    const leaving = a.place.abandon();
    await asked.opened;
    opening.open();
    // Until it is known that this call has failed as well.
    await new Promise((resolve) => setTimeout(resolve, 0));
    answer.open();
    await leaving;
    a.leave();
    const key = { namespace: 'anonymous', contextId };
    expect(await ledger.get(key, 'a')).toMatchObject({ open: false });
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test.each([
    ['one of this process', undefined, undefined],
    ['that others read as well', sharedLedger(), { status: 'failed' }],
  ])('and that nobody ends here any more is closed when the ledger opens it all the same: %s', async (_, shared, result) => {
    const asked = gate();
    const answer = gate();
    const { ledger, places, run } = createPlaces(
      (ledger) => ({
        open: async (input) => {
          const opened = await ledger.open(input);
          if (input.runId === 'a') {
            asked.open();
            await answer.opened;
          }
          return opened;
        },
      }),
      shared,
    );
    const [a, b] = [run('a'), run('b')];
    const taking = [a.take(), b.take()];
    await asked.opened;
    a.end();
    a.place.lose();
    answer.open();
    await expect(taking[0]).rejects.toThrow(RunFencedError);
    a.leave();
    expect(await taking[1]).toBe(true);
    await b.close();
    // Who reads of it elsewhere has to find an end.
    const record = await ledger.get({ namespace: 'anonymous', contextId }, 'a');
    expect(record).toMatchObject({ open: false, ...(result && { result }) });
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

describe('a run id that is taken', () => {
  test('is refused, whether the run would have to wait or not', async () => {
    const { places, run } = createPlaces();
    const a = run('a');
    await a.take();
    await a.close();
    const b = run('b');
    await b.take();
    const isIdGiven = true;
    await expect(run('a', { isIdGiven, policy: 'parallel' }).take()).rejects.toEqual(inUse);
    await expect(run('a', { isIdGiven, isAlone: true }).take()).rejects.toEqual(inUse);
    // Behind another one in line it does not ask for the place yet.
    const c = run('c');
    const waiting = c.take();
    await expect(run('a', { isIdGiven }).take()).rejects.toEqual(inUse);
    await b.close();
    await waiting;
    await c.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('is refused before anybody is interrupted for it', async () => {
    const { places, run } = createPlaces();
    const a = run('a');
    await a.take();
    await a.close();
    const b = run('b');
    await b.take();
    const again = run('a', { isIdGiven: true, policy: 'interrupt' });
    await expect(again.take()).rejects.toEqual(inUse);
    const c = run('c');
    const waiting = c.take();
    const third = run('a', { isIdGiven: true, policy: 'interrupt' });
    await expect(third.take()).rejects.toEqual(inUse);
    expect([b.cancelled, c.cancelled]).toEqual([[], []]);
    await b.close();
    expect(await waiting).toBe(true);
    await c.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

test('a run that waits lets go of itself alone when this process carries the same one on', async () => {
  vi.useFakeTimers({ toFake: [...FAKED] });
  try {
    const shared = sharedLedger();
    const gone = createPlaces(undefined, shared);
    await gone.run('a').take();
    const record = await shared.get({ namespace: 'anonymous', contextId }, 'a');
    vi.clearAllTimers();
    const beats: string[] = [];
    const { run } = createPlaces(
      (ledger) => ({
        heartbeat: async (input) => {
          beats.push(input.owner);
          return ledger.heartbeat(input);
        },
      }),
      shared,
    );
    const waiting = run('a');
    run('a', { held: { ...(record as RunRecord), epoch: 2 } });
    waiting.place.lose();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(beats).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

test('a run that was refused is not interrupted before it could say so', async () => {
  const { places, run } = createPlaces();
  const a = run('a');
  await a.take();
  await a.close();
  const b = run('b');
  await b.take();
  const again = run('a', { isIdGiven: true });
  await expect(again.take()).rejects.toEqual(inUse);
  const c = run('c', { policy: 'interrupt' });
  const taking = c.take();
  expect([b.cancelled, again.cancelled]).toEqual([['interrupted'], []]);
  await b.close();
  expect(await taking).toBe(true);
  await c.close();
  expect(await places.inspect()).toEqual(nothingLeft);
});

test('one whose conversation was made for it waits all the same when others are there', async () => {
  const { places, run } = createPlaces();
  const a = run('a');
  await a.take();
  const b = run('b', { isAlone: true });
  const taking = b.take();
  await expect.poll(() => b.positions).toEqual([1]);
  expect(places.waitingIn({ namespace: 'anonymous', contextId })).toEqual([eventOf('b')]);
  await a.close();
  expect(await taking).toBe(true);
  await b.close();
  expect(places.waitingIn({ namespace: 'anonymous', contextId })).toEqual([]);
});

describe('a run that cannot be looked up at once', () => {
  /** `a` waits for its turn behind another one. The first `failures` lookups for it fail. */
  const start = async (failures: number) => {
    let left = failures;
    const find = vi.fn();
    const all = createPlaces((ledger) => ({
      find: async (by) => {
        find();
        if (left-- > 0) throw new Error('not now');
        return ledger.find(by);
      },
    }));
    const other = all.run('other');
    await other.take();
    const a = all.run('a', { idempotencyKey: 'a' });
    return { ...all, find, other, a, taking: a.take() };
  };

  test('is looked up again', async () => {
    const { places, find, other, a, taking } = await start(2);
    await vi.waitFor(() => expect(find).toHaveBeenCalledTimes(3));
    await other.close();
    expect(await taking).toBe(true);
    await a.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('fails when that is of no use', async () => {
    const { find, taking } = await start(3);
    await expect(taking).rejects.toThrow('not now');
    expect(find).toHaveBeenCalledTimes(3);
  });

  test('is not looked up again when it is over', async () => {
    const { find, a, taking } = await start(3);
    a.end();
    await expect(taking).rejects.toThrow('not now');
    expect(find).toHaveBeenCalledTimes(1);
  });
});

describe('a run that interrupts, and is interrupted while its id is looked up', () => {
  test('leaves those alone that came after it', async () => {
    const looked = gate();
    const { places, run } = createPlaces((ledger) => ({
      find: async (runId) => {
        await looked.opened;
        return ledger.find(runId);
      },
    }));
    const a = run('a');
    await a.take();
    const b = run('b');
    const waiting = b.take();
    const late = run('late', { policy: 'interrupt', isIdGiven: true });
    const lateTaking = late.take();
    const c = run('c', { policy: 'interrupt' });
    const taking = c.take();
    const d = run('d');
    const last = d.take();
    for (const { cancelled } of [a, b, late]) expect(cancelled).toEqual(['interrupted']);
    looked.open();
    expect([c.cancelled, d.cancelled]).toEqual([[], []]);
    await a.close();
    // Those that waited have their turn, and end there.
    expect(await waiting).toBe(true);
    await b.close();
    expect(await lateTaking).toBe(true);
    await late.close();
    expect(await taking).toBe(true);
    await c.close();
    expect(await last).toBe(true);
    await d.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('also when nobody is in line any more', async () => {
    const looked = gate();
    const { places, run } = createPlaces((ledger) => ({
      find: async (runId) => {
        await looked.opened;
        return ledger.find(runId);
      },
    }));
    const a = run('a');
    await a.take();
    const b = run('b');
    const waiting = b.take();
    const late = run('late', { policy: 'interrupt', isIdGiven: true });
    const lateTaking = late.take();
    const c = run('c', { policy: 'interrupt' });
    const taking = c.take();
    c.end();
    await a.close();
    expect(await Promise.all([waiting, taking])).toEqual([true, false]);
    await b.close();
    looked.open();
    expect(await lateTaking).toBe(true);
    await late.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

test('one that interrupts leaves a parallel one alone that came after it, and waits for it', async () => {
  const asked: string[] = [];
  const { places, run } = createPlaces((ledger) => ({
    open: (input) => {
      asked.push(input.runId);
      return ledger.open(input);
    },
  }));
  const stopped = gate();
  const a = run('a', { untilCancelled: stopped.opened });
  await a.take();
  const before = run('before', { policy: 'parallel' });
  await before.take();
  const b = run('b', { policy: 'interrupt' });
  const taking = b.take();
  const after = run('after', { policy: 'parallel' });
  expect(await after.take()).toBe(true);
  await expect.poll(() => b.positions).toEqual([1]);
  expect([a.cancelled, before.cancelled]).toEqual([['interrupted'], ['interrupted']]);
  await before.close();
  await a.close();
  // It asks again each time that one is over, and somebody is still there.
  await expect.poll(() => asked.filter((runId) => runId === 'b')).toHaveLength(3);
  expect(after.cancelled).toEqual([]);
  await after.close();
  expect(await taking).toBe(true);
  await b.close();
  expect(await places.inspect()).toEqual(nothingLeft);
});

test('one that interrupts waits for the answer that one before it still gets from the ledger', async () => {
  const arrived = gate();
  const { places, run, stored } = createPlaces((ledger) => ({
    open: async (input) => {
      if (input.runId === 'a') await arrived.opened;
      return ledger.open(input);
    },
  }));
  const a = run('a');
  const first = a.take();
  const b = run('b', { policy: 'interrupt' });
  const second = b.take();
  const c = run('c');
  const third = c.take();
  expect(a.cancelled).toEqual(['interrupted']);
  await new Promise((resolve) => setTimeout(resolve, 5));
  // The ledger may begin that one yet, which it would not do any more once another one is there.
  expect(stored).toEqual([]);
  arrived.open();
  await first;
  await a.close();
  expect(await second).toBe(true);
  await b.close();
  expect(await third).toBe(true);
  await c.close();
  expect(stored).toEqual(['a go', 'a end', 'b go', 'b end', 'c go', 'c end']);
  expect(await places.inspect()).toEqual(nothingLeft);
});

test('one that is interrupted before it was told that it waits is not told any more', async () => {
  const asked = gate();
  const answer = gate();
  const { places, run } = createPlaces((ledger) => ({
    open: async (input) => {
      if (input.runId === 'b') {
        asked.open();
        await answer.opened;
      }
      return ledger.open(input);
    },
  }));
  const a = run('a');
  await a.take();
  const b = run('b');
  const waiting = b.take();
  await asked.opened;
  const c = run('c', { policy: 'interrupt' });
  const taking = c.take();
  answer.open();
  await expect.poll(() => c.positions).toEqual([1]);
  await a.close();
  expect(await waiting).toBe(true);
  expect(b.positions).toEqual([]);
  await b.close();
  expect(await taking).toBe(true);
  await c.close();
  expect(await places.inspect()).toEqual(nothingLeft);
});

test('a run begun in another one may wait behind one that is about to be gone', async () => {
  const { places, run } = createPlaces();
  const a = run('a');
  await a.take();
  const b = run('b');
  const above = { meta: { runId: 'above', contextId: 'other' }, run: {} } as RunInTree;
  const child = run('child', { parent: above });
  // Its plane is shut down: nobody finds it any more, but it has not left the line.
  b.leave();
  const taking = child.take();
  await expect.poll(() => child.positions).toEqual([2]);
  await b.place.abandon();
  expect(child.positions).toEqual([2, 1]);
  await a.close();
  expect(await taking).toBe(true);
  await child.close();
  expect(await places.inspect()).toEqual(nothingLeft);
});

test('one that is interrupted while it waits interrupts nobody any more', async () => {
  vi.useFakeTimers({ toFake: [...FAKED] });
  const asked = gate();
  const { ledger, run } = createPlaces((ledger) => ({
    open: async (input) => {
      if (input.runId === 'b') await asked.opened;
      return ledger.open(input);
    },
  }));
  // Of another process, so it looks again and again.
  const key = { namespace: 'anonymous', contextId };
  const other = { key, runId: 'other', owner: 'other', leaseMs: 60_000, network: 'network' };
  await ledger.open({ ...other, slot: 'exclusive', data: { start: { eventId: 'o', name: 'go' } } });
  const b = run('b', { policy: 'interrupt' });
  const interrupted = b.take();
  const c = run('c', { policy: 'interrupt' });
  const taking = c.take();
  expect(b.cancelled).toEqual(['interrupted']);
  asked.open();
  await vi.advanceTimersByTimeAsync(10_000);
  expect([b.cancelled, c.cancelled]).toEqual([['interrupted'], []]);
  // It has not had its turn, and somebody stops it.
  b.end();
  expect(await interrupted).toBe(false);
  c.end();
  expect(await taking).toBe(false);
  vi.useRealTimers();
});

test('one that this process has lost begins no other one, and takes no event', async () => {
  const { places, run, stored } = createPlaces();
  const a = run('a');
  await a.take();
  const above = {
    meta: { runId: 'a', contextId: 'other' },
    run: { place: a.place } as RunInTree['run'],
  };
  const child = run('child', { parent: above, isAlone: true, policy: 'parallel' });
  const waiting = run('waiting', { policy: 'steer' });
  a.place.lose();
  await expect(child.take()).rejects.toThrow(RunFencedError);
  await expect(a.place.takeFrom(waiting.place, eventOf('waiting'))).rejects.toThrow(RunFencedError);
  expect(stored).toEqual(['a go']);
  for (const it of [child, waiting]) it.end();
  await waiting.place.abandon();
  expect((await places.inspect()).inLine).toBe(0);
});

test('a position never goes up', async () => {
  const stored = gate();
  const { places, run } = createPlaces((ledger) => ({
    open: async (input) => {
      const answer = await ledger.open(input);
      if (input.runId === 'a') await stored.opened;
      return answer;
    },
  }));
  const a = run('a');
  const taking = a.take();
  const b = run('b');
  const waiting = b.take();
  expect(b.positions).toEqual([1]);
  // It is in the way of who waits, but `a` is about to begin.
  const beside = run('beside', { policy: 'parallel' });
  await beside.take();
  const c = run('c');
  const last = c.take();
  stored.open();
  await taking;
  await a.close();
  await beside.close();
  await waiting;
  await b.close();
  await last;
  await c.close();
  expect(b.positions).toEqual([1]);
  expect(c.positions).toEqual([...c.positions].sort().reverse());
  expect(c.positions.at(-1)).toBe(1);
  expect(await places.inspect()).toEqual(nothingLeft);
});

describe('runs of one request', () => {
  test('wait for their turn together, and go on next to each other then', async () => {
    const { places, run } = createPlaces();
    const a = run('a');
    await a.take();
    const first = run('first');
    const second = run('second', { together: [first.place] });
    const third = run('third', { together: [first.place, second.place] });
    const next = run('next');
    const all = [first, second, third, next];
    const taking = all.map((it) => it.take());
    await expect.poll(() => all.map(({ positions }) => positions)).toEqual([[1], [2], [3], [4]]);
    expect(places.waitingIn({ namespace: 'anonymous', contextId })).toHaveLength(4);

    await a.close();
    expect(await Promise.all(taking.slice(0, 3))).toEqual([true, true, true]);
    // Who comes next waits for all of them.
    await first.close();
    await third.close();
    expect(next.place.isWaiting()).toBe(true);
    await second.close();
    expect(await taking[3]).toBe(true);
    await next.close();
    expect(next.positions).toEqual([4, 3, 2, 1]);
    expect(all.flatMap(({ cancelled }) => cancelled)).toEqual([]);
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('one that comes later goes on at once, past others that wait', async () => {
    const { places, run } = createPlaces();
    const first = run('first');
    await first.take();
    const next = run('next');
    const waiting = next.take();
    await expect.poll(() => next.positions).toEqual([1]);
    const second = run('second', { together: [first.place] });
    expect(await second.take()).toBe(true);
    await first.close();
    expect(next.place.isWaiting()).toBe(true);
    // The first is over, one of them goes on.
    const third = run('third', { together: [first.place, second.place] });
    expect(await third.take()).toBe(true);
    await second.close();
    await third.close();
    expect(await waiting).toBe(true);
    await next.close();
    // All of them are over, so this one is on its own.
    const other = run('other');
    await other.take();
    const late = run('late', { together: [first.place, second.place, third.place] });
    const taking = late.take();
    await expect.poll(() => late.positions).toEqual([1]);
    await other.close();
    expect(await taking).toBe(true);
    await late.close();
    expect([second.positions, third.positions]).toEqual([[], []]);
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test.each<RunOptions>([
    {},
    { isAlone: true },
    { policy: 'parallel' },
    { policy: 'interrupt' },
    { policy: 'reject' },
  ])('do not wait for each other, whoever is asked first and whatever %o says', async (options) => {
    const stored = gate();
    const { places, run } = createPlaces((ledger) => ({
      open: async (input) => {
        // A database, that takes its time with the first one.
        if (input.runId === 'first') await stored.opened;
        return ledger.open(input);
      },
    }));
    const first = run('first', options);
    const second = run('second', { ...options, isAlone: false, together: [first.place] });
    const taking = [first.take(), second.take()];
    stored.open();
    expect(await Promise.all(taking)).toEqual([true, true]);
    for (const { positions, cancelled } of [first, second]) {
      expect([positions, cancelled]).toEqual([[], []]);
    }
    await first.close();
    await second.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('those that are left keep their turn when the first is over before it began', async () => {
    const { places, run } = createPlaces();
    const a = run('a');
    await a.take();
    const first = run('first');
    const second = run('second', { together: [first.place] });
    const next = run('next');
    const taking = [first, second, next].map((it) => it.take());
    await expect.poll(() => next.positions).toEqual([3]);
    first.end();
    expect(await taking[0]).toBe(false);
    expect([second.positions, next.positions]).toEqual([
      [2, 1],
      [3, 2],
    ]);
    await a.close();
    expect(await taking[1]).toBe(true);
    expect(next.place.isWaiting()).toBe(true);
    await second.close();
    expect(await taking[2]).toBe(true);
    await next.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('are refused together, and interrupted together', async () => {
    const { places, run } = createPlaces();
    const a = run('a');
    await a.take();
    const refused = run('refused', { policy: 'reject' });
    const refusedToo = run('refused too', { policy: 'reject', together: [refused.place] });
    const answers = await Promise.allSettled([refused.take(), refusedToo.take()]);
    expect(answers).toMatchObject([
      { reason: expect.any(ConversationBusyError) },
      { reason: expect.any(ConversationBusyError) },
    ]);

    const first = run('first');
    const second = run('second', { together: [first.place] });
    const last = run('last', { policy: 'interrupt' });
    // It has the turn of the first, so it came before the last one, too.
    const third = run('third', { together: [first.place, second.place] });
    const taking = [first, second, third, last].map((it) => it.take());
    await a.close();
    // They have their turn together, too, and end there.
    expect(await Promise.all(taking.slice(0, 3))).toEqual([true, true, true]);
    expect(last.place.isPending()).toBe(true);
    for (const it of [first, second, third]) await it.close();
    expect(await taking[3]).toBe(true);
    await last.close();
    expect([first, second, third].map(({ cancelled }) => cancelled)).toEqual(
      Array(3).fill(['interrupted']),
    );
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('interrupt together: the second leaves the first alone, also when that waits', async () => {
    const { places, run } = createPlaces();
    const stopped = gate();
    const a = run('a', { untilCancelled: stopped.opened });
    await a.take();
    const policy = 'interrupt';
    const first = run('first', { policy });
    const second = run('second', { policy, together: [first.place] });
    const taking = [first.take(), second.take()];
    await expect.poll(() => [first.positions, second.positions]).toEqual([[1], [2]]);
    stopped.open();
    await a.close();
    expect(await Promise.all(taking)).toEqual([true, true]);
    expect([a, first, second].map(({ cancelled }) => cancelled)).toEqual([['interrupted'], [], []]);
    await first.close();
    await second.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

test('the error names the run in the way, one in line when nobody has the place yet', async () => {
  const { run } = createPlaces();
  run('a');
  const refused = run('b', { policy: 'reject' }).take();
  await expect(refused).rejects.toBeInstanceOf(ConversationBusyError);
  await expect(refused).rejects.toMatchObject({ contextId, runId: 'a' });
});
