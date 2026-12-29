import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidEventError } from '../validation.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import { replyNoteOf } from './run-messages.js';
import { createRequestsToRun } from './send-to-run.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { OpenRun, RunLedger, RunRecord } from './stores/run-ledger.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

const key = { namespace: 'anonymous', contextId: 'chat' };
const BEAT = 2_000;
const LEASE = 30_000;
const soon = <T>(done: Promise<T>): Promise<T> => letTimePass(done, 100);
const nod = { name: 'nod', payload: {}, meta: {} };

/** A run of another process, and what this one can ask of it. */
async function runElsewhere({
  change = () => ({}),
  isStopped = () => false,
}: {
  readonly change?: (runs: RunLedger) => Partial<RunLedger>;
  readonly isStopped?: () => boolean;
} = {}) {
  const store = createInMemoryNetworkStore({
    durable: true,
    clock: { currentTimeMillisUnsafe: () => Date.now() },
  });
  const runs = store.runs as RunLedger;
  const run: OpenRun = {
    key,
    runId: 'r',
    start: { name: 'say', meta: { runId: 'r', contextId: 'chat', eventId: 'e' }, payload: {} },
    owner: 'one',
    leaseMs: LEASE,
    network: 'support',
    slot: 'none',
    data: {},
  };
  await runs.open(run);
  const ref = { key, runId: 'r', epoch: 1, owner: run.owner };
  const ledger = { ...runs, ...change(runs) };
  const find = vi.fn((): Promise<RunRecord | undefined> => runs.get(key, 'r'));
  return {
    runs,
    ref,
    find,
    requests: createRequestsToRun({
      ledger,
      store,
      key,
      runId: 'r',
      find,
      beatMs: BEAT,
      leaseMs: LEASE,
      isStopped,
    }),
    /** What the process of the run gets with its next sign of life. */
    read: async () => (await runs.heartbeat({ owner: 'one', leaseMs: LEASE })).messages,
  };
}

describe('an answer that is sent to a run', () => {
  it('has the result that the process of the run notes', async () => {
    const { runs, ref, requests, read } = await runElsewhere();
    const replied = requests.reply(nod);
    await vi.advanceTimersByTimeAsync(BEAT);
    const [message] = await read();
    await runs.note(ref, replyNoteOf(message?.id ?? ''), { isTaken: true });
    expect(await soon(replied)).toBe(true);
  });

  it('rejects when that process says it is none', async () => {
    const { runs, ref, requests, read } = await runElsewhere();
    const replied = requests.reply(nod);
    await vi.advanceTimersByTimeAsync(100);
    const issues = [{ path: 'deep', message: 'Missing key' }];
    const [message] = await read();
    await runs.note(ref, replyNoteOf(message?.id ?? ''), { isTaken: false, issues });
    const error = await soon(replied.catch((error: unknown) => error));
    expect(error).toBeInstanceOf(InvalidEventError);
    expect(error).toMatchObject({ eventName: 'nod', issues });
  });

  it('is not taken by a run that is over, or gone with its conversation', async () => {
    const { runs, ref, requests, find } = await runElsewhere();
    find.mockResolvedValueOnce(undefined);
    expect(await soon(requests.reply(nod))).toBe(false);
    await runs.close(ref, { result: {} });
    expect(await requests.reply(nod)).toBe(false);
    expect(await requests.publish(nod)).toBe(false);
    expect(await requests.cancel('requested')).toBe(false);
  });

  it('is not said to be lost when the run goes on in a third process', async () => {
    let notes = 0;
    const { runs, ref, requests } = await runElsewhere({
      change: (runs) => ({
        note: async (...args) => {
          // It was silent for too long, and another one has taken the run over by then.
          if (++notes === 1) {
            await vi.advanceTimersByTimeAsync(LEASE);
            await runs.claim({ owner: 'two', leaseMs: LEASE, network: 'support', limit: 10 });
          }
          return runs.note(...args);
        },
      }),
    });
    expect(await soon(requests.reply(nod))).toBe(false);
    expect(notes).toBe(2);
    expect(await runs.notes({ ...ref, owner: 'two', epoch: 2 })).toMatchObject([
      { value: { isTaken: false } },
    ]);
  });

  it('rejects when the store does not take its last word', async () => {
    const down = () => Promise.reject(new Error('down'));
    const { requests } = await runElsewhere({ change: () => ({ note: down }) });
    await expect(soon(requests.reply(nod))).rejects.toThrow('down');
    // It could not be read, but this is known then: no ask takes it from now on.
    const { requests: others } = await runElsewhere({ change: () => ({ notes: down }) });
    expect(await soon(others.reply(nod))).toBe(false);
  });
});

describe('a cancel that is sent to a run', () => {
  it('is looked after for as long as a lease, but by no app that is stopped', async () => {
    let isStopped = false;
    const { find, requests } = await runElsewhere({ isStopped: () => isStopped });
    expect(await soon(requests.cancel('requested'))).toBe(true);
    const asked = find.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2 * BEAT);
    expect(find.mock.calls.length).toBeGreaterThan(asked);
    isStopped = true;
    await vi.advanceTimersByTimeAsync(BEAT);
    const last = find.mock.calls.length;
    await vi.advanceTimersByTimeAsync(LEASE);
    expect(find.mock.calls.length).toBe(last);
  });

  it('has not cancelled a run that went with its conversation', async () => {
    const { find, requests } = await runElsewhere();
    find.mockResolvedValueOnce(undefined);
    expect(await soon(requests.cancel('requested'))).toBe(false);
  });
});
