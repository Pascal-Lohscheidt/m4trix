import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { untilAborted } from './handover.spec-helper.js';
import { createDoor, MINUTE, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  deployment,
  SECOND,
  storeCall,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * Runs that may be what processes crash of go on one after the other, so most of them wait for a
 * minute or more. They hear what others ask of them all the same, and no agent begins for that.
 */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Sub = AgentNetworkEvent.of('sub', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({ by: S.String }));

/** The trees, each in a conversation of its own, by the id of its first run. */
const TREES = ['a', 'b', 'c'];
type Trouble = Parameters<typeof connectionTo>[1];

/**
 * Three trees of two runs each that got no further in the last two processes, which have crashed, and
 * another process, in which one of them is at work, and the others wait for their turn.
 */
async function suspects({ isApart, trouble }: { isApart?: true; trouble?: Trouble } = {}) {
  const store = createInMemoryNetworkStore({ durable: true });
  let isInTrouble = false;
  /** What the store is asked about each run. */
  const asked: Array<string | undefined> = [];
  const servers = deployment(store);
  const processes = deployment(
    connectionTo(store, (name, goOn, args) => {
      asked.push(storeCall(name, args).runId ?? (args[1] as string | undefined));
      return isInTrouble && trouble ? trouble(name, goOn, args) : goOn();
    }),
  );
  /** Where an agent has begun, and in which run. */
  const begun: string[] = [];
  const agentsOf = (by: string) => [
    Agent.of('lead')
      .listensTo([Go])
      .emits([Sub, Done])
      .logic(async ({ triggerEvent, run, emit }) => {
        const { contextId, runId } = triggerEvent.meta;
        begun.push(`${runId} by ${by}`);
        if (runId === 'next') return emit(Done.make({ by }));
        const elsewhere = isApart && { contextId: `next to ${contextId}` };
        await run(Sub.make({}), { ...elsewhere, until: Done });
      }),
    Agent.of('worker')
      .listensTo([Sub])
      .emits([Done])
      .logic((context) => untilAborted(context)),
  ];
  const start = (by: string, recovery?: false) =>
    processes.start(agentsOf(by), recovery === false ? { start: { recovery } } : {});
  for (let n = 1; n <= 3; n++) {
    const server = await start(`crashed ${n}`);
    if (n === 1) {
      for (const id of TREES) await server.app.start(Go.make({}), { contextId: id, runId: id });
    }
    await waitUntil(() => expect(begun).toHaveLength(n * TREES.length));
    await wait(SECOND);
    server.kill();
    await wait(31 * SECOND);
  }
  begun.length = 0;
  const now = await start('now');
  await waitUntil(() => expect(begun).toHaveLength(1));
  await wait(5 * SECOND);
  const [first] = begun[0]?.split(' ') as [string];
  const [waits, other] = TREES.filter((id) => id !== first) as [string, string];
  const childOf = async (id: string) => {
    const started = (await servers.events(id)).find(({ name }) => name === 'm4trix:child.started');
    return started?.payload as { readonly runId: string; readonly contextId: string };
  };
  return {
    servers,
    start,
    now,
    begun,
    asked,
    first,
    waits,
    other,
    childOf,
    setTrouble: (is: boolean) => {
      isInTrouble = is;
    },
    lastOf: async (id: string) => (await servers.events(id)).at(-1),
  };
}
type Suspects = Awaited<ReturnType<typeof suspects>>;

const untilEnded = ({ record }: Deployment, runId: string): Promise<void> =>
  waitUntil(async () => expect(await record(runId, runId)).toMatchObject({ open: false }));
/** How long until the run is over, in milliseconds. */
async function timeUntilOver({ servers }: Suspects, runId: string): Promise<number> {
  const since = Date.now();
  await untilEnded(servers, runId);
  return Date.now() - since;
}
const cancelledAs = (reason: string) => ({ name: 'm4trix:run.cancelled', payload: { reason } });

describe.each([
  'the process in which it waits',
  'another process',
])('a run that waits for its turn, asked by %s', (whom) => {
  const askIn = async (all: Suspects) =>
    whom === 'another process' ? await all.start('new', false) : all.now;

  it('is over soon after a request to stop', async () => {
    const all = await suspects();
    const { app } = await askIn(all);
    const child = await all.childOf(all.waits);
    const before = await all.servers.log(all.waits);
    const cancelled = app.cancel(all.waits);
    expect(await timeUntilOver(all, all.waits)).toBeLessThan(5 * SECOND);
    expect(await soon(cancelled)).toBe(true);
    expect(await all.lastOf(all.waits)).toMatchObject(cancelledAs('requested'));
    expect(await all.lastOf(child.contextId)).toMatchObject(cancelledAs('parent-ended'));
    expect(all.begun).toEqual([`${all.first} by now`]);
    // The others have their turn as before.
    await wait(3 * MINUTE);
    expect(all.begun).toEqual([`${all.first} by now`, `${all.other} by now`]);
    expect(await all.servers.log(all.waits)).toEqual([...before, 'run.cancelled']);
    expect(all.now.error).not.toHaveBeenCalled();
  });

  it('makes way for a message that interrupts it', async () => {
    const all = await suspects();
    const { app } = await askIn(all);
    const started = Date.now();
    const next = await soon(
      app.start(Go.make({}), { contextId: all.waits, runId: 'next', whenBusy: 'interrupt' }),
    );
    expect(await soon(next.outcome())).toMatchObject({ status: 'completed' });
    expect(Date.now() - started).toBeLessThan(8 * SECOND);
    expect(await all.servers.record(all.waits, all.waits)).toMatchObject({
      open: false,
      result: { status: 'cancelled', payload: { reason: 'interrupted' } },
    });
    const by = whom === 'another process' ? 'new' : 'now';
    expect(all.begun).toEqual([`${all.first} by now`, `next by ${by}`]);
  });

  it('is forgotten with its conversation', async () => {
    const all = await suspects();
    const { app } = await askIn(all);
    const child = await all.childOf(all.waits);
    await soon(app.deleteConversation({ contextId: all.waits }));
    await wait(5 * SECOND);
    all.asked.length = 0;
    await wait(3 * MINUTE);
    expect(all.begun).toEqual([`${all.first} by now`, `${all.other} by now`]);
    expect(all.asked).not.toContain(all.waits);
    expect(all.asked).not.toContain(child.runId);
    expect(await all.servers.events(all.waits)).toEqual([]);
    expect(all.now.error).not.toHaveBeenCalled();
  });
});

describe('a run that waits for its turn', () => {
  it('is over also when the store does not answer for a while', async () => {
    const all = await suspects({ trouble: () => new Promise(() => {}) });
    const { app } = await all.start('new', false);
    void app.cancel(all.waits);
    await wait(100);
    all.setTrouble(true);
    await wait(15 * SECOND);
    all.setTrouble(false);
    expect(await timeUntilOver(all, all.waits)).toBeLessThan(15 * SECOND);
    expect(await all.lastOf(all.waits)).toMatchObject(cancelledAs('requested'));
    expect(all.begun).toEqual([`${all.first} by now`]);
  });

  it('is over once when the store loses its answers', async () => {
    let calls = 0;
    const all = await suspects({
      trouble: async (_, goOn) => {
        const answer = await goOn();
        if (++calls % 2 === 1) throw new Error('connection lost');
        return answer;
      },
    });
    const { app } = await all.start('new', false);
    void app.cancel(all.waits);
    await wait(100);
    all.setTrouble(true);
    await untilEnded(all.servers, all.waits);
    await wait(20 * SECOND);
    const log = await all.servers.log(all.waits);
    expect(log.filter((name) => name === 'run.cancelled')).toHaveLength(1);
    expect(log.at(-1)).toBe('run.cancelled');
    expect(all.begun).toEqual([`${all.first} by now`]);
  });

  it('goes on without a run in it that was cancelled', async () => {
    const all = await suspects();
    const child = await all.childOf(all.waits);
    expect(await soon(all.now.app.cancel(child.runId))).toBe(true);
    expect(await all.lastOf(child.contextId)).toMatchObject(cancelledAs('requested'));
    expect(all.begun).toEqual([`${all.first} by now`]);
    expect(await all.servers.record(all.waits, all.waits)).toMatchObject({ open: true });
    await wait(3 * MINUTE);
    expect(all.begun).toContain(`${all.waits} by now`);
    expect(await all.lastOf(all.waits)).toMatchObject({ name: 'm4trix:run.failed' });
  });

  it('has its runs in other conversations end when its own is deleted', async () => {
    const all = await suspects({ isApart: true });
    const child = await all.childOf(all.waits);
    await soon(all.now.app.deleteConversation({ contextId: all.waits }));
    await wait(8 * SECOND);
    expect(await all.servers.record(child.runId, child.contextId)).toMatchObject({
      open: false,
      result: { status: 'cancelled', payload: { reason: 'parent-ended' } },
    });
  });

  it('is left to the next process when the app stops', async () => {
    const all = await suspects();
    const door = createDoor();
    void all.now.app.stop().then(door.open);
    await soon(door.opened);
    expect(await all.servers.record(all.waits, all.waits)).toMatchObject({
      open: true,
      abandoned: true,
    });
  });
});
