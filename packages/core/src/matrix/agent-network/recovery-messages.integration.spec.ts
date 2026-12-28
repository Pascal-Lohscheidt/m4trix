import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import { type Deployment, deployment, SECOND, untilOver, wait } from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * What other processes have sent to a run whose process is gone, before the next one carries it on
 * (`network.start({ recovery })`).
 */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Dig = AgentNetworkEvent.of('dig', S.Struct({}));
const Dug = AgentNetworkEvent.of('dug', S.Struct({}));
const Heard = AgentNetworkEvent.of('heard', S.Struct({ status: S.String }));

/** Notes what its agents do, and stops for good at `at`. */
const until = (at?: string) => {
  const did: string[] = [];
  const work = (step: string): Promise<void> | void => {
    did.push(step);
    return step === at ? new Promise(() => {}) : undefined;
  };
  return { did, work };
};

/** A boss who begins a run for a digger, and somebody who hears what came of it. */
const team = (work: ReturnType<typeof until>['work']) => [
  Agent.of('boss')
    .listensTo([Go])
    .emits([Dig])
    .logic(async ({ start }) => {
      await start(Dig.make({}), { until: Dug, contextId: 'mine' });
      await work('boss');
    }),
  Agent.of('digger')
    .listensTo([Dig])
    .emits([Dug])
    .logic(async ({ emit }) => {
      await work('dig');
      emit(Dug.make({}));
    }),
  Agent.of('ear')
    .listensTo([ChildRunEnded])
    .emits([Heard])
    .logic(async ({ triggerEvent, emit }) => {
      await work('hear');
      emit(Heard.make({ status: triggerEvent.payload.status }));
    }),
];

/** A process that dies while its digger is at work, and another one that has not found out yet. */
const withLost = async (servers: Deployment) => {
  const [a, b] = [until('dig'), until()];
  const first = await servers.start(team(a.work));
  const second = await servers.start(team(b.work));
  await first.app.start(Go.make({}), { contextId, runId: 'r' });
  await soon(vi.waitFor(() => expect(a.did).toEqual(['boss', 'dig'])));
  await wait(SECOND);
  first.kill();
  const [dig] = await servers.events('mine');
  return { second, did: b.did, inner: dig?.meta.runId as string };
};

describe('a run that was to be cancelled when its process was gone', () => {
  it('ends, with all that was begun in it, and nobody works on it again', async () => {
    const servers = deployment();
    const { second, did, inner } = await withLost(servers);
    expect(await soon(second.app.cancel('r'))).toBe(true);
    expect(await servers.log()).toEqual(['go', 'child.started']);

    await untilOver(servers, 'r');
    expect(did).toEqual([]);
    expect((await servers.events()).slice(2)).toMatchObject([
      { name: 'm4trix:run.cancelled', payload: { reason: 'requested' } },
    ]);
    expect(await servers.record(inner, 'mine')).toMatchObject({
      open: false,
      result: { status: 'cancelled', payload: { reason: 'parent-ended' } },
    });
    await wait(60 * SECOND);
    expect(did).toEqual([]);
    expect(second.warn).not.toHaveBeenCalled();
    expect(second.error).not.toHaveBeenCalled();
  });

  it('ends alone when only that one was: the run it was begun in goes on, and is told', async () => {
    const servers = deployment();
    const { second, did, inner } = await withLost(servers);
    expect(await soon(second.app.cancel(inner))).toBe(true);
    await untilOver(servers, 'r');
    expect(did).toEqual(['hear']);
    expect(await servers.log('mine')).toEqual(['dig', 'run.cancelled']);
    expect(await servers.log()).toEqual([
      ...['go', 'child.started', 'run.recovered', 'child.ended', 'heard', 'run.completed'],
    ]);
    expect((await servers.events()).at(-2)).toMatchObject({ payload: { status: 'cancelled' } });
  });

  it('has the run it was begun in wait until the store has its end', async () => {
    let isDown = false;
    const store = connectionTo(createInMemoryNetworkStore({ durable: true }), (name, goOn) => {
      if (isDown && name === 'runs.close') throw new Error('the store is down');
      return goOn();
    });
    const servers = deployment(store);
    const { second, did, inner } = await withLost(servers);
    await soon(second.app.cancel(inner));
    isDown = true;
    await wait(60 * SECOND);
    expect(did).toEqual([]);
    expect(await servers.log()).toEqual(['go', 'child.started']);
    expect(second.error.mock.calls.map(([line]) => line)).toEqual([
      `[m4trix] could not close run ${inner}:`,
      '[m4trix] could not carry on run r yet, trying again:',
    ]);

    isDown = false;
    await untilOver(servers, 'r');
    expect(did).toEqual(['hear']);
    expect((await servers.events()).at(-2)).toMatchObject({ payload: { status: 'cancelled' } });
  });

  it('stays over when the store fails before the run it was begun in can go on', async () => {
    let isDown = false;
    const store = connectionTo(createInMemoryNetworkStore({ durable: true }), (name, goOn) => {
      if (isDown && name === 'runs.notes') throw new Error('the store is down');
      return goOn();
    });
    const servers = deployment(store);
    const { second, did, inner } = await withLost(servers);
    await soon(second.app.cancel(inner));
    isDown = true;
    await wait(60 * SECOND);
    expect(await servers.record(inner, 'mine')).toMatchObject({ open: false });
    expect(second.error.mock.calls.map(([line]) => line)).toEqual([
      '[m4trix] could not carry on run r yet, trying again:',
    ]);

    // The next try has only what is left.
    isDown = false;
    await untilOver(servers, 'r');
    expect(did).toEqual(['hear']);
    expect(await servers.log('mine')).toEqual(['dig', 'run.cancelled']);
    expect((await servers.events()).at(-2)).toMatchObject({ payload: { status: 'cancelled' } });
  });
});
