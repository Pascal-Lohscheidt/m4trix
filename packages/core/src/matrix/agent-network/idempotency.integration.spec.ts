import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { eventually } from './fake-clock.spec-helper.js';
import {
  Answer,
  contextId,
  createDoor,
  Dig,
  Go,
  key,
  type Logic,
  listen,
  Step,
  sharedStore,
  soon,
  startProcess,
  stubbornWorker,
  Token,
  useFakeProcesses,
} from './processes.spec-helper.js';
import type { ChildRunOptions, ChildRunUntilOptions, StartRunOptions } from './run-options.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import type { WhenBusy } from './when-busy.js';

/** A run is started twice, as a request that was sent again: that is one run, wherever it is. */

useFakeProcesses();

const idempotencyKey = 'order-1';
const at = new Date(0);

/** An agent that says one thing, waits for the test, and answers. */
function worker() {
  const door = createDoor();
  const begun: string[] = [];
  const logic: Logic = async ({ emit, signal }) => {
    begun.push('');
    emit(Step.make({ n: begun.length }));
    const aborted = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve());
    });
    await Promise.race([door.opened, aborted]);
    if (!signal.aborted) emit(Answer.make({ at }));
  };
  return { logic, begun, answer: door.open };
}

/** One process, with the store that a network has by itself (`false`) or one of several. */
async function one(options: Parameters<typeof startProcess>[2] = {}, durable = false) {
  const shared = sharedStore({ durable });
  const work = worker();
  const process = await startProcess(shared, work.logic, options);
  return { shared, ...work, ...process };
}

const allOf = ['go', 'step', 'answer', 'm4trix:run.completed'];

