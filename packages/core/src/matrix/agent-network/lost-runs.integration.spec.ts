import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { letTimePass } from './fake-clock.spec-helper.js';
import {
  Answer,
  contextId,
  createDoor,
  Dig,
  Go,
  key,
  listen,
  MINUTE,
  open,
  Step,
  sharedStore,
  soon,
  startProcess,
  stubbornWorker,
  useFakeProcesses,
} from './processes.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import { names } from './when-busy.spec-helper.js';

/**
 * A process may be silent for so long that another one takes over its runs: a laptop that slept, a
 * machine that was paused. From then on the first one does no harm in them, and says nothing of them
 * but what the store says. The same goes for runs whose conversation was deleted.
 */

useFakeProcesses();

describe('a run that another process has taken over', () => {
  /** A run that emitted one `step`, and that somebody else has by now. */
  async function lostRun(shared = sharedStore()) {
    const worker = stubbornWorker();
    const process = await startProcess(shared, worker.logic);
    const run = await process.app.start(Go.make({}), { contextId });
    const events = listen(run.events());
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    const [theirs] = await shared.takeOver();
    return { shared, worker, process, run, events, theirs: theirs as RunRecord };
  }

  it('is over for its agents here with the next write, and nobody hears of what they still do', async () => {
    const { shared, worker, process, run, events } = await lostRun();
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    await soon(vi.waitFor(() => expect(worker.state.isDone).toBe(true)));

    expect(await shared.stored()).toEqual(['go', 'step']);
    // The token before the write that was refused was told when nobody knew yet.
    expect(events.names()).toEqual(['go', 'step', 'token']);
    expect([...process.network.getRunRegistry().all()]).toEqual([]);
    expect(process.error.mock.calls).toEqual([
      [
        `[m4trix] lost run ${run.runId}: another process has it, as this one was silent for longer ` +
          'than its lease. What its agents still do here is dropped.',
      ],
    ]);
    expect(process.metrics.filter(({ name }) => name.startsWith('m4trix.run.'))).toEqual([]);
    expect(process.traced).toEqual([
      {
        runId: run.runId,
        status: 'cancelled',
        goesOnElsewhere: true,
        error: expect.objectContaining({ name: 'RunLostError' }),
      },
    ]);
  });

  it('goes on for who has its handle, with what the other process makes of it', async () => {
    const { shared, worker, process, run, events, theirs } = await lostRun();
    const outcome = run.outcome();
    const onPlane = Effect.runPromise(process.app.plane.awaitRunEnd(run.runId));
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    let isOver = false;
    void outcome.then(() => {
      isOver = true;
    });

    await shared.goOn(theirs, 'step', { n: 7 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(isOver).toBe(false);
    expect(events.names()).toEqual(['go', 'step', 'token', 'step']);

    await shared.goOn(theirs, 'answer', { at: '2026-12-28T00:00:00.000Z' });
    await shared.end(theirs, 'completed', { reason: 'agent', agentId: 'worker' });
    expect(await soon(outcome)).toEqual({
      status: 'completed',
      payload: { reason: 'agent', agentId: 'worker' },
    });
    expect(await soon(onPlane)).toEqual(await soon(outcome));
    await soon(events.done);
    expect(events.names().slice(4)).toEqual(['answer', 'm4trix:run.completed']);
    // As agents get it, not as it is stored.
    expect(events.heard[4]?.payload).toEqual({ at: new Date('2026-12-28T00:00:00.000Z') });
    // Whoever asks later gets the same.
    expect((await soon(run.outcome())).status).toBe('completed');
    const again = listen(run.events([Step]));
    await soon(again.done);
    expect(again.heard.map(({ payload }) => payload)).toEqual([{ n: 1 }, { n: 7 }]);
    expect(await run.cancel()).toBe(false);
  });

  it('asks the store of it only while somebody wants to know', async () => {
    const { shared, worker, run, events, theirs } = await lostRun();
    worker.goOn();
    await soon(vi.waitFor(() => expect(worker.state.isDone).toBe(true)));
    const get = vi.spyOn(shared.runs, 'get');
    // The reader of `lostRun`, which goes on, and nobody else.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(get.mock.calls.length).toBeLessThanOrEqual(11);

    await shared.end(theirs, 'failed', {
      error: { name: 'Error', message: 'too bad', kind: 'agent-error' },
      agentId: 'worker',
    });
    const outcome = await soon(run.outcome());
    expect(outcome).toMatchObject({ status: 'failed', error: { message: 'too bad' } });
    await soon(events.done);
    get.mockClear();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(get).not.toHaveBeenCalled();
  });

  it('asks again when the store fails, and says so once', async () => {
    const { shared, worker, process, run, theirs } = await lostRun();
    worker.goOn();
    await soon(vi.waitFor(() => expect(worker.state.isDone).toBe(true)));
    process.error.mockClear();
    const get = vi.spyOn(shared.runs, 'get').mockRejectedValue(new Error('no connection'));
    const outcome = run.outcome();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(get.mock.calls.length).toBeGreaterThan(3);
    get.mockRestore();
    await shared.end(theirs, 'completed', { reason: 'settled' });

    expect((await soon(outcome)).status).toBe('completed');
    const said = process.error.mock.calls.filter(([, cause]) => String(cause).includes('no conn'));
    // Once for who waits for the outcome, once for who reads the events.
    expect(said).toHaveLength(2);
    expect(said[0]?.[0]).toBe(
      `[m4trix] could not ask the store about run ${run.runId}, trying again:`,
    );
  });

  it('ends as abandoned when the other process has closed it without a word', async () => {
    const { shared, worker, run, events, theirs } = await lostRun();
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    await shared.runs.close(theirs);
    expect(await soon(run.outcome())).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'abandoned' } },
    });
    await soon(events.done);
    expect(events.names().at(-1)).toBe('m4trix:run.failed');
  });

  it('is lost also when the store does not say why it takes nothing for it', async () => {
    const shared = sharedStore();
    let isDown = false;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (isDown && call === 'runs.get') throw new Error('no connection');
      return goOn();
    });
    const worker = stubbornWorker();
    const { app, error } = await startProcess({ ...shared, store }, worker.logic);
    const run = await app.start(Go.make({}), { contextId });
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    const [theirs] = (await shared.takeOver()) as [RunRecord];
    isDown = true;
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    expect(error.mock.calls[0]?.[0]).toContain(`lost run ${run.runId}:`);
    isDown = false;
    await shared.end(theirs, 'completed', { reason: 'settled' });
    expect((await soon(run.outcome())).status).toBe('completed');
  });

  it('says how it ended also when the app has stopped', async () => {
    const { shared, worker, process, run, theirs } = await lostRun();
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    await soon(process.app.stop());
    const outcome = run.outcome();
    await vi.advanceTimersByTimeAsync(5_000);
    await shared.end(theirs, 'completed', { reason: 'settled' });
    expect((await soon(outcome)).status).toBe('completed');
  });

  it('gives `app.run` the answer that is in the log', async () => {
    const shared = sharedStore();
    const worker = stubbornWorker();
    const { app } = await startProcess(shared, worker.logic);
    const answer = app.run(Go.make({}), { contextId, until: Answer });
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    const [theirs] = (await shared.takeOver()) as [RunRecord];
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));

    await shared.goOn(theirs, 'answer', { at: '2026-12-28T00:00:00.000Z' });
    await shared.end(theirs, 'completed', { reason: 'terminal-event', event: 'answer' });
    expect(await soon(answer)).toEqual({ at: new Date('2026-12-28T00:00:00.000Z') });
  });

  it('has no answer for `app.run` when it ends without one there', async () => {
    const shared = sharedStore();
    const worker = stubbornWorker();
    const { app } = await startProcess(shared, worker.logic);
    const answer = app.run(Go.make({}), { contextId, until: Answer });
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    const [theirs] = (await shared.takeOver()) as [RunRecord];
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    await shared.end(theirs, 'failed', {
      error: { name: 'Error', message: 'too bad', kind: 'agent-error' },
    });
    await expect(soon(answer)).rejects.toMatchObject({
      _tag: 'RunEndedError',
      outcome: { status: 'failed' },
    });
  });

  it('is not over here either when all it still had to say was its end', async () => {
    const shared = sharedStore();
    const door = createDoor();
    const { app, network, traced } = await startProcess(shared, () => door.opened);
    const run = await app.start(Go.make({}), { contextId });
    const events = listen(run.events());
    const [theirs] = (await shared.takeOver()) as [RunRecord];
    const outcome = run.outcome();
    door.open();
    await vi.waitFor(() => expect([...network.getRunRegistry().all()]).toEqual([]));
    expect(await shared.stored()).toEqual(['go']);
    expect(app.plane.getRunOutcome(run.runId)).toBeUndefined();

    await shared.goOn(theirs, 'step', { n: 7 });
    await shared.end(theirs, 'completed', { reason: 'settled' });
    expect((await soon(outcome)).status).toBe('completed');
    await soon(events.done);
    expect(events.names()).toEqual(['go', 'step', 'm4trix:run.completed']);
    expect(traced).toMatchObject([{ status: 'cancelled', goesOnElsewhere: true }]);
  });

  it('gets nothing from a write that is tried again when the run is over here', async () => {
    const shared = sharedStore();
    const answer = createDoor();
    let appends = 0;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call !== 'append' || ++appends !== 2) return goOn();
      await answer.opened;
      throw new Error('connection lost');
    });
    const worker = stubbornWorker();
    const { app, network } = await startProcess({ ...shared, store }, worker.logic);
    await app.start(Go.make({}), { contextId });
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    const [theirs] = (await shared.takeOver()) as [RunRecord];
    worker.goOn();
    await soon(vi.waitFor(() => expect([...network.getRunRegistry().all()]).toEqual([])));
    await shared.end(theirs, 'completed', { reason: 'settled' });

    answer.open();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(appends).toBeGreaterThan(2);
    expect(await shared.stored()).toEqual(['go', 'step', 'm4trix:run.completed']);
  });

  it('takes the runs begun in it along, whichever is refused first', async () => {
    const shared = sharedStore();
    const door = createDoor();
    const aborted: string[] = [];
    const noteAbort = (name: string, signal: AbortSignal): void =>
      signal.addEventListener('abort', () => void aborted.push(name));
    const { app, network, error } = await startProcess(
      shared,
      async ({ start, signal }) => {
        noteAbort('worker', signal);
        await start(Dig.make({}), { contextId: 'pit' });
        await new Promise(() => {});
      },
      {
        digs: async ({ emit, signal }) => {
          noteAbort('digger', signal);
          await door.opened;
          emit(Step.make({ n: 1 }));
          await new Promise(() => {});
        },
      },
    );
    const run = await app.start(Go.make({}), { contextId });
    const events = listen(run.events());
    const pit = { ...key, contextId: 'pit' };
    await vi.waitFor(async () => expect(await shared.stored(pit)).toEqual(['dig']));
    const [parent, child] = (await shared.takeOver()) as [RunRecord, RunRecord];
    expect(child.parentRunId).toBe(parent.runId);

    door.open();
    await vi.waitFor(() => expect(aborted.sort()).toEqual(['digger', 'worker']));
    await vi.waitFor(() => expect([...network.getRunRegistry().all()]).toEqual([]));

    expect(await shared.stored()).toEqual(['go', 'm4trix:child.started']);
    expect(await shared.stored(pit)).toEqual(['dig']);
    expect(events.names()).toEqual(['go', 'm4trix:child.started']);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toContain(`lost run ${run.runId}:`);
  });

  it('begins no more runs in it', async () => {
    const shared = sharedStore();
    const door = createDoor();
    const dug = vi.fn();
    const failures: unknown[] = [];
    const { app, network } = await startProcess(
      shared,
      async ({ start }) => {
        await door.opened;
        await start(Dig.make({}), { contextId: 'pit' }).catch((error) => failures.push(error));
      },
      { digs: async () => dug() },
    );
    await app.start(Go.make({}), { contextId });
    await vi.waitFor(() => expect(network.getRunRegistry().size()).toBe(1));
    await shared.takeOver();
    door.open();

    await vi.waitFor(() => expect(failures).toHaveLength(1));
    await vi.waitFor(() => expect([...network.getRunRegistry().all()]).toEqual([]));
    expect(dug).not.toHaveBeenCalled();
    expect(await shared.stored({ ...key, contextId: 'pit' })).toEqual([]);
    expect(await shared.stored()).toEqual(['go']);
  });

  it('lets the next one in line begin once the other process is through with it', async () => {
    const { shared, worker, process, theirs } = await lostRun();
    const next = await process.app.start(Go.make({}), { contextId });
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await shared.stored()).toEqual(['go', 'step']);

    await shared.end(theirs, 'completed', { reason: 'settled' });
    expect((await soon(next.outcome())).status).toBe('completed');
  });

  it('goes on for the streams of clients', async () => {
    const shared = sharedStore();
    const worker = stubbornWorker();
    const { app } = await startProcess(shared, worker.logic);
    const page = open(app);
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    const [theirs] = (await shared.takeOver()) as [RunRecord];
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));

    await shared.goOn(theirs, 'answer', { at: '2026-12-28T00:00:00.000Z' });
    await shared.end(theirs, 'completed', { reason: 'settled' });
    await soon(page.done);
    expect(page.names()).toEqual(['go', 'step', 'token', 'answer', 'm4trix:run.completed']);
    // In its wire form.
    expect(page.events()[3]?.payload).toEqual({ at: '2026-12-28T00:00:00.000Z' });
    expect(page.frames.at(-1)?.id).toBeDefined();
  });

  it('ends such a stream with the app, without an end of the run', async () => {
    const shared = sharedStore();
    const worker = stubbornWorker();
    const { app } = await startProcess(shared, worker.logic);
    const page = open(app);
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    await shared.takeOver();
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));

    const startedAt = Date.now();
    await soon(app.stop());
    await soon(page.done);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(page.names()).toEqual(['go', 'step', 'token']);
  });
});

