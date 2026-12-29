import { describe, expect, it, vi } from 'vitest';
import type { Envelope } from './envelope.js';
import {
  contextId,
  createDoor,
  Dig,
  Go,
  key,
  type Logic,
  listen,
  MINUTE,
  open,
  Step,
  sharedStore,
  soon,
  startProcess,
  useFakeProcesses,
} from './processes.spec-helper.js';
import { breakableConnection, connectionTo } from './stores/connection.spec-helper.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';
import type { WhenBusy } from './when-busy.js';
import { names } from './when-busy.spec-helper.js';

/**
 * Several processes with one store, one of which dies, or is cut off from it: nobody waits for a run
 * that nobody works on.
 */

useFakeProcesses();

const SECOND = 1_000;

const abandoned = {
  status: 'failed',
  payload: {
    error: {
      kind: 'abandoned',
      name: 'RunAbandonedError',
      message: 'The run was abandoned: the server it was on stopped, or was silent for too long',
    },
  },
};

/** An agent that says one thing and then nothing, until it is stopped. */
const silent: Logic = async ({ emit, signal }) => {
  emit(Step.make({ n: 1 }));
  await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
};
const quick: Logic = async ({ emit }) => emit(Step.make({ n: 2 }));

/** A process whose store can be out of reach. */
async function startCuttable(shared: ReturnType<typeof sharedStore>, logic: Logic, options = {}) {
  const { store, cut, mend } = breakableConnection(shared.store);
  const process = await startProcess({ ...shared, store }, logic, options);
  return { ...process, cut, mend };
}

const eventsOf = async (shared: ReturnType<typeof sharedStore>, of = key) =>
  (await shared.store.readContext(of)).events;

