import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { Principal } from '../principal.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { eventually } from './fake-clock.spec-helper.js';
import { storeKeyOf } from './history.js';
import {
  contextId,
  sharedStore,
  soon,
  startProcess,
  useFakeProcesses,
} from './processes.spec-helper.js';
import type { RecoveryOptions } from './recovery.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  type ProcessOptions,
  SECOND,
  startWith,
  storeCall,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { NetworkStartOptions } from './running-network.js';
import type { StoredPrincipal } from './stored-principal.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** Runs that cannot be carried on, or only in part, and what that costs. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Draft = AgentNetworkEvent.of('draft', S.Struct({ text: S.String }));
const Done = AgentNetworkEvent.of('done', S.Struct({ text: S.String }));

const writer = Agent.of('writer')
  .listensTo([Go])
  .emits([Draft])
  .logic(async ({ emit }) => emit(Draft.make({ text: 'hello' })));
const editor = (work: () => Promise<void> | void = () => {}) =>
  Agent.of('editor')
    .listensTo([Draft])
    .emits([Done])
    .logic(async ({ emit }) => {
      await work();
      emit(Done.make({ text: 'hello!' }));
    });
const forever = () => new Promise<void>(() => {});
type Agents = Parameters<Deployment['start']>[0];

/** Begins `r` in a process that is gone when the editor is at work. */
async function goneRun(
  servers: Deployment,
  agents: Agents = [writer, editor(forever)],
  options: object = {},
  setup?: ProcessOptions,
) {
  const first = await servers.start(agents, setup);
  await first.app.start(Go.make({}), { contextId, runId: 'r', ...options });
  await wait(SECOND);
  first.kill();
  return first;
}
const messageOf = (event: { readonly payload: unknown } | undefined): string =>
  (event?.payload as { error: { message: string } }).error.message;

describe('a run that crashes one process after the other', () => {
  it.each([
    [undefined, 3],
    [2, 2],
    [1, 1],
  ])('(maxCrashes: %s) is given to nobody any more after %s', async (maxCrashes, crashes) => {
    const servers = deployment();
    const work = vi.fn(forever);
    const start = { recovery: { ...(maxCrashes && { maxCrashes }) } };
    // It crashes them before anything of it is stored.
    const crashing = Agent.of('writer').listensTo([Go]).logic(work);
    for (let n = 1; n <= crashes; n++) {
      const next = await servers.start([crashing], { start });
      if (n === 1) await next.app.start(Go.make({}), { contextId, runId: 'r' });
      await eventually(() => expect(work).toHaveBeenCalledTimes(n));
      next.kill();
    }
    const last = await servers.start([crashing], { start });
    await untilOver(servers, 'r');
    expect(work).toHaveBeenCalledTimes(crashes);
    const event = (await servers.events()).at(-1);
    expect(event).toMatchObject({
      name: 'm4trix:run.failed',
      payload: { error: { kind: 'abandoned', name: 'RunAbandonedError' } },
    });
    expect(messageOf(event)).toContain(`${crashes} processes in a row have crashed`);
    expect(last.warn.mock.calls.flat().join()).toContain('ended run r as failed (abandoned)');
  });
});

describe('the principal of a run that is carried on', () => {
  const ada = { id: 'ada', plan: 'pro' };

  /** What the editor gets as its principal in the process that carries on a run of `ada`. */
  const start = async (recovery?: RecoveryOptions) => {
    const servers = deployment();
    await goneRun(servers, undefined, { principal: ada });
    const seen: Array<Principal | undefined> = [];
    const watcher = Agent.of('editor')
      .listensTo([Draft])
      .logic(async ({ principal }) => void seen.push(principal));
    const next = await servers.start([writer, watcher], {
      start: { ...(recovery && { recovery }) },
    });
    return { servers, next, seen };
  };

  it('is what `recovery.principal` makes of its id', async () => {
    const principal = vi.fn(async (id: string, _: StoredPrincipal) => ({ id, plan: 'pro' }));
    const { servers, seen } = await start({ principal });
    await untilOver(servers, 'r', contextId, 'ada');
    expect(seen).toEqual([ada]);
    expect(principal.mock.calls).toEqual([['ada', { kept: undefined, runId: 'r', contextId }]]);
  });

  it('is only its id without that', async () => {
    const { servers, seen } = await start();
    await untilOver(servers, 'r', contextId, 'ada');
    expect(seen).toEqual([{ id: 'ada' }]);
  });

  it('is not known any more: the run fails', async () => {
    const { servers, seen } = await start({ principal: () => undefined });
    await untilOver(servers, 'r', contextId, 'ada');
    expect(seen).toEqual([]);
    const events = await servers.events(contextId, 'ada');
    expect(messageOf(events.at(-1))).toContain('its principal is not known any more');
  });

  it('is asked for again when that fails', async () => {
    let isDown = true;
    const principal = async (id: string) => {
      if (isDown) throw new Error('no database');
      return { id, plan: 'pro' };
    };
    const { servers, seen, next } = await start({ principal });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(await servers.log(contextId, 'ada')).toEqual(['go', 'draft']);
    // Once, however often it tries.
    expect(next.error.mock.calls).toEqual([
      [expect.stringContaining('could not carry on'), new Error('no database')],
    ]);
    isDown = false;
    await untilOver(servers, 'r', contextId, 'ada');
    expect(seen).toEqual([ada]);
  });

  it('is refused when it is another one', async () => {
    const { servers, next } = await start({ principal: () => ({ id: 'bob' }) });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(await servers.log(contextId, 'ada')).toEqual(['go', 'draft']);
    expect(String(next.error.mock.calls[0]?.[1])).toContain('asked for "ada" and returned another');
  });
});

