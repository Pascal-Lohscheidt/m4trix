import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { Principal } from '../principal.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { MINUTE, soon, useFakeProcesses } from './processes.spec-helper.js';
import type { RecoveryOptions } from './recovery.js';
import {
  type Deployment,
  deployment,
  SECOND,
  startWith,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';

/** One run that cannot be carried on is no trouble of the others, and of nobody for good. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({}));

const worker = (work: () => Promise<void> | void = () => {}) =>
  Agent.of('worker')
    .listensTo([Go])
    .emits([Done])
    .logic(async ({ emit }) => {
      await work();
      emit(Done.make({}));
    });
const forever = () => new Promise<void>(() => {});

/** The run of each of `users`, in a conversation of its own, whose process is gone. */
async function goneRuns(servers: Deployment, users: readonly string[]) {
  const first = await servers.start([worker(forever)]);
  for (const id of users) {
    await first.app.start(Go.make({}), { contextId: id, runId: id, principal: { id } });
  }
  await wait(SECOND);
  first.kill();
  return first;
}
const recovery = (principal: RecoveryOptions['principal']) => ({
  start: { recovery: { ...(principal && { principal }) } },
});
const isOpen = async (servers: Deployment, id: string) => (await servers.record(id, id, id))?.open;
const endOf = async (servers: Deployment, id: string) => {
  const { result } = (await untilOver(servers, id, id, id)) ?? {};
  return result as { status: string; payload: { error?: { kind: string; message: string } } };
};

describe('a `recovery.principal` that has trouble with one user', () => {
  const trouble: Record<string, () => Promise<Principal>> = {
    'never answers': () => new Promise(() => {}),
    throws: () => Promise.reject(new Error('no such row')),
  };

  it.each(Object.keys(trouble))('%s: the others go on at once', async (what) => {
    const servers = deployment();
    await goneRuns(servers, ['ada', 'bob']);
    const principal = (id: string) => (id === 'ada' ? trouble[what]?.() : { id });
    const next = await servers.start([worker()], recovery(principal));
    await untilOver(servers, 'bob', 'bob', 'bob');
    expect(await isOpen(servers, 'ada')).toBe(true);

    // And those that are found later.
    await goneRuns(servers, ['eve']);
    const goneAt = Date.now();
    await waitUntil(async () => expect(await isOpen(servers, 'eve')).toBe(false));
    expect(Date.now() - goneAt).toBeLessThan(33 * SECOND);
    expect(await isOpen(servers, 'ada')).toBe(true);
    expect(next.error.mock.calls).toEqual([
      [
        '[m4trix] could not carry on run ada yet, trying again:',
        new Error(
          what === 'throws' ? 'no such row' : 'recovery.principal did not answer within 10000ms',
        ),
      ],
    ]);
  });

  it.each(Object.keys(trouble))('%s: the run ends after five minutes', async (what) => {
    const servers = deployment();
    await goneRuns(servers, ['ada']);
    const principal = vi.fn(() => trouble[what]?.());
    const next = await servers.start([worker()], recovery(principal));
    await wait(30 * SECOND);
    const begunAt = Date.now();
    // What the user says next waits behind it.
    const run = await next.app.start(Go.make({}), {
      ...{ contextId: 'ada', runId: 'next', principal: { id: 'ada' } },
    });
    const { status, payload } = await endOf(servers, 'ada');
    expect(status).toBe('failed');
    expect(payload.error).toMatchObject({ kind: 'abandoned' });
    expect(payload.error?.message).toContain('could not be carried on for 5 minutes');
    expect(payload.error?.message).toContain(
      what === 'throws' ? 'no such row' : 'did not answer within 10000ms',
    );
    const { meta } = (await servers.events('ada', 'ada'))[1] as StoredEvent;
    const took = (meta.ts as number) - begunAt;
    expect(took).toBeGreaterThan(4 * MINUTE);
    expect(took).toBeLessThan(6 * MINUTE);
    expect(principal.mock.calls.length).toBeGreaterThan(8);
    expect(principal.mock.calls.length).toBeLessThan(20);

    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    const events = await servers.events('ada', 'ada');
    expect(events.map(({ name, meta }) => `${meta.runId} ${name}`)).toEqual([
      ...['ada go', 'ada m4trix:run.failed'],
      ...['next go', 'next done', 'next m4trix:run.completed'],
    ]);
  });

  it('is asked again soon, and later less often', async () => {
    const servers = deployment();
    await goneRuns(servers, ['ada']);
    const asked: number[] = [];
    const principal = () => {
      asked.push(Date.now());
      throw new Error('not now');
    };
    await servers.start([worker()], recovery(principal));
    await vi.advanceTimersByTimeAsync(130 * SECOND);
    const waits = asked.slice(1, 8).map((at, i) => Math.round((at - (asked[i] ?? 0)) / SECOND));
    expect(waits).toEqual([1, 2, 4, 8, 16, 30, 30]);
  });

  it('does not slow down the others, however many there are', async () => {
    const servers = deployment();
    const users = Array.from({ length: 200 }, (_, i) => `user-${i}`);
    await goneRuns(servers, ['ada', ...users]);
    const principal = (id: string) => {
      if (id === 'ada') throw new Error('no such row');
      return { id };
    };
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    const begunAt = Date.now();
    await servers.start([worker()], recovery(principal));
    const last = users.at(-1) as string;
    await waitUntil(async () => expect(await isOpen(servers, last)).toBe(false));
    expect(Date.now() - begunAt).toBeLessThan(2 * SECOND);
    const open = await Promise.all(users.map((id) => isOpen(servers, id)));
    expect(open.filter(Boolean)).toHaveLength(0);
  });

  it('is left to other processes when the app stops', async () => {
    const servers = deployment();
    await goneRuns(servers, ['ada', 'bob']);
    const principal = vi.fn((id: string) => trouble[id === 'ada' ? 'throws' : 'never answers']?.());
    const { app, error } = await servers.start([worker()], recovery(principal));
    await wait(60 * SECOND);
    await soon(app.stop());
    const { length } = principal.mock.calls;
    expect(length).toBeGreaterThan(2);
    await servers.start([worker()]);
    await untilOver(servers, 'ada', 'ada', 'ada');
    await untilOver(servers, 'bob', 'bob', 'bob');
    expect(principal.mock.calls).toHaveLength(length);
    expect(error).toHaveBeenCalledTimes(2);
    expect(await servers.log('ada', 'ada')).toContain('done');
  });
});

describe('a run that the store does not give', () => {
  /** A store in which `isBroken` says which calls fail. */
  const withTrouble = (
    { store }: Deployment,
    isBroken: (call: string, args: readonly unknown[]) => boolean,
  ): AgentNetworkStore =>
    connectionTo(store, async (call, goOn, args) => {
      if (isBroken(call, args)) throw new Error(`no ${call}`);
      return goOn();
    });
  const isReadOf = (id: string) => (call: string, args: readonly unknown[]) =>
    call === 'readRun' && args[1] === id;

  it('is abandoned after five minutes, and the others go on', async () => {
    const servers = deployment();
    await goneRuns(servers, ['ada', 'bob']);
    const { error } = await startWith(withTrouble(servers, isReadOf('ada')), [worker()]);
    await untilOver(servers, 'bob', 'bob', 'bob');
    const { payload } = await endOf(servers, 'ada');
    expect(payload.error).toMatchObject({ kind: 'abandoned' });
    expect(payload.error?.message).toContain('could not be carried on for 5 minutes: no readRun');
    expect(error.mock.calls).toEqual([
      ['[m4trix] could not carry on run ada yet, trying again:', new Error('no readRun')],
    ]);
  });

  it('is tried for as long as the store is away', async () => {
    const servers = deployment();
    await goneRuns(servers, ['ada', 'bob']);
    let isAway = false;
    const store = withTrouble(servers, (call, args) => isAway || isReadOf('ada')(call, args));
    const { error } = await startWith(store, [worker()]);
    await untilOver(servers, 'bob', 'bob', 'bob');
    isAway = true;
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(await isOpen(servers, 'ada')).toBe(true);
    const messages = error.mock.calls.map(([message]) => String(message));
    expect(messages.filter((message) => message.includes('run ada'))).toHaveLength(1);
  });

  it('goes on soon when the store is back', async () => {
    const servers = deployment();
    await goneRuns(servers, ['ada']);
    let isAway = false;
    const store = connectionTo(servers.store, async (call, goOn) => {
      const answer = await goOn();
      // It goes away when the run is claimed.
      if (call === 'runs.claim' && (answer as readonly unknown[]).length > 0) isAway = true;
      else if (isAway) throw new Error('down');
      return answer;
    });
    const { error } = await startWith(store, [worker()]);
    await waitUntil(() => expect(isAway).toBe(true));
    // The lease ends meanwhile, and nobody else is there.
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    isAway = false;
    const backAt = Date.now();
    await waitUntil(async () => expect(await isOpen(servers, 'ada')).toBe(false));
    expect(Date.now() - backAt).toBeLessThan(5 * SECOND);
    expect(await endOf(servers, 'ada')).toMatchObject({ status: 'completed' });
    expect(error.mock.calls.map(([message]) => message).join()).not.toContain('run ada');
  });
});