describe('a run whose process is gone', () => {
  /** A process with a silent run, which is cut off. */
  async function goneRun(logic = silent, options = {}) {
    const shared = sharedStore();
    const gone = await startCuttable(shared, logic, options);
    const run = await gone.app.start(Go.make({}), { contextId, runId: 'gone' });
    await vi.waitFor(async () => expect((await shared.stored()).length).toBeGreaterThan(1));
    gone.cut();
    return { shared, gone, run };
  }

  it.each<[WhenBusy]>([
    ['queue'],
    ['reject'],
    ['interrupt'],
  ])('is ended as abandoned by who finds it in its way (whenBusy: %s)', async (whenBusy) => {
    const { shared } = await goneRun();
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    const other = await startProcess(shared, quick);

    const run = await soon(other.app.start(Go.make({}), { contextId, whenBusy }));
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });

    const stored = await eventsOf(shared);
    expect(names(stored)).toEqual([
      'go',
      'step',
      'm4trix:run.failed',
      'go',
      'step',
      'm4trix:run.completed',
    ]);
    expect(stored[2]).toEqual({
      name: 'm4trix:run.failed',
      meta: {
        runId: 'gone',
        contextId,
        eventId: expect.any(String),
        ts: expect.any(Number),
        depth: 0,
      },
      payload: abandoned.payload,
      channels: ['main'],
    });
    expect(await shared.runs.get(key, 'gone')).toMatchObject({ open: false, result: abandoned });
    expect(other.warn.mock.calls).toEqual([
      [
        '[m4trix] ended run gone as failed (abandoned): the process that had it is gone, or ' +
          'was silent for longer than its lease.',
      ],
    ]);
  });

  it('is left alone for as long as its lease', async () => {
    const { shared } = await goneRun();
    const other = await startProcess(shared, quick);
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    await expect(
      soon(other.app.start(Go.make({}), { contextId, whenBusy: 'reject' })),
    ).rejects.toMatchObject({ _tag: 'ConversationBusyError', runId: 'gone' });

    const startedAt = Date.now();
    const run = await soon(other.app.start(Go.make({}), { contextId }));
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    expect(Date.now() - startedAt).toBeLessThan(15 * SECOND);
    expect(names(await eventsOf(shared)).slice(2, 4)).toEqual(['m4trix:run.failed', 'go']);
  });

  it('takes the runs begun in it along, which end before it', async () => {
    const { shared } = await goneRun(
      async ({ start }) => void (await start(Dig.make({}), { contextId: 'cellar' })),
      { digs: silent },
    );
    const cellar = { ...key, contextId: 'cellar' };
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    const other = await startProcess(shared, quick);
    const closed: string[] = [];
    const { close } = shared.runs;
    vi.spyOn(shared.runs, 'close').mockImplementation(async (run, end) => {
      if (end?.event?.name === 'm4trix:run.failed') closed.push(run.key.contextId);
      return close(run, end);
    });
    const run = await soon(other.app.start(Go.make({}), { contextId: 'cellar' }));
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });

    expect(closed).toEqual(['cellar', contextId]);
    const [child, , end] = await eventsOf(shared, cellar);
    expect(end).toMatchObject({ name: 'm4trix:run.failed', meta: { parentRunId: 'gone' } });
    expect(child?.meta.parentRunId).toBe('gone');
    expect(other.warn).toHaveBeenCalledTimes(1);
  });

  it('is found by all who are in its way, and ended once', async () => {
    const { shared } = await goneRun();
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    const others = [await startProcess(shared, quick), await startProcess(shared, quick)];
    const runs = await soon(
      Promise.all(
        [0, 1, 0, 1].map((of) => others[of]?.app.start(Go.make({}), { contextId }) as never),
      ) as Promise<Array<{ outcome: () => Promise<unknown> }>>,
    );
    for (const run of runs) {
      expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    }
    const ends = (await eventsOf(shared)).filter(({ meta }) => meta.runId === 'gone').slice(2);
    expect(names(ends)).toEqual(['m4trix:run.failed']);
  });

  it('is over for its own process, too, when that comes back: also for an agent that says nothing', async () => {
    const { shared, gone, run } = await goneRun();
    const events = listen(run.events());
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    const other = await startProcess(shared, quick);
    await soon((await soon(other.app.start(Go.make({}), { contextId }))).outcome());

    gone.mend();
    expect(await soon(run.outcome())).toMatchObject(abandoned);
    await soon(events.done);
    expect(events.names()).toEqual(['go', 'step', 'm4trix:run.failed']);
    expect([...gone.network.getRunRegistry().all()]).toEqual([]);
    expect(gone.error.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining('the store did not take the sign of life of this process'),
      expect.stringContaining('lost run gone: another process has it'),
    ]);
  });

  it('is ended by who waits for its end, when the one that took it over is gone as well', async () => {
    const shared = sharedStore();
    const first = await startProcess(shared, silent);
    const run = await first.app.start(Go.make({}), { contextId });
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    await shared.takeOver();
    const outcome = run.outcome();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    await vi.waitFor(() => expect([...first.network.getRunRegistry().all()]).toHaveLength(0));

    await shared.runs.release('somebody else');
    expect(await soon(outcome)).toMatchObject(abandoned);
  });

  it('is not given up while the store cannot end it', async () => {
    const { shared } = await goneRun();
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    let isDown = true;
    const down = new Error('no connection');
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (isDown && call === 'runs.claim') throw down;
      return goOn();
    });
    const other = await startProcess({ ...shared, store }, quick);
    const starting = soon(other.app.start(Go.make({}), { contextId }));
    const run = await starting;
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(names(await eventsOf(shared))).toEqual(['go', 'step']);
    expect(other.error.mock.calls).toEqual([
      ['[m4trix] could not end the runs of a process that is gone:', down],
    ]);
    isDown = false;
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
  });

  it('is ended by the process that has taken it over as soon as the store lets it, although nobody asks again', async () => {
    const { shared } = await goneRun();
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    let isDown = true;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (isDown && call === 'runs.heartbeat') throw new Error('no connection');
      return goOn();
    });
    const other = await startProcess({ ...shared, store }, quick);
    const start = other.app.start(Go.make({}), { contextId, whenBusy: 'reject' });
    await expect(soon(start)).rejects.toMatchObject({ _tag: 'ConversationBusyError' });
    expect(await shared.runs.get(key, 'gone')).toMatchObject({ open: true, epoch: 2 });
    isDown = false;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(await shared.stored()).toEqual(['go', 'step', 'm4trix:run.failed']);
    expect(await shared.runs.get(key, 'gone')).toMatchObject({ open: false, result: abandoned });
  });

  it('is ended, too, when nobody heard that this process has taken it over', async () => {
    const { shared } = await goneRun();
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    let isLost = false;
    const store = connectionTo(shared.store, async (call, goOn) => {
      const answer = await goOn();
      if (call !== 'runs.claim' || isLost) return answer;
      isLost = true;
      throw new Error('the connection broke');
    });
    const other = await startProcess({ ...shared, store }, quick);
    const run = await soon(other.app.start(Go.make({}), { contextId }));
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    expect(names(await eventsOf(shared)).slice(0, 4)).toEqual([
      'go',
      'step',
      'm4trix:run.failed',
      'go',
    ]);
  });
});

