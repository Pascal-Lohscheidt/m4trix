import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { Principal } from '../principal.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { type Context, timeOf, untilAborted } from './handover.spec-helper.js';
import { createDoor, MINUTE, soon, useFakeProcesses } from './processes.spec-helper.js';
import type { RecoveryOptions } from './recovery.js';
import {
  type Deployment,
  deployment,
  type ProcessOptions,
  SECOND,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { RunResult } from './run-data.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunRecord } from './stores/run-ledger.js';

/** A run that a process has taken over, and which another one gets when that process is stopped. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({ by: S.String }));

type Work = (context: Context) => Promise<unknown> | unknown;
const worker = (by: string, work: Work = () => {}) => [
  Agent.of('worker')
    .listensTo([Go])
    .emits([Done])
    .logic(async (context) => {
      await work(context as never);
      context.emit(Done.make({ by }));
    }),
];

/** The run of `id`, in a conversation of its own, which its process has handed over. */
async function leftRun(servers = deployment(), id = 'ada') {
  const first = await servers.start(worker('first', untilAborted));
  await first.app.start(Go.make({}), { contextId: id, runId: id, principal: { id } });
  await waitUntil(async () => expect(await servers.log(id, id)).toEqual(['go']));
  await soon(first.app.stop());
  return servers;
}
const recordOf = (servers: Deployment, id = 'ada') => servers.record(id, id, id);
const logOf = (servers: Deployment, id = 'ada') => servers.log(id, id);
const askingFor = (principal: RecoveryOptions['principal']): ProcessOptions => ({
  start: { recovery: { ...(principal && { principal }) } },
});
const isOver = (servers: Deployment, id = 'ada') =>
  waitUntil(async () => expect(await recordOf(servers, id)).toMatchObject({ open: false }));
const takenOver = (servers: Deployment, epoch: number) =>
  waitUntil(async () => expect(await recordOf(servers)).toMatchObject({ epoch }));

describe('a run whose principal nobody knows yet, when the process stops that has it', () => {
  const trouble: Record<string, () => Promise<Principal>> = {
    'does not answer': () => new Promise(() => {}),
    throws: () => Promise.reject(new Error('no such row')),
  };

  it.each([
    ['does not answer', SECOND, undefined],
    ['throws', 3 * SECOND, undefined],
    // It waits for its next try, and nothing else goes on.
    ['throws', SECOND, '10 minutes'],
  ] as const)('is free at once (it %s, for %ims, drain %s)', async (what, ms, drain) => {
    const servers = await leftRun();
    const old = await servers.start(worker('old'), askingFor(trouble[what]));
    await takenOver(servers, 2);
    await wait(ms);
    expect(await timeOf(() => old.app.stop(drain ? { drain } : {}))).toBeLessThan(SECOND);
    expect(await recordOf(servers)).toMatchObject({ open: true, claimable: true, crashes: 0 });

    const next = await servers.start(worker('next'));
    const begunAt = Date.now();
    await isOver(servers);
    expect(Date.now() - begunAt).toBeLessThan(3 * SECOND);
    expect(await logOf(servers)).toEqual(['go', 'run.recovered', 'done', 'run.completed']);
    expect(await recordOf(servers)).toMatchObject({ epoch: 3, crashes: 0 });
    // The first one said that it tries again, and does so no more.
    expect(old.error).toHaveBeenCalledTimes(what === 'throws' ? 1 : 0);
    expect(next.error).not.toHaveBeenCalled();
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('is waited for while the app looks it up, as long as there is time to drain', async () => {
    const servers = await leftRun();
    const door = createDoor();
    const principal = async (id: string) => {
      await door.opened;
      return { id };
    };
    const old = await servers.start(worker('old'), askingFor(principal));
    await takenOver(servers, 2);
    const stopped = old.app.stop({ drain: '1 minute' });
    await wait(5 * SECOND);
    door.open();
    expect(await timeOf(() => stopped)).toBeLessThan(SECOND);
    expect((await servers.events('ada', 'ada')).at(-2)?.payload).toEqual({ by: 'old' });
    expect(await recordOf(servers)).toMatchObject({ epoch: 2, open: false });
  });

  it('does not begin any more when it is known too late', async () => {
    const servers = await leftRun();
    const door = createDoor();
    const old = await servers.start(
      worker('old'),
      askingFor(async (id) => {
        await door.opened;
        return { id };
      }),
    );
    await takenOver(servers, 2);
    await soon(old.app.stop());
    door.open();
    await wait(MINUTE);
    expect(await logOf(servers)).toEqual(['go']);
  });

  it('has five minutes in the next process as well', async () => {
    const servers = await leftRun();
    const principal = vi.fn(trouble.throws as () => Promise<Principal>);
    const old = await servers.start(worker('old'), askingFor(principal));
    await wait(4 * MINUTE);
    await soon(old.app.stop());
    const asked = principal.mock.calls.length;
    const begunAt = Date.now();
    await servers.start(worker('next'), askingFor(principal));
    await wait(4 * MINUTE);
    expect(await recordOf(servers)).toMatchObject({ open: true });
    // From the beginning: it does not wait for half a minute at once.
    expect(principal.mock.calls.length).toBeGreaterThanOrEqual(2 * asked - 1);
    await isOver(servers);
    expect(Date.now() - begunAt).toBeLessThan(6 * MINUTE);
    expect(await recordOf(servers)).toMatchObject({
      result: {
        payload: { error: { message: expect.stringContaining('for 5 minutes: no such row') } },
      },
    });
  });
});

describe('a run that may be what processes crash of', () => {
  /** A process that crashes while it is at work on the run. */
  const crashWith = async (servers: Deployment) => {
    const atWork = createDoor();
    const server = await servers.start(
      worker('crashes', () => {
        atWork.open();
        return new Promise(() => {});
      }),
    );
    await soon(atWork.opened);
    await wait(SECOND);
    server.kill();
    // Until its lease is over.
    await wait(31 * SECOND);
    return server;
  };

  it('is none for having been handed over ten times', async () => {
    const servers = await leftRun();
    for (let n = 1; n <= 10; n++) {
      const server = await servers.start(worker(`${n}`, untilAborted));
      await waitUntil(async () =>
        expect((await logOf(servers)).filter((name) => name === 'run.recovered')).toHaveLength(n),
      );
      await wait(SECOND);
      await soon(server.app.stop());
      expect(server.warn).not.toHaveBeenCalled();
      expect(server.error).not.toHaveBeenCalled();
    }
    // Nor after one crash.
    await crashWith(servers);
    const next = await servers.start(worker('next'));
    await isOver(servers);
    expect((await servers.events('ada', 'ada')).at(-2)?.payload).toEqual({ by: 'next' });
    expect(await recordOf(servers)).toMatchObject({ epoch: 13, crashes: 1 });
    expect(next.warn).not.toHaveBeenCalled();
  });

  it('is still one in the next process, when the one stops in which it waits for its turn', async () => {
    const servers = await leftRun(await leftRun(deployment(), 'bob'));
    for (let n = 0; n < 2; n++) await crashWith(servers);
    const suspects = (count: number) =>
      ['ada', 'bob'].map((id) =>
        expect.stringMatching(`run ${id} may be .* for the crash of ${count} processes in a row`),
      );
    const begun: string[] = [];
    const patient = (by: string) =>
      worker(by, (context) => {
        begun.push(by);
        return untilAborted(context);
      });
    for (const by of ['old', 'next']) {
      const server = await servers.start(patient(by));
      await waitUntil(() => expect(server.warn).toHaveBeenCalledTimes(2));
      await wait(10 * SECOND);
      // The other one has to wait for a minute.
      expect(begun.splice(0)).toEqual([by]);
      const told = server.warn.mock.calls.map(([message]) => message).sort();
      expect(told).toEqual(suspects(2));
      expect(await timeOf(() => server.app.stop({ drain: '1 second' }))).toBeLessThan(2 * SECOND);
      for (const id of ['ada', 'bob']) {
        expect(await recordOf(servers, id)).toMatchObject({ claimable: true, crashes: 2 });
      }
    }

    // That one is the third for the run that it has begun with.
    await crashWith(servers);
    await servers.start(worker('last'));
    for (const id of ['ada', 'bob']) await isOver(servers, id);
    const ends = await Promise.all(['ada', 'bob'].map((id) => recordOf(servers, id)));
    expect(ends.map((record) => (record?.result as RunResult).status).sort()).toEqual([
      'completed',
      'failed',
    ]);
  });

  it('does not begin any more during the time to drain, nor hold up the stop', async () => {
    const servers = await leftRun(await leftRun(deployment(), 'bob'));
    for (let n = 0; n < 2; n++) await crashWith(servers);
    const [atWork, door] = [createDoor(), createDoor()];
    const old = await servers.start(
      worker('old', () => {
        atWork.open();
        return door.opened;
      }),
    );
    await waitUntil(() => expect(old.warn).toHaveBeenCalledTimes(2));
    await soon(atWork.opened);
    const stopped = old.app.stop({ drain: '10 minutes' });
    await wait(10 * SECOND);
    door.open();
    expect(await timeOf(() => stopped)).toBeLessThan(SECOND);
    const records = await Promise.all(['ada', 'bob'].map((id) => recordOf(servers, id)));
    expect(records.map((record) => record?.open).sort()).toEqual([false, true]);
    expect(records.find((record) => record?.open)).toMatchObject({ claimable: true });
  });
});

describe('a run that two processes hand to and fro', () => {
  const Ping = AgentNetworkEvent.of('ping', S.Struct({}));
  const Pong = AgentNetworkEvent.of('pong', S.Struct({}));

  /** Looks into its inbox, asks in vain, does a step and says so; then it is at work until it stops. */
  const busy = Agent.of('busy')
    .listensTo([Go, Pong])
    .emits([Ping, Done])
    .logic(async ({ inbox, ask, once, emit, signal }) => {
      inbox.take();
      await ask(Ping.make({}), Pong, { timeout: '5 seconds' }).catch(() => {});
      await once('step', async () => {});
      emit(Done.make({ by: 'busy' }));
      inbox.has();
      await untilAborted({ signal });
    });

  it.each([
    ['agents that got somewhere', [busy]],
    ['one that only waits', worker('patient', untilAborted)],
  ])('costs the same each time, with %s', async (_, agents) => {
    const calls: string[] = [];
    const store = createInMemoryNetworkStore({ durable: true });
    const servers = deployment(
      connectionTo(store, (name, goOn) => {
        if (name !== 'runs.heartbeat') calls.push(name);
        return goOn();
      }),
    );
    let server = await servers.start(agents);
    await server.app.start(Go.make({}), {
      contextId: 'ada',
      runId: 'ada',
      principal: { id: 'ada' },
    });
    const costs: Array<{ readonly calls: string[]; readonly notes: number }> = [];
    for (let n = 1; n <= 20; n++) {
      await wait(10 * SECOND);
      calls.length = 0;
      await soon(server.app.stop());
      server = await servers.start(agents);
      await waitUntil(async () =>
        expect((await logOf(servers)).filter((name) => name === 'run.recovered')).toHaveLength(n),
      );
      await wait(SECOND);
      const record = (await recordOf(servers)) as RunRecord;
      const notes = (await store.runs?.notes(record))?.length ?? 0;
      const own = calls.filter((name) => name !== 'readContext' && name !== 'runs.get');
      costs.push({ calls: own.sort(), notes });
    }
    // The first one says how far the run had come until then.
    expect(costs.slice(2)).toEqual(costs.slice(2).map(() => costs[1]));
    expect(server.warn).not.toHaveBeenCalled();
  });
});
