import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import { ConversationBusyError } from './run-errors.js';
import type { RunningNetwork } from './running-network.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';
import { collect, createTalk, names, Said, Say, say, type Talk } from './when-busy.spec-helper.js';

/**
 * Networks that share a store whose record of runs is `durable` are processes on one database: what
 * holds within one process holds across them.
 */

const contextId = 'chat';
const key = { namespace: 'anonymous', contextId };

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** What each process of the test is made of; `on` is the store they share. */
type ProcessOptions = AgentNetworkSetupOptions;

function sharedStore() {
  const store = createInMemoryNetworkStore({ durable: true });
  return { store, runs: store.runs as RunLedger };
}

/** A process: a network of its own, started. */
async function startProcess(
  options: ProcessOptions,
): Promise<{ readonly app: RunningNetwork; readonly talk: Talk }> {
  const talk = createTalk({ setup: options });
  const app = await talk.network.start({ recovery: false });
  stops.push(() => app.stop());
  return { app, talk };
}

describe('the name of a network', () => {
  const build = (options: AgentNetworkSetupOptions) => AgentNetwork.setup(() => {}, options);

  it('is required with a store that several processes share, and the error says how to give one', () => {
    const { store } = sharedStore();
    expect(() => build({ store })).toThrow(
      'AgentNetwork.setup: the store is shared by several processes, so the network needs a name: ' +
        "AgentNetwork.setup(callback, { store, name: 'support-chat' }). Give every process of this " +
        'network the same name, and every other network on the same database another one.',
    );
    expect(build({ store, name: 'support-chat' })).toBeInstanceOf(AgentNetwork);
  });

  it('is not required with any other store', () => {
    const { runs: _none, ...withoutRuns } = createInMemoryNetworkStore();
    expect(build({})).toBeInstanceOf(AgentNetwork);
    expect(build({ store: createInMemoryNetworkStore() })).toBeInstanceOf(AgentNetwork);
    expect(build({ store: withoutRuns })).toBeInstanceOf(AgentNetwork);
  });

  it.each([
    ['', 'AgentNetwork.setup: name must be a string of 1 to 255 characters'],
    ['n'.repeat(256), 'AgentNetwork.setup: name must be a string of 1 to 255 characters'],
    [7, 'AgentNetwork.setup: name must be a string of 1 to 255 characters'],
    ['a\0', 'AgentNetwork.setup: name must be well-formed Unicode without NUL characters'],
  ])('has to be one that a database can have in an index: %j', (name, message) => {
    expect(() => build({ name: name as string })).toThrow(message);
  });

  it('keeps apart the runs of networks that share a store', async () => {
    const { store } = sharedStore();
    const one = await startProcess({ store, name: 'support' });
    const other = await startProcess({ store, name: 'sales' });
    await one.app.start(say('a'), { contextId });

    const run = await other.app.start(say('b'), { contextId, whenBusy: 'reject' });

    other.talk.release('b');
    expect((await run.outcome()).status).toBe('completed');
  });

  it('may be that of a network with other events by mistake, and a warning says what it cannot read', async () => {
    const { store } = sharedStore();
    const { app, talk } = await startProcess({ store, name: 'support' });
    talk.release('a');
    const first = await app.start(say('a'), { contextId, idempotencyKey: 'k' });
    await first.outcome();
    const warn = vi.fn();
    const Other = AgentNetworkEvent.of('say', S.Struct({ count: S.Number }));
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('counter')
            .listensTo([Other])
            .logic(async () => {}),
        ).subscribe(mainChannel);
      },
      { store, name: 'support', logger: { warn, error: vi.fn() } },
    );
    const other = await network.start({ recovery: false });
    stops.push(() => other.stop());

    const run = await other.start(Other.make({ count: 1 }), { contextId, idempotencyKey: 'k' });

    expect(run).toMatchObject({ runId: first.runId, duplicate: true });
    expect(names(await collect(run.events()))).toEqual(['said', 'm4trix:run.completed']);
    expect(warn.mock.calls).toEqual([
      [
        expect.stringContaining('the handle of a run left out "say"'),
        expect.objectContaining({ event: 'say' }),
      ],
    ]);
  });

  it('is one for each network without one, also when they share a store', async () => {
    const store = createInMemoryNetworkStore();
    const one = await startProcess({ store });
    const other = await startProcess({ store });
    await one.app.start(say('a'), { contextId });

    const run = await other.app.start(say('b'), { contextId, whenBusy: 'reject' });

    other.talk.release('b');
    expect((await run.outcome()).status).toBe('completed');
  });
});