describe('a run that is started again with its idempotencyKey', () => {
  it.each([
    [false],
    [true],
  ])('is the one that goes on, with all its events (shared store: %s)', async (durable) => {
    const { app, begun, answer } = await one({}, durable);
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    await vi.waitFor(() => expect(begun).toHaveLength(1));
    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second).toMatchObject({ runId: first.runId, contextId });
    const heard = [listen(first.events()), listen(second.events()), listen(second.events())];
    answer();
    for (const { done } of heard) await soon(done);
    for (const events of heard) expect(events.names()).toEqual(allOf);
    expect(heard[1]?.heard.at(2)?.payload).toEqual({ at });
    expect(await soon(second.outcome())).toEqual(await soon(first.outcome()));
    expect(begun).toHaveLength(1);
  });

  it('is the one that is over, with all its events and how it ended', async () => {
    const { app, begun, answer } = await one();
    answer();
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    const outcome = await soon(first.outcome());
    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));
    expect(second).toMatchObject({ runId: first.runId, duplicate: true });
    expect(await soon(second.outcome())).toEqual(outcome);
    expect(await second.cancel()).toBe(false);
    const events = listen(second.events());
    await soon(events.done);
    expect(events.names()).toEqual(allOf);
    expect(begun).toHaveLength(1);
  });

  it.each<[WhenBusy]>([
    ['queue'],
    ['reject'],
    ['interrupt'],
    ['parallel'],
  ])('waits for nothing and interrupts nobody (whenBusy: %s)', async (whenBusy) => {
    const { app, shared, answer } = await one();
    const busy = await app.start(Go.make({}), { contextId });
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    const waiting = listen(first.events());
    await vi.waitFor(() => expect(waiting.names()).toEqual(['m4trix:run.queued']));

    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey, whenBusy }));
    expect(second).toMatchObject({ runId: first.runId, duplicate: true });
    const events = listen(second.events());
    await vi.waitFor(() => expect(events.names()).toEqual(['m4trix:run.queued']));
    answer();
    expect(await soon(busy.outcome())).toMatchObject({ status: 'completed' });
    expect(await soon(second.outcome())).toMatchObject({ status: 'completed' });
    await soon(events.done);
    expect(events.names()).toEqual(['m4trix:run.queued', ...allOf]);
    expect(await shared.stored()).toEqual([...allOf, ...allOf]);
  });

  it.each<[WhenBusy]>([
    ['queue'],
    ['reject'],
    ['interrupt'],
  ])('is found when it is over and others are there now (whenBusy: %s)', async (whenBusy) => {
    const { app, answer, begun } = await one();
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    await vi.waitFor(() => expect(begun).toHaveLength(1));
    await soon(first.cancel());
    const busy = await app.start(Go.make({}), { contextId });
    const waiting = await app.start(Go.make({}), { contextId });

    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey, whenBusy }));
    expect(second).toMatchObject({ runId: first.runId, duplicate: true });
    expect(await soon(second.outcome())).toMatchObject({ status: 'cancelled' });
    answer();
    for (const run of [busy, waiting]) {
      expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    }
  });

  it('is one run for ten starts at once', async () => {
    const { app, begun, answer } = await one({}, true);
    answer();
    const runs = await soon(
      Promise.all(
        Array.from({ length: 10 }, () => app.start(Go.make({}), { contextId, idempotencyKey })),
      ),
    );
    expect(new Set(runs.map(({ runId }) => runId)).size).toBe(1);
    expect(runs.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
    for (const run of runs) {
      expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    }
    expect(begun).toHaveLength(1);
  });

  it('gives app.run the same answer, while it goes on and later', async () => {
    const { app, begun, answer } = await one();
    const ask = () => app.run(Go.make({}), { contextId, idempotencyKey, until: Answer });
    const [first, second] = [ask(), ask()];
    await vi.waitFor(() => expect(begun).toHaveLength(1));
    answer();
    expect(await soon(Promise.all([first, second]))).toEqual([{ at }, { at }]);
    expect(await soon(ask())).toEqual({ at });
    expect(begun).toHaveLength(1);
  });

  it('gives app.run the same failure', async () => {
    const shared = sharedStore();
    let calls = 0;
    const { app } = await startProcess(shared, async () => {
      calls++;
      throw new Error('no idea');
    });
    const ask = () => app.run(Go.make({}), { contextId, idempotencyKey, until: Answer });
    for (const _ of ['first', 'second']) {
      await expect(soon(ask())).rejects.toMatchObject({
        _tag: 'RunEndedError',
        outcome: { status: 'failed', payload: { error: { message: 'no idea' } } },
      });
    }
    expect(calls).toBe(1);
  });

  it('is cancelled by the handle and by the signal of the second start', async () => {
    const { app } = await one();
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));
    expect(await soon(second.cancel())).toBe(true);
    expect(await soon(first.outcome())).toMatchObject({ payload: { reason: 'requested' } });

    const line = new AbortController();
    const other = await app.start(Go.make({}), { contextId, idempotencyKey: 'order-2' });
    const again = { contextId, idempotencyKey: 'order-2', signal: line.signal };
    await soon(app.start(Go.make({}), again));
    line.abort();
    expect(await soon(other.outcome())).toMatchObject({ payload: { reason: 'client-abort' } });
    await expect(app.start(Go.make({}), again)).rejects.toThrow('aborted');
  });

  it('is found by its key when it was given an id, too', async () => {
    const { app, answer, begun } = await one();
    const same = { contextId, runId: 'r1', idempotencyKey };
    const first = await app.start(Go.make({}), same);
    expect((await soon(app.start(Go.make({}), same))).duplicate).toBe(true);
    await expect(
      soon(app.start(Go.make({}), { ...same, idempotencyKey: 'order-2' })),
    ).rejects.toMatchObject({ _tag: 'RunIdInUseError' });
    answer();
    await soon(first.outcome());

    const later = await soon(app.start(Go.make({}), { ...same, contextId }));
    expect(later).toMatchObject({ runId: 'r1', duplicate: true });
    await expect(
      soon(app.start(Go.make({}), { ...same, idempotencyKey: 'order-2' })),
    ).rejects.toMatchObject({ _tag: 'RunIdInUseError' });
    expect(begun).toHaveLength(1);
  });

  it('has the runs begun in it as well', async () => {
    const door = createDoor();
    const digs: Logic = async ({ emit }) => {
      emit(Step.make({ n: 1 }));
      await door.opened;
      emit(Step.make({ n: 2 }));
    };
    const shared = sharedStore();
    const { app } = await startProcess(
      shared,
      async ({ start }) => void (await start(Dig.make({}), { contextId: 'below' })),
      { digs },
    );
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    const stored = () => shared.stored({ ...key, contextId: 'below' });
    await vi.waitFor(async () => expect(await stored()).toEqual(['dig', 'step']));
    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));
    const own = listen(second.events());
    const all = listen(second.events({ children: true }));
    const same = listen(first.events({ children: true }));
    door.open();
    for (const { done } of [own, all, same]) await soon(done);
    expect(all.names()).toEqual(same.names());
    expect(all.names().filter((name) => name === 'step')).toHaveLength(2);
    expect(own.names()).toEqual([
      'go',
      'm4trix:child.started',
      'm4trix:child.ended',
      'm4trix:run.completed',
    ]);
  });

  it('answers app.run also with what is never stored', async () => {
    const door = createDoor();
    const { app } = await startProcess(sharedStore(), async ({ emit }) => {
      await door.opened;
      emit(Token.make({ n: 7 }));
    });
    await app.start(Go.make({}), { contextId, idempotencyKey });
    const options = { contextId, idempotencyKey, until: Token };
    const asked = app.run(Go.make({}), options);
    await vi.advanceTimersByTimeAsync(100);
    door.open();
    expect(await soon(asked)).toEqual({ n: 7 });
    // Nobody has it any more.
    await expect(soon(app.run(Go.make({}), options))).rejects.toMatchObject({
      _tag: 'RunEndedError',
      outcome: { status: 'completed' },
    });
  });

  it('is checked like any other start, and its event is not used', async () => {
    const { app, begun, shared } = await one();
    const bad = { name: 'go', payload: null, meta: {} } as never;
    await app.start(Go.make({}), { contextId, idempotencyKey });
    await expect(app.start(bad, { contextId, idempotencyKey })).rejects.toThrow('go');
    // Another event with the same key is the same run all the same.
    const other = await soon(app.start(Dig.make({}), { contextId, idempotencyKey }));
    expect(other.duplicate).toBe(true);
    expect((await shared.stored())[0]).toBe('go');
    expect(begun).toHaveLength(1);
  });
});

