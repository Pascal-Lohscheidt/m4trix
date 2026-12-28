// @vitest-environment node
import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent, type EventMeta } from './agent-network-event.js';
import { build, createWorkshop, order } from './detached-runs.spec-helper.js';
import { isRunEndEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import { breakableConnection } from './stores/connection.spec-helper.js';
import { unique } from './stores/contract-fixtures.js';
import { sharedStores } from './stores/shared-stores.spec-helper.js';
import { say } from './when-busy.spec-helper.js';

/**
 * That processes with one store behave like one, in short, for each store that several can have. All
 * that may go wrong between them is tested with the one in memory.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const MayI = AgentNetworkEvent.of('may-i', S.Struct({}));
const YouMay = AgentNetworkEvent.of('you-may', S.Struct({ text: S.String }));
/** Asks once, and is at work until its run is cancelled. */
const asker = Agent.of('asker')
  .listensTo([Go])
  .emits([MayI])
  .logic(async ({ ask, signal }) => {
    await ask(MayI.make({}), YouMay);
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
  });

describe.each(sharedStores)('processes that have one store, %s', (_, create) => {
  let shared: ReturnType<typeof create>;
  beforeAll(async () => {
    shared = create();
    await shared.setUp?.();
  }, 60_000);
  afterAll(async () => shared.close?.());

  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  });

  /** Two processes; `cut` ends the first one, as far as the store can say. */
  async function open(how = {}) {
    const name = unique('network');
    const contextId = unique('chat');
    const { store, cut, mend } = breakableConnection(shared.store);
    const [one, other] = await Promise.all(
      [store, shared.store].map((own) =>
        createWorkshop({
          how,
          agents: [asker],
          setup: { store: own, name, lease: '1 second' },
          start: { recovery: false },
        }),
      ),
    );
    if (!one || !other) throw new Error('there are two');
    stops.push(async () => {
      mend();
      await Promise.all([one, other].map(({ app }) => app.stop()));
    });
    const log = async (of = contextId): Promise<string[]> => {
      const key = { namespace: 'anonymous', contextId: of };
      const { events } = await shared.store.readContext(key);
      return events.map(({ name, payload }) => {
        const { text, job } = payload as { text?: string; job?: string };
        return [name.replace('m4trix:', ''), text ?? job].filter(Boolean).join(' ');
      });
    };
    return { one, other, contextId, log, cut, mend };
  }

  it('take turns in a conversation', async () => {
    const { one, other, contextId, log } = await open();
    const first = await one.app.start(say('1'), { contextId });
    const second = await other.app.start(say('2'), { contextId });
    other.release('2');
    await vi.waitFor(() => expect(one.heard).toEqual(['1']));
    one.release('1');
    expect([await first.outcome(), await second.outcome()]).toMatchObject([
      { status: 'completed' },
      { status: 'completed' },
    ]);
    expect(await log()).toEqual([
      ...['say 1', 'said 1', 'run.completed', 'say 2', 'said 2', 'run.completed'],
    ]);
  });

  it('begin one run for one idempotencyKey, at once and later', async () => {
    const { one, other, contextId, log } = await open();
    for (const { release } of [one, other]) release('1');
    const start = ({ app }: typeof one) => app.start(say('1'), { contextId, idempotencyKey: 'k' });
    const runs = await Promise.all(
      Array.from({ length: 10 }, (_, i) => start(i % 2 ? one : other)),
    );
    for (const run of runs) expect(await run.outcome()).toMatchObject({ status: 'completed' });
    const later = await start(one);
    expect(await later.outcome()).toMatchObject({ status: 'completed' });
    expect(new Set([...runs, later].map(({ runId }) => runId)).size).toBe(1);
    expect(runs.filter(({ duplicate }) => !duplicate)).toHaveLength(1);
    expect(later.duplicate).toBe(true);
    expect(await log()).toEqual(['say 1', 'said 1', 'run.completed']);
  });

  it('give a message that has steered to one run, however often it is sent', async () => {
    const { one, other, contextId, log } = await open();
    const run = await one.app.start(say('1'), { contextId });
    const steer = { contextId, whenBusy: 'steer', idempotencyKey: 'k' } as const;
    const sent = one.app.start(say('2'), steer);
    for (const text of ['2', '1']) one.release(text);
    expect((await sent).runId).toBe(run.runId);
    await run.outcome();
    const again = await other.app.start(say('2'), steer);
    expect(again).toMatchObject({ runId: run.runId, duplicate: true });
    expect(await again.outcome()).toMatchObject({ status: 'completed' });
    expect(await log()).toEqual(['say 1', 'said 1', 'say 2', 'said 2', 'run.completed']);
    expect(other.heard).toEqual([]);
  });

  it('write to, answer, follow and cancel the runs of each other', async () => {
    const { one, other, contextId, log } = await open();
    const seen: string[] = [];
    const requests: EventMeta[] = [];
    const following = (async () => {
      for await (const { name, meta } of other.app.events({ contextId })) {
        // Told at once, and only where the message waits.
        if (name !== RunLifecycleEvent.queued) seen.push(name.replace('m4trix:', ''));
        if (name === MayI.name) requests.push(meta);
        if (name === RunLifecycleEvent.cancelled) break;
      }
    })();
    const run = await one.app.start(Go.make({}), { contextId });
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5_000 });
    const answer = YouMay.make({ text: 'yes' });
    expect(await other.app.reply(requests[0] as EventMeta, answer)).toBe(true);
    expect(await other.app.reply(requests[0] as EventMeta, answer)).toBe(false);

    one.release('hi');
    const hi = await other.app.start(say('hi'), { contextId, whenBusy: 'steer' });
    await vi.waitFor(async () => expect(await log()).toContain('said hi'), { timeout: 5_000 });
    // The agent that has asked is still at work.
    expect(await other.app.cancel(run.runId)).toBe(true);
    for (const { outcome } of [run, hi]) {
      expect(await outcome()).toEqual({ status: 'cancelled', payload: { reason: 'requested' } });
    }

    const all = ['go', 'may-i', 'you-may yes', 'say hi', 'said hi', 'run.cancelled'];
    expect(await log()).toEqual(all);
    await following;
    expect(seen).toEqual(all.map((event) => event.split(' ')[0]));
    expect(other.heard).toEqual([]);
  });

  it('end what goes on in a conversation when it is deleted', async () => {
    const { one, other, contextId, log } = await open();
    const run = await one.app.start(say('1'), { contextId });
    await vi.waitFor(() => expect(one.heard).toEqual(['1']));
    const next = await other.app.start(say('2'), { contextId });
    await other.app.deleteConversation({ contextId });
    one.release('1');
    for (const { outcome } of [run, next]) {
      expect(await outcome()).toMatchObject({
        ...{ status: 'cancelled', payload: { reason: 'deleted' } },
      });
    }
    expect(await log()).toEqual([]);
  });

  it('go on when one of them is gone, and tell where its detached run was begun', async () => {
    const yard = unique('yard');
    const { one, other, contextId, log, cut, mend } = await open({ contextId: yard });
    await (await one.app.start(order('a'), { contextId })).outcome();
    const lost = await one.buildOf('a');
    cut();
    other.doors.open('b');
    const next = await other.app.start(build('b'), { contextId: yard });
    expect(await next.outcome()).toMatchObject({ status: 'completed' });
    const inYard = ['build a', 'run.failed', 'build b', 'built b', 'run.completed'];
    expect(await log(yard)).toEqual(inYard);
    const told = ['child.ended', 'rang failed build', 'run.completed'];
    await vi.waitFor(async () => expect((await log()).slice(-3)).toEqual(told));

    mend();
    one.doors.open('a');
    expect(await lost.outcome()).toMatchObject({ payload: { error: { kind: 'abandoned' } } });
    // It has its turn as before.
    const last = await one.app.start(build('c'), { contextId: yard });
    one.doors.open('c');
    expect(await last.outcome()).toMatchObject({ status: 'completed' });
    expect(await log(yard)).toEqual([...inYard, 'build c', 'built c', 'run.completed']);
    expect((await log()).filter((event) => event === 'child.ended')).toHaveLength(1);
    const runs = (await shared.store.readContext({ namespace: 'anonymous', contextId })).events;
    expect(runs.filter(isRunEndEnvelope)).toHaveLength(2);
  });
});