describe('a run in another process', () => {
  it('has its conversation to itself', async () => {
    const { store } = sharedStore();
    const [one, other] = [
      await startProcess({ store, name: 'support' }),
      await startProcess({ store, name: 'support' }),
    ];
    const first = await one.app.start(say('a'), { contextId });

    const refusal = other.app.start(say('b'), { contextId, whenBusy: 'reject' });

    await expect(refusal).rejects.toThrow(ConversationBusyError);
    await expect(refusal).rejects.toMatchObject({ contextId, runId: first.runId });
    expect(other.talk.heard).toEqual([]);

    one.talk.release('a');
    await first.outcome();
    other.talk.release('b');
    const second = await other.app.start(say('b'), { contextId, whenBusy: 'reject' });
    expect((await second.outcome()).status).toBe('completed');
  });

  it('is written down with all that is needed to carry it on, and with how it ended', async () => {
    const { store, runs } = sharedStore();
    const { app, talk } = await startProcess({ store, name: 'support' });
    const run = await app.start(say('a'), {
      contextId,
      until: Said,
      maxEvents: 10,
      maxDuration: '1 minute',
    });

    const record = (await runs.get(key, run.runId)) as RunRecord;
    const [start] = (await store.readRun(key, run.runId)).map(({ meta }) => meta.eventId);
    expect(record).toMatchObject({
      group: 'support',
      open: true,
      data: {
        version: 1,
        start: { eventId: start, name: 'say' },
        until: ['said'],
        limits: { maxEvents: 10, maxTokens: null },
        timeouts: { maxDuration: 60_000 },
      },
    });

    talk.release('a');
    await run.outcome();
    const payload = { reason: 'terminal-event', event: 'said' };
    expect(await runs.get(key, run.runId)).toMatchObject({
      open: false,
      result: { status: 'completed', payload },
    });
  });

  it('says of a run that was begun in it who did that', async () => {
    const { store, runs } = sharedStore();
    const Ask = AgentNetworkEvent.of('ask', S.Struct({}));
    const { network } = createTalk({
      setup: { store, name: 'support' },
      agents: [
        Agent.of('writer')
          .listensTo([Ask])
          .emits([Say])
          .logic(async ({ start }) => {
            await start(say('a'), { contextId: 'side', runId: 'child' });
          }),
      ],
    });
    const app = await network.start({ recovery: false });
    stops.push(() => app.stop());

    const parent = await app.start(Ask.make({}), { contextId });

    const side = { ...key, contextId: 'side' };
    await vi.waitFor(async () => expect(await runs.get(side, 'child')).toBeDefined());
    const [asked] = await store.readRun(key, parent.runId);
    expect(await runs.get(side, 'child')).toMatchObject({
      parentRunId: parent.runId,
      rootRunId: parent.runId,
      data: { begunBy: { agentId: 'writer', causationId: asked?.meta.eventId } },
    });
  });

  it('that starts with a transient event has its place, and no event of that in the store', async () => {
    const { store: inner, runs } = sharedStore();
    let calls = 0;
    const open: RunLedger['open'] = async (run) => {
      calls++;
      if (calls === 1) throw new Error('the database is starting up');
      return runs.open(run);
    };
    const store = { ...inner, runs: { ...runs, open } };
    const Nudge = AgentNetworkEvent.of('nudge', S.Struct({}), { transient: true });
    let goOn = (): void => {};
    const isLetGo = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('a')
            .listensTo([Nudge])
            .emits([Said])
            .logic(async ({ emit }) => {
              await isLetGo;
              emit(Said.make({ text: 'here' }));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(mainChannel);
      },
      { store, name: 'support' },
    );
    const app = await network.start({ recovery: false });
    stops.push(() => app.stop());
    const run = await app.start(Nudge.make({}), { contextId });

    expect(await runs.get(key, run.runId)).toMatchObject({
      open: true,
      data: { start: { name: 'nudge', eventId: expect.any(String) } },
    });
    await expect(app.start(Nudge.make({}), { contextId, whenBusy: 'reject' })).rejects.toThrow(
      ConversationBusyError,
    );
    goOn();
    await run.outcome();
    const events = await store.readRun(key, run.runId);
    expect(events.map(({ name }) => name)).toEqual(['said', 'm4trix:run.completed']);
  });
});