describe('a process with a run', () => {
  it('keeps it for as long as it takes, also when nothing happens in it', async () => {
    const shared = sharedStore();
    const door = createDoor();
    const { app } = await startProcess(shared, async ({ emit }) => {
      await door.opened;
      emit(Step.make({ n: 1 }));
    });
    const run = await app.start(Go.make({}), { contextId });
    const other = await startProcess(shared, quick);
    const next = other.app.start(Go.make({}), { contextId });
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(await shared.stored()).toEqual(['go']);
    door.open();
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    expect(await soon((await soon(next)).outcome())).toMatchObject({ status: 'completed' });
  });

  it('beats faster with a shorter lease, and has no timer without a run', async () => {
    const shared = sharedStore();
    const heartbeat = vi.spyOn(shared.runs, 'heartbeat');
    const door = createDoor();
    const { app } = await startProcess(shared, () => door.opened, { lease: '5 seconds' });
    expect(vi.getTimerCount()).toBe(0);
    const run = await app.start(Go.make({}), { contextId });
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(heartbeat).toHaveBeenCalledTimes(5);
    expect(heartbeat).toHaveBeenCalledWith({ owner: expect.any(String), leaseMs: 5_000 });
    door.open();
    await soon(run.outcome());
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
  });

  it('asks nothing and has no timer when the store is its own', async () => {
    const shared = sharedStore({ durable: false });
    const heartbeat = vi.spyOn(shared.runs, 'heartbeat');
    const { app } = await startProcess(shared, silent);
    const run = await app.start(Go.make({}), { contextId });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(heartbeat).not.toHaveBeenCalled();
    await soon(run.cancel());
  });
});