describe('a run whose conversation is deleted while it goes on', () => {
  it.each([
    ['shared', true],
    ['in memory', false],
  ])('is cancelled with its next write (a store that is %s)', async (_, durable) => {
    const shared = sharedStore({ durable });
    const worker = stubbornWorker();
    const { app, network, error, traced } = await startProcess(shared, worker.logic);
    const run = await app.start(Go.make({}), { contextId });
    const events = listen(run.events());
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));

    await shared.store.deleteContext?.(key);
    worker.goOn();

    const outcome = { status: 'cancelled', payload: { reason: 'deleted' } };
    expect(await soon(run.outcome())).toEqual(outcome);
    await soon(events.done);
    expect(events.names()).toEqual(['go', 'step', 'token', 'm4trix:run.cancelled']);
    expect(worker.state.isAborted).toBe(true);
    await soon(vi.waitFor(() => expect(worker.state.isDone).toBe(true)));
    expect(app.plane.getRunOutcome(run.runId)).toEqual(outcome);
    // It goes on nowhere.
    const deleted = expect.objectContaining({ reason: 'deleted' });
    expect(traced).toEqual([{ runId: run.runId, status: 'cancelled', error: deleted }]);
    // It is as if the conversation had never been: nobody makes it again.
    expect(await shared.stored()).toEqual([]);
    expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
    expect(error).not.toHaveBeenCalled();
  });

  it('ends as it does when it had nothing more to say', async () => {
    const shared = sharedStore();
    const door = createDoor();
    const { app, error } = await startProcess(shared, () => door.opened);
    const run = await app.start(Go.make({}), { contextId });
    const events = listen(run.events());
    await shared.store.deleteContext?.(key);
    door.open();

    expect(await soon(run.outcome())).toEqual({
      status: 'completed',
      payload: { reason: 'settled' },
    });
    await soon(events.done);
    expect(events.names()).toEqual(['go', 'm4trix:run.completed']);
    expect(await shared.stored()).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it('says nothing in a new run that has its id, wherever that is', async () => {
    const shared = sharedStore();
    const [worker, next] = [stubbornWorker(), stubbornWorker()];
    const one = await startProcess(shared, worker.logic);
    const other = await startProcess(shared, next.logic);
    const same = { contextId, runId: 'r', idempotencyKey: 'k' };
    const run = await one.app.start(Go.make({}), same);
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    await shared.store.deleteContext?.(key);
    const now = await other.app.start(Go.make({}), same);
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));

    worker.goOn();
    expect(await soon(run.outcome())).toEqual({
      status: 'cancelled',
      payload: { reason: 'deleted' },
    });
    expect(await shared.stored()).toEqual(['go', 'step']);
    next.goOn();
    expect(await soon(now.outcome())).toMatchObject({ status: 'completed' });
    expect((await shared.stored()).at(-1)).toBe('m4trix:run.completed');
    for (const { error } of [one, other]) expect(error).not.toHaveBeenCalled();
  });

  it('is not waited for when it has nothing to say', async () => {
    const shared = sharedStore();
    const gets = vi.spyOn(shared.runs, 'get');
    const door = createDoor();
    let begun = 0;
    const { app, network, error } = await startProcess(shared, async ({ emit }) => {
      if (++begun === 1) await door.opened;
      emit(Step.make({ n: begun }));
    });
    const run = await app.start(Go.make({}), { contextId });
    const waiting = await app.start(Go.make({}), { contextId });
    // It asks no more often than for a run of another process.
    gets.mockClear();
    await letTimePass(new Promise((resolve) => setTimeout(resolve, MINUTE)), 1_000);
    expect(gets.mock.calls.length).toBeLessThanOrEqual(31);
    expect(app.plane.getRunOutcome(run.runId)).toBeUndefined();

    await shared.store.deleteContext?.(key);
    const outcome = { status: 'cancelled', payload: { reason: 'deleted' } };
    expect(await soon(run.outcome())).toEqual(outcome);
    expect(await soon(waiting.outcome())).toMatchObject({ status: 'completed' });
    door.open();
    await soon(new Promise((resolve) => setTimeout(resolve, 1_000)));
    expect(await shared.stored()).toEqual(['go', 'step', 'm4trix:run.completed']);
    expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
    expect(error).not.toHaveBeenCalled();
  });

  it('is the only one that ends when it was begun in another conversation', async () => {
    const shared = sharedStore();
    const door = createDoor();
    const { app } = await startProcess(
      shared,
      async ({ start }) => {
        await start(Dig.make({}), { contextId: 'pit' });
      },
      {
        digs: async ({ emit }) => {
          await door.opened;
          emit(Step.make({ n: 1 }));
        },
      },
    );
    const run = await app.start(Go.make({}), { contextId });
    const pit = { ...key, contextId: 'pit' };
    await vi.waitFor(async () => expect(await shared.stored(pit)).toEqual(['dig']));
    await shared.store.deleteContext?.(pit);
    door.open();

    expect((await soon(run.outcome())).status).toBe('completed');
    const { events } = await shared.store.readContext(key);
    expect(names(events)).toEqual([
      'go',
      'm4trix:child.started',
      'm4trix:child.ended',
      'm4trix:run.completed',
    ]);
    expect(events[2]?.payload).toMatchObject({ status: 'cancelled' });
    expect(await shared.stored(pit)).toEqual([]);
  });

  it('ends those begun in it in other conversations, whose end is stored', async () => {
    const shared = sharedStore();
    const door = createDoor();
    const { app } = await startProcess(
      shared,
      async ({ start, emit }) => {
        await start(Dig.make({}), { contextId: 'pit' });
        await door.opened;
        emit(Step.make({ n: 1 }));
      },
      { digs: () => new Promise(() => {}) },
    );
    const run = await app.start(Go.make({}), { contextId });
    const pit = { ...key, contextId: 'pit' };
    await vi.waitFor(async () => expect(await shared.stored(pit)).toEqual(['dig']));
    await shared.store.deleteContext?.(key);
    door.open();

    expect((await soon(run.outcome())).payload).toEqual({ reason: 'deleted' });
    expect(await shared.stored(pit)).toEqual(['dig', 'm4trix:run.cancelled']);
    expect(await shared.stored()).toEqual([]);
  });
});