describe('a run that waits for one in another process', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [...FAKED] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Two processes; in the first one the run `a` goes on. */
  async function twoProcesses() {
    const { store } = sharedStore();
    const one = await startProcess({ store, name: 'support' });
    const other = await startProcess({ store, name: 'support' });
    const first = await one.app.start(say('a'), { contextId });
    return { store, one, other, first };
  }

  it('begins within two seconds of its end, before those that came later', async () => {
    const { store, one, other, first } = await twoProcesses();
    const second = await other.app.start(say('b'), { contextId });
    const third = await other.app.start(say('c'), { contextId });
    const events = collect(second.events());
    other.talk.releaseAll();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(other.talk.heard).toEqual([]);

    one.talk.release('a');
    await first.outcome();
    await vi.advanceTimersByTimeAsync(2_000);

    expect((await second.outcome()).status).toBe('completed');
    expect((await third.outcome()).status).toBe('completed');
    // It was told once that it waits, however often it asked for its place.
    expect(names(await events)).toEqual([
      'm4trix:run.queued',
      'say',
      'said',
      'm4trix:run.completed',
    ]);
    const stored = await store.readContext(key);
    expect(names(stored.events.filter(({ name }) => name !== 'said'))).toEqual(
      ['a', 'b', 'c'].flatMap(() => ['say', 'm4trix:run.completed']),
    );
    expect(stored.events.map(({ meta }) => meta.runId)).toEqual(
      [first, second, third].flatMap(({ runId }) => [runId, runId, runId]),
    );
    await other.talk.expectNothingLeft();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for it also when it is to interrupt the runs of its conversation', async () => {
    const { one, other, first } = await twoProcesses();
    const second = await other.app.start(say('b'), { contextId, whenBusy: 'interrupt' });
    other.talk.releaseAll();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(other.talk.heard).toEqual([]);

    one.talk.release('a');
    expect((await first.outcome()).status).toBe('completed');
    expect((await letTimePass(second.outcome(), 100)).status).toBe('completed');
  });

  it('asks no more once it is cancelled', async () => {
    const { other } = await twoProcesses();
    await vi.advanceTimersByTimeAsync(1);
    const timers = vi.getTimerCount();
    const second = await other.app.start(say('b'), { contextId });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(timers));

    expect(await second.cancel()).toBe(true);

    await other.talk.expectNothingLeft();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(timers);
  });

  it('asks for nothing while the one in its way goes on in its own process', async () => {
    const { store, runs } = sharedStore();
    const { app, talk } = await startProcess({ store, name: 'support' });
    const open = vi.spyOn(runs, 'open');
    const first = await app.start(say('a'), { contextId });
    const second = await app.start(say('b'), { contextId });

    const asked = open.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open).toHaveBeenCalledTimes(asked);

    talk.releaseAll();
    await Promise.all([first.outcome(), second.outcome()]);
  });
});