describe('a process whose store takes its time to answer', () => {
  it('says of no run that nobody has it when that has just ended', async () => {
    const shared = sharedStore();
    const [closing, asked, closed, looked, thirdOver] = [0, 0, 0, 0, 0].map(createDoor);
    let isFirstTime = true;
    const store = connectionTo(shared.store, async (call, goOn, [run]) => {
      const { runId } = run as { readonly runId?: string };
      if (call === 'runs.close' && runId === 'first') {
        closing?.open();
        await asked?.opened;
      }
      const answer = await goOn();
      if (call === 'runs.open' && runId === 'second' && isFirstTime) {
        isFirstTime = false;
        asked?.open();
        await closed?.opened;
      }
      if (call === 'runs.owned') {
        looked?.open();
        await thirdOver?.opened;
      }
      return answer;
    });
    const isDone = createDoor();
    const { app, warn, error } = await startProcess({ ...shared, store }, quick, {
      digs: () => isDone.opened,
    });
    const third = await app.start(Dig.make({}), { contextId: 'other', runId: 'third' });
    const first = await app.start(Go.make({}), { contextId, runId: 'first' });
    // It is over here by then, so the store is asked, for which it is not.
    await closing?.opened;
    const second = app.start(Go.make({}), { contextId, runId: 'second' });
    expect(await soon(first.outcome())).toMatchObject({ status: 'completed' });
    closed?.open();
    await looked?.opened;
    isDone.open();
    expect(await soon(third.outcome())).toMatchObject({ status: 'completed' });
    thirdOver?.open();

    expect(await soon((await soon(second)).outcome())).toMatchObject({ status: 'completed' });
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(await shared.runs.get({ ...key, contextId: 'other' }, 'third')).toMatchObject({
      result: { status: 'completed' },
    });
  });

  it('has a run go on that waits, and that the store begins although it was asked long ago', async () => {
    const shared = sharedStore();
    const canEnd = createDoor();
    const other = await startProcess(shared, () => canEnd.opened);
    const first = await other.app.start(Go.make({}), { contextId });
    const isBegun = createDoor();
    let asked = 0;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call === 'runs.open' && asked++ === 0) await isBegun.opened;
      return goOn();
    });
    const { app, error } = await startProcess({ ...shared, store }, quick, { storeTimeout: 300 });
    const run = await soon(app.start(Go.make({}), { contextId }));
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    canEnd.open();
    expect(await first.outcome()).toMatchObject({ status: 'completed' });
    isBegun.open();

    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    const ends = ['m4trix:run.completed', 'go', 'step', 'm4trix:run.completed'];
    expect((await shared.stored()).slice(-4)).toEqual(ends);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('an end that the store did not take', () => {
  /** A store that fails `calls` while it is down. */
  function failing(shared: ReturnType<typeof sharedStore>, ...calls: Array<keyof RunLedger>) {
    const state = { isDown: true };
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (state.isDown && calls.some((name) => call === `runs.${name}`)) throw new Error('down');
      return goOn();
    });
    return { state, shared: { ...shared, store } };
  }

  it('is stored later, and nothing else in its place', async () => {
    const shared = sharedStore();
    const down = failing(shared, 'close');
    const { app, error } = await startProcess(down.shared, quick);
    const run = await app.start(Go.make({}), { contextId });
    const events = listen(run.events());
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    await soon(events.done);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await shared.stored()).toEqual(['go', 'step']);

    down.state.isDown = false;
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    const [, , end] = await eventsOf(shared);
    expect(end).toEqual(
      expect.objectContaining({
        name: 'm4trix:run.completed',
        meta: expect.objectContaining({
          eventId: (events.heard.at(-1) as Envelope).meta.eventId,
        }),
      }),
    );
    expect(error.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining('could not store m4trix:run.completed of run'),
      `[m4trix] could not close run ${run.runId}:`,
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is tried again at once for who wants to begin there', async () => {
    const shared = sharedStore();
    const down = failing(shared, 'close');
    const { app } = await startProcess(down.shared, quick);
    const run = await app.start(Go.make({}), { contextId });
    await soon(run.outcome());
    await vi.advanceTimersByTimeAsync(SECOND);
    down.state.isDown = false;
    const next = await soon(app.start(Go.make({}), { contextId, whenBusy: 'reject' }));
    expect(await soon(next.outcome())).toMatchObject({ status: 'completed' });
  });

  it('is left to other processes when the app stops, without a delay', async () => {
    const shared = sharedStore();
    const down = failing(shared, 'close');
    const { app } = await startProcess(down.shared, quick);
    await soon((await app.start(Go.make({}), { contextId })).outcome());
    await soon(app.stop());
    expect(vi.getTimerCount()).toBe(0);

    const other = await startProcess(shared, quick);
    const next = await soon(other.app.start(Go.make({}), { contextId, whenBusy: 'reject' }));
    expect(await soon(next.outcome())).toMatchObject({ status: 'completed' });
  });

  it('does not keep the app from stopping when the store hangs', async () => {
    const shared = sharedStore();
    const gone = await startCuttable(shared, quick, { storeTimeout: Number.POSITIVE_INFINITY });
    const run = await gone.app.start(Go.make({}), { contextId });
    gone.cut();
    await soon(run.outcome());
    const startedAt = Date.now();
    await soon(gone.app.stop());
    expect(Date.now() - startedAt).toBeLessThan(12 * SECOND);
  });

  it('has nothing to do with a run that a request starts with its id again', async () => {
    const shared = sharedStore();
    const reads = failing(shared, 'get');
    const writes = failing(reads.shared, 'open');
    const { network } = await startProcess(writes.shared, silent);
    const first = open(network, {}, 'mine');
    await soon(first.done);
    expect(first.names()).toEqual(['m4trix:run.failed']);

    writes.state.isDown = false;
    const second = open(network, {}, 'mine');
    await vi.waitFor(() => expect(second.names()).toEqual(['go', 'step']));
    reads.state.isDown = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(second.names()).toEqual(['go', 'step']);
    expect(await shared.runs.get(key, 'mine')).toMatchObject({ open: true, abandoned: false });
    second.leave();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await shared.stored()).toEqual(['go', 'step', 'm4trix:run.cancelled']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    'says so',
    'fails to say so',
  ])('is written for a run that the store begins when nobody waits any more, and %s', async (what) => {
    const shared = sharedStore();
    const arrive = createDoor();
    let isFirst = true;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call !== 'runs.open') return goOn();
      if (!isFirst) throw new Error('no connection');
      isFirst = false;
      await arrive.opened;
      const answer = await goOn();
      if (what === 'says so') return answer;
      throw new Error('connection lost');
    });
    const { app } = await startProcess({ ...shared, store }, quick);
    const events = listen((await soon(app.start(Go.make({}), { contextId }))).events());
    await soon(events.done);
    expect(events.names()).toEqual(['m4trix:run.failed']);
    expect(await shared.stored()).toEqual([]);

    arrive.open();
    await vi.advanceTimersByTimeAsync(SECOND);
    const [start, end, ...rest] = await eventsOf(shared);
    expect(start?.name).toBe('go');
    expect(end).toMatchObject({
      name: 'm4trix:run.failed',
      payload: { error: { kind: 'store-error' } },
    });
    expect(rest).toEqual([]);
    const record = (await shared.runs.get(key, start?.meta.runId as string)) as RunRecord;
    expect(record.open).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a client', () => {
  it('that listens to a run of a process that comes back too late is told how it ended', async () => {
    const shared = sharedStore();
    const gone = await startCuttable(shared, silent);
    const page = open(gone.app);
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    gone.cut();
    await vi.advanceTimersByTimeAsync(31 * SECOND);
    const other = await startProcess(shared, quick);
    await soon((await soon(other.app.start(Go.make({}), { contextId }))).outcome());
    gone.mend();
    await soon(page.done);
    expect(page.names()).toEqual(['go', 'step', 'm4trix:run.failed']);
  });
});

describe('lease', () => {
  it.each([
    [0],
    ['soon'],
    [Number.POSITIVE_INFINITY],
    [Number.NaN],
    [-1],
  ])('cannot be %s', async (lease) => {
    await expect(startProcess(sharedStore(), quick, { lease: lease as never })).rejects.toThrow(
      'AgentNetwork.setup: lease must',
    );
  });
});
