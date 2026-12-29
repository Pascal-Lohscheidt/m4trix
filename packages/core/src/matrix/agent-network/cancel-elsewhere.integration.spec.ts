import { describe, expect, it, vi } from 'vitest';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { eventually } from './fake-clock.spec-helper.js';
import { sharedStore } from './processes.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import {
  BEAT,
  changeRuns,
  contextId,
  key,
  SECOND,
  shareStore,
  soon,
  startTalk,
  timeOf,
  useTalks,
} from './talks.spec-helper.js';
import { collect, names, say } from './when-busy.spec-helper.js';

useTalks();

/** Two processes. In the first one the run of `a` goes on. */
async function twoProcesses(options: Parameters<typeof shareStore>[0] = undefined) {
  const shared = shareStore(options);
  const one = await startTalk(shared);
  const other = await startTalk(shared);
  const run = await one.app.start(say('a'), { contextId, idempotencyKey: 'first' });
  return { shared, one, other, run };
}

describe('a run that goes on in another process', () => {
  it('is cancelled there within two or three of its signs of life', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const cancelled = other.app.cancel(run.runId);
    expect(await timeOf(cancelled)).toBeLessThanOrEqual(2 * BEAT);
    expect(await cancelled).toBe(true);

    expect(await run.outcome()).toEqual({ status: 'cancelled', payload: { reason: 'requested' } });
    expect(one.atWork.size).toBe(0);
    expect(await shared.stored()).toEqual(['say', 'm4trix:run.cancelled']);
    expect(await soon(other.app.cancel(run.runId))).toBe(false);
    expect(await one.app.cancel(run.runId)).toBe(false);
  });

  it('is cancelled once, however often and from wherever that is asked for', async () => {
    const { other, one, run } = await twoProcesses();
    const answers = await soon(
      Promise.all([
        other.app.cancel(run.runId),
        other.app.cancel(run.runId),
        one.app.cancel(run.runId),
      ]),
    );
    expect(answers.filter((isDone) => isDone)).toHaveLength(1);
  });

  it('says so when it has ended by itself before that was read', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const cancelled = other.app.cancel(run.runId);
    one.release('a');
    expect((await run.outcome()).status).toBe('completed');
    expect(await soon(cancelled)).toBe(false);
    expect(await shared.stored()).toEqual(['say', 'said', 'm4trix:run.completed']);
  });

  it('is only cancelled for whom it belongs to, and in its own network', async () => {
    const { shared, one, other } = await twoProcesses();
    const run = await one.app.start(say('b'), { contextId: 'hers', principal: { id: 'ada' } });
    expect(await soon(other.app.cancel(run.runId))).toBe(false);
    expect(await soon(other.app.cancel(run.runId, { principal: { id: 'bob' } }))).toBe(false);
    const stranger = await startTalk(shared, { setup: { name: 'sales' } });
    expect(await soon(stranger.app.cancel(run.runId, { principal: { id: 'ada' } }))).toBe(false);
    expect(await soon(other.app.cancel('nobody'))).toBe(false);
    expect(await soon(other.app.cancel(run.runId, { principal: { id: 'ada' } }))).toBe(true);
  });

  it('is cancelled by the handler of an endpoint', async () => {
    const { other, run } = await twoProcesses();
    const api = other.app.expose(registerSSEStream({ triggerEvents: [] }));
    const cancel = FetchEndpoint.from(api).cancelHandler();
    const ask = () =>
      cancel(
        new Request('http://test/', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId: run.runId }),
        }),
      );
    expect((await soon(ask())).status).toBeLessThan(300);
    expect((await run.outcome()).status).toBe('cancelled');
    expect((await soon(ask())).status).toBe(404);
  });

  it('is cancelled without an app, too', async () => {
    const { shared, run } = await twoProcesses();
    const { network } = await startTalk(shared);
    const api = network.expose(registerSSEStream({ triggerEvents: [] }));
    expect(await soon(api.cancel(run.runId))).toBe(true);
  });

  it('is cancelled by the handle and the signal of a start with the same key', async () => {
    const { other, one, run } = await twoProcesses();
    const again = await other.app.start(say('a'), { contextId, idempotencyKey: 'first' });
    expect(again.duplicate).toBe(true);
    expect(await soon(again.cancel())).toBe(true);
    expect((await run.outcome()).status).toBe('cancelled');

    const next = await one.app.start(say('b'), { contextId, idempotencyKey: 'second' });
    const controller = new AbortController();
    const same = await other.app.start(say('b'), {
      contextId,
      idempotencyKey: 'second',
      signal: controller.signal,
    });
    controller.abort();
    expect(await soon(same.outcome())).toMatchObject({ payload: { reason: 'client-abort' } });
    expect(await next.outcome()).toMatchObject({ payload: { reason: 'client-abort' } });
  });

  it('is cancelled by a signal that aborts while it is looked for', async () => {
    const shared = sharedStore();
    const one = await startTalk(shared);
    const same = { contextId, runId: 'mine', idempotencyKey: 'key' };
    await one.app.start(say('a'), same);
    const [theirs] = await shared.takeOver();
    one.release('a');
    await eventually(() => expect(one.network.getRunRegistry().has('mine')).toBe(false));
    // This process has had the run, so it knows that its id is taken.
    const controller = new AbortController();
    const sent = vi.spyOn(shared.runs, 'send');
    const finding = one.app.start(say('a'), { ...same, signal: controller.signal });
    controller.abort();
    expect((await soon(finding)).duplicate).toBe(true);
    await eventually(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(sent.mock.calls[0]?.[2].body).toMatchObject({ kind: 'cancel', reason: 'client-abort' });
    await shared.end(theirs as RunRecord, 'completed', { reason: 'settled' });
  });

  it('is asked for nothing any more by a signal once it is known to be over', async () => {
    const { shared, other, one } = await twoProcesses();
    await one.app.start(say('b'), { contextId: 'long', idempotencyKey: 'key' });
    const controller = new AbortController();
    const { signal } = controller;
    const removed = vi.spyOn(signal, 'removeEventListener');
    const again = { contextId: 'long', idempotencyKey: 'key', signal };
    const same = await other.app.start(say('b'), again);
    one.release('b');
    expect((await soon(same.outcome())).status).toBe('completed');
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
    const sent = vi.spyOn(shared.runs, 'send');
    controller.abort();
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('a run whose process says nothing', () => {
  it('ends when its process is found to be gone, and who asked is told soon that it will', async () => {
    const shared = shareStore();
    const other = await startTalk(shared);
    // A process that was killed a moment ago.
    await shared.runs.open({
      key,
      runId: 'gone',
      start: {
        name: 'say',
        meta: { runId: 'gone', contextId, eventId: 'e1' },
        payload: { text: 'a' },
      },
      owner: 'killed',
      leaseMs: 30 * SECOND,
      network: 'support',
      slot: 'exclusive',
      data: { version: 1, start: { eventId: 'e1', name: 'say' } },
    });
    const cancelled = Promise.all([other.app.cancel('gone'), other.app.cancel('gone')]);
    expect(await timeOf(cancelled)).toBeLessThanOrEqual(3 * BEAT + 100);
    expect(await cancelled).toEqual([true, true]);
    expect(await shared.stored()).toEqual(['say']);

    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await shared.stored()).toEqual(['say', 'm4trix:run.cancelled']);
    expect(await shared.runs.get(key, 'gone')).toMatchObject({
      result: { status: 'cancelled', payload: { reason: 'requested' } },
    });
    expect(other.warn).not.toHaveBeenCalled();
  });

  it('ends at once when that is known already', async () => {
    const { shared, one, other, run } = await twoProcesses();
    shared.letLeasesEnd();
    const cancelled = other.app.cancel(run.runId);
    expect(await timeOf(cancelled)).toBeLessThanOrEqual(200);
    expect(await cancelled).toBe(true);
    expect(await shared.stored()).toEqual(['say', 'm4trix:run.cancelled']);
    // The process was only asleep.
    one.release('a');
    expect(await soon(run.outcome())).toMatchObject({ payload: { reason: 'requested' } });
  });

  it('is not waited for longer when the store says nothing either', async () => {
    let isDown = false;
    const { other, one, run } = await twoProcesses(
      changeRuns((runs) => ({
        get: async (...args) => {
          if (isDown) throw new Error('down');
          return runs.get(...args);
        },
        send: async (...args) => {
          const isSent = await runs.send(...args);
          isDown = true;
          return isSent;
        },
      })),
    );
    const cancelled = other.app.cancel(run.runId);
    expect(await timeOf(cancelled)).toBeLessThanOrEqual(3 * BEAT + 100);
    expect(await cancelled).toBe(true);
    expect((await run.outcome()).status).toBe('cancelled');
    isDown = false;
    expect(one.atWork.size).toBe(0);
  });

  it('is not said to be cancelled when the store does not take that', async () => {
    const { other, run, one } = await twoProcesses(
      changeRuns(() => ({
        send: async () => {
          throw new Error('down');
        },
      })),
    );
    await expect(soon(other.app.cancel(run.runId))).rejects.toThrow('down');
    // A signal has nobody to tell.
    const controller = new AbortController();
    const same = { contextId, idempotencyKey: 'first', signal: controller.signal };
    await other.app.start(say('a'), same);
    controller.abort();
    await eventually(() => expect(other.error).toHaveBeenCalledTimes(1));
    expect(other.error.mock.calls[0]?.[0]).toBe(`[m4trix] could not cancel run ${run.runId}:`);
    one.release('a');
    expect((await run.outcome()).status).toBe('completed');
  });

  it('was deleted with its conversation meanwhile: then nobody has cancelled it', async () => {
    const { shared, other, one, run } = await twoProcesses();
    const cancelled = other.app.cancel(run.runId);
    await shared.inner.deleteContext?.(key);
    expect(await soon(cancelled)).toBe(false);
    one.release('a');
    await soon(run.outcome());
  });
});

describe('a run that interrupts those of another process', () => {
  it('has them end, those that wait there too, and begins', async () => {
    const { shared, one, other, run } = await twoProcesses();
    const waiting = await one.app.start(say('b'), { contextId });
    const events = collect(waiting.events());
    const last = await other.app.start(say('c'), { contextId, whenBusy: 'interrupt' });
    other.release('c');
    expect(await timeOf(last.outcome())).toBeLessThanOrEqual(3 * BEAT);

    expect((await last.outcome()).status).toBe('completed');
    expect(await run.outcome()).toMatchObject({ payload: { reason: 'interrupted' } });
    expect(await waiting.outcome()).toMatchObject({ payload: { reason: 'interrupted' } });
    expect(names(await events).at(-1)).toBe('m4trix:run.cancelled');
    expect(one.heard).toEqual(['a']);
    expect((await shared.stored()).slice(-3)).toEqual(['say', 'said', 'm4trix:run.completed']);
  });

  it('does that once: one that began after that goes on', async () => {
    const { one, other, run } = await twoProcesses();
    const next = await other.app.start(say('b'), { contextId, whenBusy: 'interrupt' });
    await soon(run.outcome());
    const later = await one.app.start(say('c'), { contextId });
    await vi.advanceTimersByTimeAsync(10 * BEAT);
    expect([...one.heard, ...other.heard].sort()).toHaveLength(2);
    one.releaseAll();
    other.releaseAll();
    expect((await soon(next.outcome())).status).toBe('completed');
    expect((await soon(later.outcome())).status).toBe('completed');
  });

  it('asks again when the store has not taken that', async () => {
    let failures = 2;
    const { other, run } = await twoProcesses(
      changeRuns((runs) => ({
        send: async (...args) => {
          if (failures-- > 0) throw new Error('down');
          return runs.send(...args);
        },
      })),
    );
    const next = await other.app.start(say('b'), { contextId, whenBusy: 'interrupt' });
    other.releaseAll();
    expect((await soon(next.outcome())).status).toBe('completed');
    expect(await run.outcome()).toMatchObject({ payload: { reason: 'interrupted' } });
  });
});
