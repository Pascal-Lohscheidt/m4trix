import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { openPage } from '../io/page.spec-helper.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetric } from '../metrics.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import type { RunningNetwork } from './running-network.js';
import { principalNamespace, type StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';
import { names } from './when-busy.spec-helper.js';

/**
 * A process may be silent for so long that another one takes over its runs: a laptop that slept, a
 * machine that was paused. From then on the first one does no harm in them, and says nothing of them
 * but what the store says. The same goes for runs whose conversation was deleted.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
const Token = AgentNetworkEvent.of('token', S.Struct({ n: S.Number }), { transient: true });
const Answer = AgentNetworkEvent.of('answer', S.Struct({ at: S.DateFromString }));
const Dig = AgentNetworkEvent.of('dig', S.Struct({}));

const contextId = 'chat';
const key = { namespace: principalNamespace(), contextId };
const MINUTE = 60_000;

const soon = <T>(done: Promise<T>): Promise<T> => letTimePass(done, 100);

function createDoor() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

const stops: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
});
afterEach(async () => {
  for (const stop of stops.splice(0)) await soon(stop());
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

/** A store with a clock of its own, and a process that takes over whatever it can. */
function sharedStore({ durable = true } = {}) {
  let ahead = 0;
  const clock = { currentTimeMillisUnsafe: () => Date.now() + ahead };
  const store = createInMemoryNetworkStore({ durable, clock });
  const runs = store.runs as RunLedger;
  /** Everybody was silent for longer than their lease. */
  const takeOver = async (): Promise<readonly RunRecord[]> => {
    ahead += MINUTE;
    const leaseMs = 60 * MINUTE;
    return runs.claim({ owner: 'somebody else', leaseMs, group: 'support', limit: 10 });
  };
  let ids = 0;
  const eventOf = (name: string, payload: unknown, runId: string): StoredEvent => ({
    name,
    meta: { runId, contextId, eventId: `other-${++ids}`, ts: Date.now(), depth: 1 },
    payload,
    channels: ['main'],
  });
  return {
    store,
    runs,
    takeOver,
    /** The other process goes on with the run. */
    goOn: (run: RunRecord, name: string, payload: unknown) =>
      store.append(run.key, eventOf(name, payload, run.runId), run),
    /** It ends it. */
    end: async (run: RunRecord, status: 'completed' | 'failed', payload: unknown) => {
      const event = eventOf(`m4trix:run.${status}`, payload, run.runId);
      await runs.close(run, { event, result: { status, payload } });
    },
    stored: async (of = key) => names((await store.readContext(of)).events),
  };
}
type Shared = ReturnType<typeof sharedStore>;

type Logic = (context: {
  readonly emit: (event: { name: string; payload: unknown }) => void;
  readonly signal: AbortSignal;
  readonly start: (event: { name: string; payload: unknown }, options?: object) => Promise<unknown>;
}) => Promise<void>;

/** A process with one agent, which does what `logic` says with `go`, and another one for `dig`. */
async function startProcess(
  { store }: Shared,
  logic: Logic,
  { digs = async () => {}, ...setup }: AgentNetworkSetupOptions & { readonly digs?: Logic } = {},
) {
  const error = vi.fn<Required<NetworkLogger>['error']>();
  const metrics: NetworkMetric[] = [];
  const traced: Array<{ runId: string; status?: string; error?: Error | undefined }> = [];
  const agentOf = (name: string, event: typeof Go | typeof Dig, logic: Logic) =>
    Agent.of(name)
      .listensTo([event])
      .emits([Step, Token, Answer, Dig])
      .logic((context) => logic(context as never));
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      for (const agent of [agentOf('worker', Go, logic), agentOf('digger', Dig, digs)]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    },
    {
      store,
      name: 'support',
      logger: { warn: vi.fn(), error },
      onMetric: (metric) => void metrics.push(metric),
      networkTracer: {
        ...noopNetworkTracer,
        onRunEnd: async ({ runId }, failure, info) =>
          void traced.push({ runId, status: info?.status, error: failure }),
      },
      ...setup,
    },
  );
  const app = await network.start();
  stops.push(() => app.stop());
  return { network, app, error, metrics, traced };
}

/** Reads `events` until they end, which may be much later. */
function listen(events: AsyncIterable<Envelope>) {
  const heard: Envelope[] = [];
  const done = (async () => {
    for await (const event of events) heard.push(event);
  })();
  return { heard, names: () => names(heard), done };
}

/** The stream of a client that begins a run with `go`. */
function open(app: RunningNetwork) {
  const api = app.expose(registerSSEStream({ triggerEvents: [Go] }));
  const post = FetchEndpoint.from(api, { requestToContextId: () => contextId }).handler();
  const headers = { 'content-type': 'application/json' };
  return openPage(post, new Request('http://test/', { method: 'POST', headers, body: '{}' }));
}

/** A worker that emits, waits until the test lets it go on, and emits more, whatever is said. */
function stubbornWorker() {
  const door = createDoor();
  const state = { isAborted: false, isDone: false };
  const logic: Logic = async ({ emit, signal }) => {
    signal.addEventListener('abort', () => {
      state.isAborted = true;
    });
    emit(Step.make({ n: 1 }));
    await door.opened;
    emit(Token.make({ n: 1 }));
    emit(Step.make({ n: 2 }));
    emit(Token.make({ n: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    emit(Answer.make({ at: new Date(0) }));
    state.isDone = true;
  };
  return { logic, state, goOn: door.open };
}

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
        error: expect.objectContaining({ name: 'RunLostError' }),
      },
    ]);
  });

  it('goes on for who has its handle, with what the other process makes of it', async () => {
    const { shared, worker, run, events, theirs } = await lostRun();
    const outcome = run.outcome();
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
    expect(traced).toEqual([expect.objectContaining({ status: 'cancelled' })]);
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
    expect(traced).toEqual([
      expect.objectContaining({
        status: 'cancelled',
        error: expect.objectContaining({ reason: 'deleted' }),
      }),
    ]);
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