describe('an idempotencyKey', () => {
  it('belongs to a principal and to the conversation that the start names', async () => {
    const { app, answer, begun } = await one();
    answer();
    const starts: StartRunOptions[] = [
      { contextId },
      { contextId: 'other' },
      { contextId, principal: { id: 'ada' } },
      { contextId, principal: { id: 'bob' } },
      {},
      { principal: { id: 'ada' } },
    ];
    const runIds: string[] = [];
    for (const options of starts) {
      const run = await soon(app.start(Go.make({}), { ...options, idempotencyKey }));
      expect(run.duplicate).toBe(false);
      await soon(run.outcome());
      runIds.push(run.runId);
    }
    for (const [i, options] of starts.entries()) {
      const run = await soon(app.start(Go.make({}), { ...options, idempotencyKey }));
      expect(run).toMatchObject({ duplicate: true, runId: runIds[i] });
    }
    expect(begun).toHaveLength(starts.length);
  });

  it('is not mixed up with that of another conversation, whatever is in them', async () => {
    const { app, answer } = await one();
    answer();
    const starts = [
      { contextId: 'a', idempotencyKey: 'b:c' },
      { contextId: 'a:b', idempotencyKey: 'c' },
      { contextId: '1', idempotencyKey: '1' },
      { contextId: '11', idempotencyKey: ':' },
      { idempotencyKey: 'a:b:c' },
    ];
    for (const options of starts) {
      expect((await soon(app.start(Go.make({}), options))).duplicate).toBe(false);
    }
  });

  it('is free again once the conversation is deleted', async () => {
    const { app, answer, shared } = await one();
    answer();
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    await soon(first.outcome());
    await shared.store.deleteContext?.(key);
    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));
    expect(second.duplicate).toBe(false);
    expect(second.runId).not.toBe(first.runId);
  });

  it('is free again when the first start was refused, also for one that came meanwhile', async () => {
    const { app, answer } = await one();
    const busy = await app.start(Go.make({}), { contextId });
    const first = app.start(Go.make({}), { contextId, idempotencyKey, whenBusy: 'reject' });
    const second = app.start(Go.make({}), { contextId, idempotencyKey });
    await expect(soon(first)).rejects.toMatchObject({ _tag: 'ConversationBusyError' });
    const run = await soon(second);
    expect(run.duplicate).toBe(false);
    answer();
    await soon(busy.outcome());
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
  });

  it('is free again when the first start was cancelled before it began', async () => {
    const { app, answer } = await one();
    const busy = await app.start(Go.make({}), { contextId });
    const same = { contextId, runId: 'r1', idempotencyKey };
    const first = await app.start(Go.make({}), same);
    const cancelled = first.cancel();
    const second = await soon(app.start(Go.make({}), same));
    expect(second.duplicate).toBe(false);
    await soon(cancelled);
    answer();
    await soon(busy.outcome());
    expect(await soon(second.outcome())).toMatchObject({ status: 'completed' });
  });

  it('is free again when the store did not take the first start', async () => {
    const shared = sharedStore();
    let isDown = true;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (isDown && call === 'runs.open') throw new Error('no connection');
      return goOn();
    });
    const { logic, answer } = worker();
    answer();
    const { app } = await startProcess({ ...shared, store }, logic);
    const first = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));
    expect(await soon(first.outcome())).toMatchObject({ status: 'failed' });
    isDown = false;
    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));
    expect(second.duplicate).toBe(false);
    expect(await soon(second.outcome())).toMatchObject({ status: 'completed' });
  });

  it.each([[''], ['x'.repeat(256)], ['a\0b'], [7]])('cannot be %j', async (bad) => {
    const { app } = await one();
    await expect(app.start(Go.make({}), { idempotencyKey: bad as string })).rejects.toThrow(
      'app.start: idempotencyKey must be',
    );
  });

  it('is not for runs begun in others', () => {
    expectTypeOf<StartRunOptions>().toHaveProperty('idempotencyKey');
    expectTypeOf<ChildRunOptions>().not.toHaveProperty('idempotencyKey');
    expectTypeOf<ChildRunUntilOptions>().not.toHaveProperty('idempotencyKey');
  });
});