describe('a run that began in another version of the app', () => {
  it('goes on without the agents and events that this one does not have', async () => {
    const servers = deployment();
    const Old = AgentNetworkEvent.of('old', S.Struct({}));
    const former = Agent.of('former')
      .listensTo([Go])
      .emits([Old])
      .logic(async ({ emit }) => emit(Old.make({})));
    const former2 = Agent.of('old-reader').listensTo([Old]).logic(forever);
    await goneRun(servers, [writer, editor(forever), former, former2]);
    const next = await servers.start([writer, editor()]);
    await untilOver(servers, 'r');
    expect((await servers.log()).at(-1)).toBe('run.completed');
    expect(await servers.log()).toContain('done');
    expect(next.warn.mock.calls).toEqual([
      [
        '[m4trix] run r began in another version of this network, which had the agents "former", ' +
          '"old-reader" and the events "old": what those still had to do is left out, and the run goes ' +
          'on without them',
        { runId: 'r', agentIds: ['former', 'old-reader'], events: ['old'] },
      ],
    ]);
  });

  it.each([
    'agents',
    'events',
  ])('says which %s those are when there are no others', async (what) => {
    const servers = deployment();
    const Old = AgentNetworkEvent.of('old', S.Struct({}));
    const former = Agent.of('former').listensTo([Go]);
    const before = former.emits([Old]).logic(async ({ emit }) => {
      if (what === 'events') emit(Old.make({}));
    });
    const now = former.logic(async () => {});
    await goneRun(servers, [writer, editor(forever), before]);
    const next = await servers.start([writer, editor(), ...(what === 'events' ? [now] : [])]);
    await untilOver(servers, 'r');
    const left = what === 'events' ? 'the events "old"' : 'the agents "former"';
    expect(next.warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining(`another version of this network, which had ${left}: what those`),
    ]);
  });

  it('says so also of an agent that had stored nothing yet', async () => {
    const servers = deployment();
    const answer = Agent.of('answer').listensTo([Go]).emits([Done]).logic(forever);
    const quiet = Agent.of('quiet')
      .listensTo([Go])
      .logic(async () => {});
    await goneRun(servers, [answer, quiet]);
    const next = await servers.start([quiet]);
    await untilOver(servers, 'r');
    expect(next.warn.mock.calls).toEqual([
      [
        expect.stringContaining('another version of this network, which had the agents "answer"'),
        { runId: 'r', agentIds: ['answer'], events: [] },
      ],
    ]);
  });

  it('gives an agent that is new all of the run, also when the old one with another name was done', async () => {
    const servers = deployment();
    const paid: string[] = [];
    const cashier = (agentId: string) =>
      Agent.of(agentId)
        .listensTo([Go])
        .logic(async ({ once }) => {
          await once('charge', () => void paid.push(agentId));
        });
    await goneRun(servers, [writer, editor(forever), cashier('cashier'), cashier('bank')]);
    expect(paid).toEqual(['cashier', 'bank']);
    await servers.start([writer, editor(), cashier('till'), cashier('bank')]);
    await untilOver(servers, 'r');
    expect(paid).toEqual(['cashier', 'bank', 'till']);
  });

  it('says nothing of that when the older version did not say which agents it had', async () => {
    const store = connectionTo(
      createInMemoryNetworkStore({ durable: true }),
      (name, goOn, args) => {
        const { data } = args[0] as { data?: { agents?: readonly string[] } };
        if (name === 'runs.open') delete data?.agents;
        return goOn();
      },
    );
    const servers = deployment(store);
    const answer = Agent.of('answer').listensTo([Go]).emits([Done]).logic(forever);
    const quiet = Agent.of('quiet')
      .listensTo([Go])
      .logic(async () => {});
    await goneRun(servers, [answer, quiet]);
    expect((await servers.record('r'))?.data).not.toHaveProperty('agents');
    const next = await servers.start([quiet]);
    await untilOver(servers, 'r');
    expect((await servers.log()).at(-1)).toBe('run.completed');
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('fails when an agent is still to handle an event that its schema does not read any more', async () => {
    const servers = deployment();
    await goneRun(servers);
    const NewDraft = AgentNetworkEvent.of('draft', S.Struct({ text: S.Number }));
    const work = vi.fn();
    const reader = Agent.of('editor')
      .listensTo([NewDraft])
      .logic(async () => work());
    await servers.start([reader]);
    await untilOver(servers, 'r');
    expect(work).not.toHaveBeenCalled();
    const events = await servers.events();
    expect(messageOf(events.at(-1))).toContain('agent "editor" was still to handle "draft"');
    expect(messageOf(events.at(-1))).toContain('(at text)');
    expect(messageOf(events.at(-1))).toContain(events[1]?.meta.eventId);
  });

  it('goes on when that event was handled before', async () => {
    const servers = deployment();
    const Next = AgentNetworkEvent.of('next', S.Struct({}));
    const Other = AgentNetworkEvent.of('done', S.Struct({ text: S.String }));
    const last = (work: () => Promise<void>) =>
      Agent.of('last').listensTo([Other]).emits([Next]).logic(work);
    await goneRun(servers, [writer, editor(), last(forever)]);
    const NewDraft = AgentNetworkEvent.of('draft', S.Struct({ text: S.Number }));
    const reader = Agent.of('editor').listensTo([NewDraft]).logic(forever);
    const done = vi.fn(async () => {});
    await servers.start([reader, last(done)]);
    await untilOver(servers, 'r');
    expect(done).toHaveBeenCalledTimes(1);
  });
});

it('a run that began with a transient event is failed, as that is stored nowhere', async () => {
  const servers = deployment();
  const Ping = AgentNetworkEvent.of('ping', S.Struct({}), { transient: true });
  const ponger = Agent.of('ponger').listensTo([Ping]).logic(forever);
  const first = await servers.start([ponger]);
  await first.app.start(Ping.make({}), { contextId, runId: 'r' });
  await wait(SECOND);
  first.kill();
  await servers.start([ponger]);
  await untilOver(servers, 'r');
  const events = await servers.events();
  expect(events.map(({ name }) => name)).toEqual(['m4trix:run.failed']);
  expect(messageOf(events[0])).toContain('it began with "ping", a transient event');
});

it('a run whose end is stored is only closed, should a store not do both at once', async () => {
  const servers = deployment();
  await goneRun(servers);
  const payload = { reason: 'settled', usage: { inputTokens: 3 } };
  const [go] = await servers.events();
  const end = { name: 'm4trix:run.completed', meta: { ...go?.meta, eventId: 'end' }, payload };
  await servers.store.append(storeKeyOf({ contextId }), end as StoredEvent);
  const work = vi.fn();
  await servers.start([writer, editor(work)]);
  const record = await untilOver(servers, 'r');
  expect(record?.result).toMatchObject({ status: 'completed', payload });
  expect(await servers.log()).toEqual(['go', 'draft', 'run.completed']);
  expect(work).not.toHaveBeenCalled();
});

it('the limits of a run hold for all of it, wherever it goes on', async () => {
  const servers = deployment();
  const Loop = AgentNetworkEvent.of('loop', S.Struct({ n: S.Number }));
  const looping = (at: number) =>
    Agent.of('looping')
      .listensTo([Go, Loop])
      .emits([Loop])
      .logic(async ({ triggerEvent, emit, reportUsage }) => {
        const { n } = triggerEvent.name === 'loop' ? triggerEvent.payload : { n: 0 };
        reportUsage({ inputTokens: 1, outputTokens: 1 });
        if (n === at) await forever();
        emit(Loop.make({ n: n + 1 }));
      });
  await goneRun(servers, [looping(4)], { maxEvents: 8 });
  await servers.start([looping(-1)]);
  const record = await untilOver(servers, 'r');
  expect(record?.result).toMatchObject({
    status: 'failed',
    // What the first process reported for the event that it was at is lost with it.
    payload: { error: { kind: 'limit-exceeded' }, usage: { inputTokens: 8, outputTokens: 8 } },
  });
  expect((await servers.log()).filter((name) => name === 'loop')).toHaveLength(7);
});

it('a run that has spent its budget fails, when its process could not say so any more', async () => {
  const servers = deployment();
  const Part = AgentNetworkEvent.of('part', S.Struct({}));
  const boss = Agent.of('boss')
    .listensTo([Go])
    .emits([Part])
    .logic(async ({ start }) => void (await start(Part.make({}), { contextId: 'part' })));
  const spender = Agent.of('spender')
    .listensTo([Part])
    .logic(async ({ reportUsage }) => {
      reportUsage({ inputTokens: 12, outputTokens: 0 });
      await forever();
    });
  const dieAt: DieAt = ({ name, runId }) =>
    name === 'runs.close' && runId === 'r' ? 'before' : undefined;
  const first = await servers.start([boss, spender], { dieAt });
  await first.app.start(Go.make({}), { contextId, runId: 'r', maxTokens: 10 });
  await first.dead();
  await servers.start([boss, spender]);
  const record = await untilOver(servers, 'r');
  expect(record?.result).toMatchObject({
    status: 'failed',
    payload: { error: { kind: 'limit-exceeded', limit: 'tokens' }, usage: { inputTokens: 12 } },
  });
  expect(await servers.log()).not.toContain('run.recovered');
});

describe('a run in the way of a new one', () => {
  it('is carried on, and the new one waits for it', async () => {
    const servers = deployment();
    await goneRun(servers);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    const next = await servers.start([writer, editor()], {
      start: { recovery: { poll: '1 hour' } },
    });
    const run = await next.app.start(Go.make({}), { contextId, runId: 'next' });
    await soon(run.outcome());
    const runs = (await servers.events()).map(({ name, meta }) => `${meta.runId} ${name}`);
    expect(runs).toEqual([
      ...['r go', 'r draft', 'r m4trix:run.recovered', 'r done', 'r m4trix:run.completed'],
      ...['next go', 'next draft', 'next done', 'next m4trix:run.completed'],
    ]);
  });

  it('is ended with `recovery: false`', async () => {
    const servers = deployment();
    await goneRun(servers);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    const next = await servers.start([writer, editor()], { start: { recovery: false } });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(await servers.log()).toEqual(['go', 'draft']);
    const run = await next.app.start(Go.make({}), { contextId, runId: 'next' });
    await soon(run.outcome());
    expect((await servers.log()).slice(2, 4)).toEqual(['run.failed', 'go']);
  });
});

describe('looking for such runs', () => {
  /** How often the ledger is asked in a minute. */
  const claimsWith = async (
    store: Deployment['store'],
    start?: NetworkStartOptions,
    setup = {},
  ) => {
    let claims = 0;
    const counting = connectionTo(store, (name, goOn, args) => {
      if (storeCall(name, args).name === 'runs.claim') claims++;
      return goOn();
    });
    await startWith(counting, [writer], { ...(start && { start }), ...setup });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    return claims;
  };
  const durable = () => createInMemoryNetworkStore({ durable: true });

  it('is one call every two seconds, or every `poll`', async () => {
    expect(await claimsWith(durable())).toBe(31);
    expect(await claimsWith(durable(), { recovery: { poll: '20 seconds' } })).toBe(4);
    expect(await claimsWith(durable(), undefined, { lease: '5 seconds' })).toBe(61);
  });

  it('is not done with `recovery: false`, or in a store that no other process shares', async () => {
    expect(await claimsWith(durable(), { recovery: false })).toBe(0);
    expect(await claimsWith(createInMemoryNetworkStore())).toBe(0);
    const { runs: _runs, ...events } = createInMemoryNetworkStore();
    expect(await claimsWith(events)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on when the store fails, and says so once', async () => {
    const servers = deployment();
    await goneRun(servers);
    let isDown = true;
    const store = connectionTo(servers.store, async (name, goOn) => {
      if (isDown && name.startsWith('runs.')) throw new Error('down');
      return goOn();
    });
    const next = await startWith(store, [writer, editor()]);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(next.error).toHaveBeenCalledTimes(1);
    isDown = false;
    await untilOver(servers, 'r');
    expect(await servers.log()).toContain('done');
  });

  it('also finds what it got when that answer was lost', async () => {
    const servers = deployment();
    await goneRun(servers);
    let isLost = false;
    const store = connectionTo(servers.store, async (name, goOn) => {
      const answer = await goOn();
      if (name !== 'runs.claim' || isLost || (answer as readonly unknown[]).length === 0)
        return answer;
      isLost = true;
      throw new Error('the connection broke');
    });
    await startWith(store, [writer, editor()]);
    await untilOver(servers, 'r');
    expect(isLost).toBe(true);
    expect((await servers.events())[2]).toMatchObject({ payload: { attempt: 2 } });
  });

  /**
   * A process whose first claim only gets to the store right before the one that would find the run:
   * `answer` is what the process hears of that.
   */
  const claimTooLate = async (answer: 'nothing' | 'an error') => {
    const servers = deployment();
    await goneRun(servers);
    let claimLate: (() => Promise<void>) | undefined;
    let isLate = false;
    const store = connectionTo(servers.store, async (name, goOn) => {
      if (name !== 'runs.claim') return goOn();
      if (!claimLate) {
        return new Promise((resolve, reject) => {
          claimLate = async () => resolve(await goOn());
          if (answer === 'an error') reject(new Error('the connection broke'));
        });
      }
      if (!isLate && (await servers.record('r'))?.claimable) {
        isLate = true;
        await claimLate();
      }
      return goOn();
    });
    const next = await startWith(store, [writer, editor()]);
    await waitUntil(() => expect(isLate).toBe(true));
    return { servers, next };
  };

  it('also finds what it got when the store did that after it was given up', async () => {
    const { servers } = await claimTooLate('nothing');
    await untilOver(servers, 'r');
    expect((await servers.events())[2]).toMatchObject({ payload: { attempt: 2 } });
  });

  it('also finds what it got without a word of it, once that is in the way of a new run', async () => {
    const { servers, next } = await claimTooLate('an error');
    const run = await soon(next.app.start(Go.make({}), { contextId, runId: 'next' }));
    await soon(run.outcome());
    expect(await servers.record('r')).toMatchObject({ open: false, crashes: 1 });
  });

  it('reads a run again when the store does not give all of it at once', async () => {
    const servers = deployment();
    await goneRun(servers);
    let times = 0;
    const store = connectionTo(servers.store, async (name, goOn) => {
      if (name === 'runs.notes' && ++times < 3) throw new Error('not now');
      return goOn();
    });
    await startWith(store, [writer, editor()]);
    await untilOver(servers, 'r');
    expect(times).toBe(3);
    expect(await servers.log()).toEqual([
      ...['go', 'draft', 'run.recovered', 'done', 'run.completed'],
    ]);
  });

  it('gives a run back to who has not heard yet that it had lost it', async () => {
    const servers = deployment();
    let isMute = false;
    const store = connectionTo(servers.store, async (name, goOn) => {
      if (isMute && ['runs.heartbeat', 'runs.claim'].includes(name)) throw new Error('not now');
      return goOn();
    });
    const work = vi.fn(forever);
    const { app } = await startWith(store, [writer, editor(work)]);
    await app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(work).toHaveBeenCalledTimes(1));
    isMute = true;
    const other = await servers.start([writer, editor(forever)]);
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    other.kill();
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    expect(await servers.record('r')).toMatchObject({ epoch: 2 });

    isMute = false;
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    expect(await servers.record('r')).toMatchObject({ epoch: 3 });
    // What it did in the run before is dropped, and it begins once more.
    expect(work).toHaveBeenCalledTimes(2);
    expect((await servers.log()).filter((name) => name === 'run.recovered')).toHaveLength(2);
  });

  it('does nothing any more when the app stops while it reads a run', async () => {
    const servers = deployment();
    await goneRun(servers);
    let answer = (): void => {};
    const read = vi.fn();
    const store = connectionTo(servers.store, async (name, goOn) => {
      if (name === 'runs.notes') {
        read();
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      }
      return goOn();
    });
    const { app, error } = await startWith(store, [writer, editor()]);
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    await waitUntil(() => expect(read).toHaveBeenCalled());
    const stopped = app.stop();
    answer();
    await soon(stopped);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await servers.log()).toEqual(['go', 'draft']);
    expect(error).not.toHaveBeenCalled();
  });

  it('ends with the app, which leaves its runs to others at once', async () => {
    const servers = deployment();
    const { app } = await servers.start([writer, editor()]);
    await app.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('`recovery` of `network.start`', () => {
  it.each<[object, string]>([
    [{ maxCrashes: 0 }, 'recovery.maxCrashes must be a positive integer, got 0'],
    [{ maxCrashes: 1.5 }, 'recovery.maxCrashes must be a positive integer, got 1.5'],
    [{ principal: 'ada' }, 'recovery.principal must be a function'],
    [{ poll: '0 seconds' }, 'recovery.poll'],
    [{ poll: 'soon' }, 'recovery.poll'],
  ])('refuses %j', async (recovery, message) => {
    await expect(
      startProcess(sharedStore(), async () => {}, { start: { recovery } as NetworkStartOptions }),
    ).rejects.toThrow(message);
  });
});
