import { describe, expect, it } from 'vitest';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import {
  atWork,
  Go,
  staff,
  timeOf,
  untilAborted,
  untilLogged,
  untilRunEnds,
  wholeLog,
} from './handover.spec-helper.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import { deployment, SECOND, wait } from './recovery.spec-helper.js';

/** `app.stop()` comes back, and soon, whatever does not. */

useFakeProcesses();

const never = new Promise<never>(() => {});

describe('app.stop', () => {
  it('waits five seconds at most for an agent that never returns', async () => {
    const { servers, old } = await atWork(() => never);
    const took = await timeOf(() => old.app.stop());
    expect(took).toBeGreaterThanOrEqual(5 * SECOND);
    expect(took).toBeLessThan(6 * SECOND);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
    expect(await servers.record('r')).toMatchObject({ epoch: 2, crashes: 0 });
  });

  it('is over within ten seconds when the store does not answer', async () => {
    const { servers, old } = await atWork(untilAborted, { lease: '30 seconds' });
    old.kill();
    expect(await timeOf(() => old.app.stop())).toBeLessThanOrEqual(10 * SECOND);
    // Nobody was told that it is free: so the next process waits until the lease is over.
    expect(await servers.record('r')).toMatchObject({ epoch: 1 });
    await untilRunEnds(servers);
    expect(await servers.record('r')).toMatchObject({ epoch: 2, crashes: 1 });
  });

  it('is over within ten seconds when nothing comes back at all', async () => {
    const { old } = await atWork(() => never, {
      networkTracer: {
        ...noopNetworkTracer,
        onAgentInvokeEnd: () => never,
        onRunEnd: () => never,
        flush: () => never,
      },
    });
    old.kill();
    expect(await timeOf(() => old.app.stop())).toBeLessThanOrEqual(10 * SECOND);
  });

  it('does not wait for a tracer that never answers for longer than that', async () => {
    const { servers, old } = await atWork(untilAborted, {
      networkTracer: { ...noopNetworkTracer, onRunEnd: () => never, flush: () => never },
    });
    expect(await timeOf(() => old.app.stop())).toBeLessThan(8 * SECOND);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
  });

  it('can be called again while it works, which cuts the time to drain short', async () => {
    const { servers, old } = await atWork(untilAborted);
    const first = old.app.stop({ drain: '10 minutes' });
    await wait(SECOND);
    expect(await servers.log()).toEqual(['go', 'draft']);
    const took = await timeOf(() => Promise.all([first, old.app.stop(), old.app.stop()]));
    expect(took).toBeLessThan(SECOND);
    await soon(old.app.stop({ drain: '10 minutes' }));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
    expect(await servers.record('r')).toMatchObject({ epoch: 2 });
  });

  it('is at once over when nothing goes on, also with a time to drain', async () => {
    const servers = deployment();
    const { app } = await servers.start(staff('old'));
    expect(await timeOf(() => app.stop({ drain: '10 minutes' }))).toBeLessThan(SECOND);
  });
});

describe('what an app that hands over does with others', () => {
  it('refuses what waits for its turn, and nothing is stored of it', async () => {
    const { servers, old } = await atWork(untilAborted);
    const waiting = await old.app.start(Go.make({}), { contextId, runId: 'w', whenBusy: 'queue' });
    await soon(old.app.stop());
    expect(await waiting.outcome()).toEqual({
      status: 'cancelled',
      payload: { reason: 'shutdown' },
    });
    expect(await servers.record('w')).toBeUndefined();
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
  });

  it('refuses it at once, also when the others have time to drain', async () => {
    const door = createDoor();
    const { servers, old, run } = await atWork(() => door.opened);
    const waiting = await old.app.start(Go.make({}), { contextId, runId: 'w', whenBusy: 'queue' });
    const stopped = old.app.stop({ drain: '1 minute' });
    expect(await timeOf(() => waiting.outcome())).toBeLessThan(SECOND);
    door.open();
    await soon(stopped);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect(await servers.log()).toEqual(['go', 'draft', 'done', 'run.completed']);
  });

  it('cancels its runs when it takes no part in recovery', async () => {
    const { servers, old, run } = await atWork(untilAborted, { start: { recovery: false } });
    await soon(old.app.stop());
    expect(await run.outcome()).toEqual({ status: 'cancelled', payload: { reason: 'shutdown' } });
    expect(await servers.log()).toEqual(['go', 'draft', 'run.cancelled']);
  });

  it('has them carried on soon where somebody waits for them', async () => {
    const servers = deployment();
    // It would find them by itself only much later.
    const rarely = { start: { recovery: { poll: '1 hour' } } } as const;
    const first = await servers.start(staff('first', untilAborted), rarely);
    const second = await servers.start(staff('second'), rarely);
    const start = { contextId, runId: 'r', idempotencyKey: 'once' };
    await first.app.start(Go.make({}), start);
    await untilLogged(servers, ['go', 'draft']);
    const same = await second.app.start(Go.make({}), start);
    const outcome = same.outcome();
    await soon(first.app.stop());
    // After some signs of life that say nothing new, whoever waits looks whether anybody has it.
    expect(await timeOf(() => outcome)).toBeLessThan(15 * SECOND);
    expect(await outcome).toMatchObject({ status: 'completed' });
    expect(await servers.log()).toEqual(wholeLog);
  });

  it('leaves the runs that other apps give up meanwhile to the next one', async () => {
    const door = createDoor();
    const servers = deployment();
    const [first, second] = [
      await servers.start(staff('first', untilAborted)),
      await servers.start(staff('second', () => door.opened)),
    ];
    const start = { contextId, runId: 'r', idempotencyKey: 'once' };
    await first.app.start(Go.make({}), start);
    await second.app.start(Go.make({}), { contextId: 'other', runId: 's' });
    await wait(SECOND);
    // Somebody asks there how it ends.
    const same = await second.app.start(Go.make({}), start);
    expect(same.duplicate).toBe(true);
    void same.outcome();
    const stopped = second.app.stop({ drain: '1 minute' });
    await soon(first.app.stop());
    await wait(10 * SECOND);
    expect(await servers.record('r')).toMatchObject({ epoch: 1, open: true, abandoned: true });
    door.open();
    await soon(stopped);
    const next = await servers.start(staff('new'));
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
    expect(next.error).not.toHaveBeenCalled();
  });
});
