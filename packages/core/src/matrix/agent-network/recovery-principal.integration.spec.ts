import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { Principal } from '../principal.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import type { RecoveryOptions } from './recovery.js';
import { deployment, SECOND, untilOver, wait, waitUntil } from './recovery.spec-helper.js';
import type { RunData } from './run-data.js';
import type { KeptClaims, StoredPrincipal } from './stored-principal.js';

/**
 * Whose run it is, once another process has it: the store has the `id` of the principal, and what
 * `recovery.keep` wants to have of it.
 */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({ text: S.String }));
const Dig = AgentNetworkEvent.of('dig', S.Struct({}));
const Dug = AgentNetworkEvent.of('dug', S.Struct({}));
const go = (text = '1') => Go.make({ text });

/** A team shares a chat: who of them asked is only in the claims. */
const alice: Principal = { id: 'team', userId: 'alice', role: 'viewer' };
const bob: Principal = { id: 'team', userId: 'bob', role: 'admin' };
const roles: Record<string, string> = { alice: 'viewer', bob: 'admin' };

const keep = ({ userId }: Principal) => ({ userId });
const withRole = async (id: string, { kept }: StoredPrincipal) => ({
  ...{ id, userId: kept?.userId },
  role: roles[String(kept?.userId)],
});

/** Says who its events are for, and is done when `isDone` says so. */
function witness(isDone: (attempt: number, text: string) => boolean = () => true) {
  const seen: Array<{ text: string; attempt: number; principal: unknown }> = [];
  const agent = Agent.of('witness')
    .listensTo([Go])
    .logic(async ({ triggerEvent, attempt, principal, signal }) => {
      const { text } = triggerEvent.payload;
      seen.push({ text, attempt, principal });
      if (isDone(attempt, text)) return;
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
  return { seen, agent };
}
const onlyLater = (attempt: number) => attempt > 1;
const dataOf = (record: { readonly data: unknown } | undefined) => record?.data as RunData;

describe('what `recovery.keep` returns', () => {
  it.each(['a crash', 'a stop'])('is there for `recovery.principal` after %s', async (how) => {
    const servers = deployment();
    const { seen, agent } = witness(onlyLater);
    const principal = vi.fn(withRole);
    const start = { recovery: { keep, principal } };
    const first = await servers.start([agent], { start });
    const next = await servers.start([agent], { start });
    await first.app.start(go(), { contextId, runId: 'r', principal: alice });
    await waitUntil(() => expect(seen).toHaveLength(1));
    if (how === 'a crash') first.kill();
    else await soon(first.app.stop({ drain: 0 }));

    expect(await untilOver(servers, 'r', contextId, 'team')).toMatchObject({
      result: { status: 'completed' },
    });
    expect(seen).toEqual([
      { text: '1', attempt: 1, principal: alice },
      { text: '1', attempt: 2, principal: alice },
    ]);
    expect(principal.mock.calls).toEqual([
      ['team', { kept: { userId: 'alice' }, runId: 'r', contextId }],
    ]);
    expect(next.error).not.toHaveBeenCalled();
  });

  it('is that of each run, also when they have one `id` and are taken over together', async () => {
    const servers = deployment();
    const { seen, agent } = witness(onlyLater);
    const start = { recovery: { keep, principal: withRole } };
    const first = await servers.start([agent], { start });
    await first.app.start(go('a'), { contextId: 'a', runId: 'a', principal: alice });
    await first.app.start(go('b'), { contextId: 'b', runId: 'b', principal: bob });
    await waitUntil(() => expect(seen).toHaveLength(2));
    first.kill();
    await servers.start([agent], { start });
    await untilOver(servers, 'a', 'a', 'team');
    await untilOver(servers, 'b', 'b', 'team');
    const again = seen.slice(2).sort((one, other) => one.text.localeCompare(other.text));
    expect(again).toEqual([
      { text: 'a', attempt: 2, principal: alice },
      { text: 'b', attempt: 2, principal: bob },
    ]);
  });

  it('is what agents get with the `id` when there is no `recovery.principal`', async () => {
    const servers = deployment();
    const { seen, agent } = witness(onlyLater);
    const start = { recovery: { keep: (all: Principal) => ({ ...keep(all), id: 'not this' }) } };
    const first = await servers.start([agent], { start });
    await first.app.start(go(), { contextId, runId: 'r', principal: alice });
    await waitUntil(() => expect(seen).toHaveLength(1));
    first.kill();
    await servers.start([agent], { start });
    await untilOver(servers, 'r', contextId, 'team');
    expect(seen[1]?.principal).toEqual({ id: 'team', userId: 'alice' });
  });

  it('is nothing by default: the store has the `id`, and `kept` is `undefined`', async () => {
    const servers = deployment();
    const { seen, agent } = witness(onlyLater);
    const first = await servers.start([agent]);
    await first.app.start(go(), { contextId, runId: 'r', principal: alice });
    await waitUntil(() => expect(seen).toHaveLength(1));
    const data = dataOf(await servers.record('r', contextId, 'team'));
    expect(data).toMatchObject({ principalId: 'team' });
    expect(data).not.toHaveProperty('kept');
    first.kill();
    // As with a record of an older version: this app has a `keep` by now.
    const principal = vi.fn(async (id: string) => ({ id }));
    await servers.start([agent], { start: { recovery: { keep, principal } } });
    await untilOver(servers, 'r', contextId, 'team');
    expect(principal.mock.calls).toEqual([['team', { kept: undefined, runId: 'r', contextId }]]);
    expect(seen[1]?.principal).toEqual({ id: 'team' });
  });

  it('is not asked for when a run has no principal', async () => {
    const servers = deployment();
    const { seen, agent } = witness();
    const asked = vi.fn(keep);
    const { app } = await servers.start([agent], { start: { recovery: { keep: asked } } });
    await soon((await app.start(go(), { contextId })).outcome());
    expect(seen).toEqual([{ text: '1', attempt: 1, principal: undefined }]);
    expect(asked).not.toHaveBeenCalled();
  });

  it.each([
    ['a Date', () => ({ since: new Date(0) }), 'a Date at since'],
    ['a Map', () => ({ of: { roles: new Map() } }), 'a Map at of.roles'],
    ['a promise', async () => ({ userId: 'alice' }), 'a Promise'],
    ['a text', () => 'alice', 'must return an object, such as { userId }, got "alice"'],
    ['a list', () => ['alice'], 'must return an object, such as { userId }, got ["alice"]'],
  ])('refuses the start when it is %s', async (_, wrong, message) => {
    const servers = deployment();
    const { seen, agent } = witness();
    const recovery = { keep: wrong as unknown as RecoveryOptions['keep'] };
    const { app } = await servers.start([agent], { start: { recovery } });
    const starting = app.start(go(), { contextId, runId: 'r', principal: alice });
    await expect(starting).rejects.toThrow(message);
    expect(seen).toEqual([]);
    expect(await servers.record('r', contextId, 'team')).toBeUndefined();
  });

  it('has to come from a function', async () => {
    const recovery = { keep: 'userId' as never };
    await expect(deployment().start([], { start: { recovery } })).rejects.toThrow(
      'recovery.keep must be a function',
    );
  });

  it('is an object of claims, for which `principal` need not declare a parameter', () => {
    type Find = NonNullable<RecoveryOptions['principal']>;
    expectTypeOf<Parameters<Find>>().toEqualTypeOf<[id: string, stored: StoredPrincipal]>();
    expectTypeOf<StoredPrincipal['kept']>().toEqualTypeOf<KeptClaims | undefined>();
    expectTypeOf<(id: string) => Principal>().toExtend<Find>();
    const options: RecoveryOptions = {
      keep: (principal) => {
        expectTypeOf(principal).toEqualTypeOf<Principal>();
        return { userId: principal.userId };
      },
      principal: (id, { kept, runId, contextId }) => {
        expectTypeOf(kept).toEqualTypeOf<KeptClaims | undefined>();
        expectTypeOf([runId, contextId]).toEqualTypeOf<string[]>();
        return { id, userId: kept?.userId };
      },
    };
    expect(options.keep?.(alice)).toEqual({ userId: 'alice' });
  });
});

describe('runs that agents have begun', () => {
  it('have what was kept for the run they were begun in, with their tools', async () => {
    const servers = deployment();
    const seen: unknown[] = [];
    let isBroken = true;
    const spade = Tool.of({ name: 'spade', description: 'Digs' })
      .input(S.Struct({}))
      .define(({ principal }) => void seen.push(['tool', principal]));
    const digger = Agent.of('digger')
      .listensTo([Dig])
      .emits([Dug])
      .tools([spade])
      .logic(async ({ principal, tools, emit }) => {
        seen.push(['child', principal]);
        if (isBroken) await new Promise(() => {});
        await tools.get(spade).execute({});
        emit(Dug.make({}));
      });
    const boss = Agent.of('boss')
      .listensTo([Go])
      .emits([Dig])
      .logic(async ({ run }) => void (await run(Dig.make({}), { until: Dug })));
    const principal = vi.fn(withRole);
    const keeping = vi.fn(keep);
    const start = { recovery: { keep: keeping, principal } };
    const first = await servers.start([boss, digger], { start });
    await first.app.start(go(), { contextId, runId: 'r', principal: alice });
    await waitUntil(() => expect(seen).toHaveLength(1));
    first.kill();
    isBroken = false;
    await servers.start([boss, digger], { start });
    await untilOver(servers, 'r', contextId, 'team');
    expect(seen).toEqual([
      ['child', alice],
      ['child', alice],
      ['tool', alice],
    ]);
    // Once for both, as the outermost, and what to keep was asked once as well.
    expect(principal.mock.calls).toEqual([
      ['team', { kept: { userId: 'alice' }, runId: 'r', contextId }],
    ]);
    expect(keeping).toHaveBeenCalledTimes(1);
  });

  it('have it when they are detached, and so has the run that hears of their end', async () => {
    const servers = deployment();
    const seen: unknown[] = [];
    let isBroken = true;
    const digger = Agent.of('digger')
      .listensTo([Dig])
      .logic(async ({ principal }) => {
        seen.push(['detached', principal]);
        if (isBroken) await new Promise(() => {});
      });
    const boss = Agent.of('boss')
      .listensTo([Go])
      .emits([Dig])
      .logic(async ({ start }) => void (await start(Dig.make({}), { detached: true })));
    const bell = Agent.of('bell')
      .listensTo([ChildRunEnded])
      .logic(async ({ principal }) => void seen.push(['bell', principal]));
    const agents = [boss, digger, bell];
    const start = { recovery: { keep, principal: withRole } };
    const first = await servers.start(agents, { start });
    const run = await first.app.start(go(), { contextId, principal: alice });
    await soon(run.outcome());
    await waitUntil(() => expect(seen).toHaveLength(1));
    first.kill();
    isBroken = false;
    await servers.start(agents, { start });
    await waitUntil(() => expect(seen).toHaveLength(3));
    expect(seen.slice(1)).toEqual([
      ['detached', alice],
      ['bell', alice],
    ]);
  });
});

describe('an event that steers, sent to the process of the run, when its own is gone', () => {
  /** `bob` writes while the run of `alice` goes on in another process, and then his process dies. */
  async function begunElsewhere(recovery: RecoveryOptions | false) {
    const servers = deployment();
    const door = createDoor();
    const seen: unknown[] = [];
    const agent = Agent.of('witness')
      .listensTo([Go])
      .logic(async ({ triggerEvent, principal }) => {
        const { text } = triggerEvent.payload;
        seen.push([text, principal]);
        if (text === '1') await door.opened;
      });
    const one = await servers.start([agent], { start: { recovery } });
    const other = await servers.start([agent], { start: { recovery } });
    const run = await one.app.start(go('1'), { contextId, principal: alice });
    other.app
      .start(go('2'), { contextId, runId: 'two', principal: bob, whenBusy: 'steer' })
      .catch(() => {});
    await wait(6 * SECOND);
    other.kill();
    // The agent never has time for it.
    await soon(run.cancel());
    door.open();
    return { servers, one, seen, endOfTwo: () => untilOver(servers, 'two', contextId, 'team') };
  }

  it('begins a run with the claims that `recovery.principal` makes of what was kept', async () => {
    const principal = vi.fn(withRole);
    const { seen, endOfTwo, one } = await begunElsewhere({ keep, principal });
    expect(await endOfTwo()).toMatchObject({ result: { status: 'completed' } });
    expect(seen).toEqual([
      ['1', alice],
      ['2', bob],
    ]);
    expect(principal.mock.calls).toEqual([
      ['team', { kept: { userId: 'bob' }, runId: 'two', contextId }],
    ]);
    expect(one.error).not.toHaveBeenCalled();
  });

  it('begins it as before when the app has no `recovery.principal`', async () => {
    const { seen, endOfTwo } = await begunElsewhere({});
    await endOfTwo();
    expect(seen[1]).toEqual(['2', { id: 'team' }]);
  });

  it('fails when there is no such principal any more, and no agent gets it', async () => {
    const { seen, endOfTwo } = await begunElsewhere({ principal: () => undefined });
    const end = await endOfTwo();
    expect(end).toMatchObject({
      result: { status: 'failed', payload: { error: { kind: 'abandoned' } } },
    });
    expect(JSON.stringify(end)).toContain('its principal is not known any more');
    expect(seen).toEqual([['1', alice]]);
  });

  it('waits for `recovery.principal` when that fails, which is said once', async () => {
    let isDown = true;
    const { seen, endOfTwo, one } = await begunElsewhere({
      keep,
      principal: async (...args) => {
        if (isDown) throw new Error('no database');
        return withRole(...args);
      },
    });
    await wait(10 * SECOND);
    expect(seen).toHaveLength(1);
    expect(one.error.mock.calls).toEqual([
      [expect.stringContaining('recovery.principal has failed'), new Error('no database')],
    ]);
    isDown = false;
    await endOfTwo();
    expect(seen[1]).toEqual(['2', bob]);
  });

  it('fails when that goes on for 5 minutes', async () => {
    const principal = vi.fn(() => Promise.reject(new Error('no database')));
    const { seen, endOfTwo } = await begunElsewhere({ principal });
    const begunAt = Date.now();
    const end = await endOfTwo();
    expect(JSON.stringify(end)).toContain('could not be found for 5 minutes: no database');
    expect(Date.now() - begunAt).toBeGreaterThan(4 * 60 * SECOND);
    expect(principal.mock.calls.length).toBeLessThan(20);
    expect(seen).toHaveLength(1);
  });

  it('is not asked for any more when its run is cancelled meanwhile', async () => {
    const principal = vi.fn(() => Promise.reject(new Error('no database')));
    const { one, seen, endOfTwo } = await begunElsewhere({ principal });
    await waitUntil(() => expect(principal).toHaveBeenCalled());
    await soon(one.app.cancel('two', { principal: bob }));
    await endOfTwo();
    const calls = principal.mock.calls.length;
    await wait(60 * SECOND);
    expect(principal).toHaveBeenCalledTimes(calls);
    expect(seen).toHaveLength(1);
  });

  it('is not asked for when the message goes into the run after all', async () => {
    const servers = deployment();
    const door = createDoor();
    const seen: unknown[] = [];
    const agent = Agent.of('witness')
      .listensTo([Go])
      .logic(async ({ triggerEvent, principal }) => {
        seen.push([triggerEvent.payload.text, principal]);
        if (triggerEvent.payload.text === '1') await door.opened;
      });
    const principal = vi.fn(withRole);
    const start = { recovery: { keep, principal } };
    const one = await servers.start([agent], { start });
    const other = await servers.start([agent], { start });
    await one.app.start(go('1'), { contextId, principal: alice });
    const sent = other.app.start(go('2'), { contextId, principal: bob, whenBusy: 'steer' });
    await wait(6 * SECOND);
    door.open();
    await soon(sent);
    await waitUntil(() => expect(seen).toHaveLength(2));
    // It is a part of the run of `alice`, and an agent has one principal for all of a run.
    expect(seen[1]).toEqual(['2', alice]);
    expect(principal).not.toHaveBeenCalled();
  });
});