describe('with several processes', () => {
  /** Two of them, and what their agents were given to do. */
  async function two() {
    const shared = sharedStore();
    const work = worker();
    const [here, there] = [
      await startProcess(shared, work.logic),
      await startProcess(shared, work.logic),
    ];
    return { shared, here, there, ...work };
  }

  it('the second start gets the run of the other process: its events, its answer', async () => {
    const { here, there, begun, answer } = await two();
    const first = await here.app.start(Go.make({}), { contextId, idempotencyKey });
    await vi.waitFor(() => expect(begun).toHaveLength(1));
    const second = await soon(there.app.start(Go.make({}), { contextId, idempotencyKey }));
    expect(second).toMatchObject({ runId: first.runId, duplicate: true });
    const events = listen(second.events());
    const asked = there.app.run(Go.make({}), { contextId, idempotencyKey, until: Answer });
    await eventually(() => expect(events.names()).toEqual(['go', 'step']));

    answer();
    await soon(events.done);
    expect(events.names()).toEqual(allOf);
    expect(await soon(second.outcome())).toMatchObject({ status: 'completed' });
    expect(await soon(asked)).toEqual({ at });
    expect(begun).toHaveLength(1);
  });

  it.each([
    ['ids of their own', {}],
    ['the id of the client', { runId: 'r1' }],
  ])('two that wait become one as soon as one begins (%s)', async (_, ids) => {
    const { shared, here, there, begun, answer } = await two();
    const busy = await here.app.start(Go.make({}), { contextId });
    const start = { contextId, idempotencyKey, ...ids };
    const first = await soon(here.app.start(Go.make({}), start));
    const second = await soon(there.app.start(Go.make({}), start));
    expect([first.duplicate, second.duplicate]).toEqual([false, false]);
    const heard = [listen(first.events()), listen(second.events())];
    const outcomes = [first.outcome(), second.outcome()];
    answer();
    await soon(busy.outcome());
    for (const outcome of outcomes) {
      expect(await soon(outcome)).toMatchObject({ status: 'completed' });
    }
    for (const { done } of heard) await soon(done);
    for (const events of heard) {
      expect(events.names().filter((name) => name !== 'm4trix:run.queued')).toEqual(allOf);
    }
    expect([first.duplicate, second.duplicate]).toEqual([false, true]);
    expect(second.runId).toBe(first.runId);
    expect(await shared.stored()).toEqual([...allOf, ...allOf]);
    expect(begun).toHaveLength(2);
    // In the second process no run ever began.
    expect(here.traced.map(({ status }) => status)).toEqual(['ok', 'ok']);
    expect(there.traced).toEqual([]);
    expect(there.error).not.toHaveBeenCalled();
    expect(there.metrics.filter(({ name }) => name === 'm4trix.run.duration_ms')).toEqual([]);
  });

  it('a start with whenBusy "interrupt" finds that run before it interrupts any other', async () => {
    const { here, there, answer } = await two();
    const shared = { contextId, whenBusy: 'interrupt' } as const;
    const first = await here.app.start(Go.make({}), { ...shared, idempotencyKey });
    await soon(first.cancel());
    const other = await there.app.start(Go.make({}), { contextId });
    const second = await soon(there.app.start(Go.make({}), { ...shared, idempotencyKey }));
    expect(second).toMatchObject({ runId: first.runId, duplicate: true });
    // The same goes for an id that is in use.
    const again = there.app.start(Go.make({}), { ...shared, runId: first.runId });
    await expect(soon(again)).rejects.toMatchObject({ _tag: 'RunIdInUseError' });
    answer();
    expect(await soon(other.outcome())).toMatchObject({ status: 'completed' });
  });

  it('the first run goes on in another process when this one has lost it', async () => {
    const shared = sharedStore();
    const worker = stubbornWorker();
    const { app } = await startProcess(shared, worker.logic);
    const first = await app.start(Go.make({}), { contextId, idempotencyKey });
    await vi.waitFor(async () => expect(await shared.stored()).toEqual(['go', 'step']));
    const second = await soon(app.start(Go.make({}), { contextId, idempotencyKey }));
    const asked = app.run(Go.make({}), { contextId, idempotencyKey, until: Answer });
    const events = listen(second.events());
    const [theirs] = await shared.takeOver();
    worker.goOn();
    await vi.waitFor(() => expect(worker.state.isAborted).toBe(true));
    await shared.goOn(theirs as RunRecord, 'answer', { at: at.toISOString() });
    await shared.end(theirs as RunRecord, 'completed', { reason: 'agent', agentId: 'worker' });
    expect(await soon(second.outcome())).toEqual(await soon(first.outcome()));
    expect(await soon(asked)).toEqual({ at });
    await soon(events.done);
    expect(events.names()).toEqual(['go', 'step', 'token', 'answer', 'm4trix:run.completed']);
    expect(second).toMatchObject({ runId: first.runId, duplicate: true });
  });

  it('the store may fail while the first run is read: it is read again', async () => {
    const shared = sharedStore();
    const { logic, answer } = worker();
    const here = await startProcess(shared, logic);
    let failures = 2;
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call === 'readRun' && failures-- > 0) throw new Error('no connection');
      return goOn();
    });
    const there = await startProcess({ ...shared, store }, logic);
    await here.app.start(Go.make({}), { contextId, idempotencyKey });
    const second = await soon(there.app.start(Go.make({}), { contextId, idempotencyKey }));
    const events = listen(second.events());
    answer();
    await soon(events.done);
    expect(events.names()).toEqual(allOf);
    expect(there.error.mock.calls.map(([message]) => message)).toEqual([
      `[m4trix] could not ask the store about run ${second.runId}, trying again:`,
    ]);
  });

  it('starts at the same time, with one id: none takes the other for the first run', async () => {
    const shared = sharedStore();
    const { logic, begun, answer } = worker();
    const here = await startProcess(shared, logic);
    const start = { contextId, idempotencyKey, runId: 'r1' };
    const first = await here.app.start(Go.make({}), start);
    answer();
    await soon(first.outcome());
    const { opened, open } = createDoor();
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call === 'runs.open') await opened;
      return goOn();
    });
    const there = await startProcess({ ...shared, store }, logic);
    const asked = Array.from({ length: 3 }, () => there.app.start(Go.make({}), start));
    await vi.advanceTimersByTimeAsync(100);
    open();
    for (const again of await soon(Promise.all(asked))) {
      expect(await soon(again.outcome())).toEqual(await soon(first.outcome()));
      const events = listen(again.events());
      await soon(events.done);
      expect(events.names()).toEqual(allOf);
    }
    expect(begun).toHaveLength(1);
  });

  it('one that waits says nothing of the run that another process has with its id', async () => {
    const { here, there, begun, answer } = await two();
    const start = { contextId, idempotencyKey, runId: 'r1' };
    const busy = await here.app.start(Go.make({}), { contextId });
    await soon(there.app.start(Go.make({}), { contextId }));
    // Behind another one, so it does not ask whether somebody else had its turn.
    const waiting = await soon(there.app.start(Go.make({}), start));
    const first = await soon(here.app.start(Go.make({}), start));
    await soon(busy.cancel());
    await eventually(() => expect(begun).toHaveLength(2));

    const second = await soon(there.app.start(Go.make({}), start));
    const events = listen(second.events());
    await vi.advanceTimersByTimeAsync(100);
    await soon(waiting.cancel());
    await soon(events.done);
    expect(events.names()).toEqual(['m4trix:run.queued', 'm4trix:run.cancelled']);
    expect(await soon(second.outcome())).toMatchObject({ status: 'cancelled' });
    answer();
    expect(await soon(first.outcome())).toMatchObject({ status: 'completed' });
  });

  it('the first run may be one of a process that is gone', async () => {
    const { shared, here, there, begun } = await two();
    await here.app.start(Go.make({}), { contextId, idempotencyKey });
    await vi.waitFor(() => expect(begun).toHaveLength(1));
    await shared.takeOver();
    await shared.runs.release('somebody else');
    const second = await soon(there.app.start(Go.make({}), { contextId, idempotencyKey }));
    expect(await soon(second.outcome())).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'abandoned' } },
    });
  });
});
