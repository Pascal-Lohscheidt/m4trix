import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKED } from './fake-clock.spec-helper.js';
import { createOwedReports, owedIdOf } from './owed-reports.js';
import { createOwnership, type OwnedRun } from './ownership.js';
import type { RunData, RunResult } from './run-data.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';

const key = { namespace: 'anonymous', contextId: 'yard' };
const runId = 'build-1';
const LEASE = 30_000;
const data: RunData = {
  version: 1,
  start: { eventId: 'e1', name: 'build' },
  limits: { maxDepth: 1, maxEvents: 1, maxRuns: 1, maxTokens: null, maxCostUsd: null },
  timeouts: {},
};
const result: RunResult = { status: 'completed', payload: { reason: 'settled' } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A process with a detached run. `loses` says of a call of the ledger whether its answer is lost. */
async function create() {
  let ahead = 0;
  const clock = { currentTimeMillisUnsafe: () => Date.now() + ahead };
  const inner = createInMemoryNetworkStore({ durable: true, clock }).runs as RunLedger;
  const lost = { open: 0, close: 0 };
  let arrive = (): void => {};
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  /** How many calls get there only when the test says so. */
  const late = { open: 0, arrive };
  const ledger: RunLedger = {
    ...inner,
    open: async (run) => {
      if (late.open-- > 0) await arrived;
      const answer = await inner.open(run);
      if (lost.open-- > 0) throw new Error('the answer got lost');
      return answer;
    },
    close: async (run, end) => {
      const answer = await inner.close(run, end);
      if (lost.close-- > 0) throw new Error('the answer got lost');
      return answer;
    },
  };
  const logger = { error: vi.fn() };
  const ownership = createOwnership({ ledger, network: () => 'network', leaseMs: LEASE, logger });
  const reports = createOwedReports();
  const { run } = await ownership.open({ key, runId, slot: 'exclusive', data }, () => {});
  const build: OwnedRun & { readonly data: RunData } = { ...run, data };
  return {
    lost,
    late,
    inner,
    ownership,
    reports,
    build,
    marker: () => inner.get(key, owedIdOf(runId)),
    /** Somebody else takes over all there is, as if this process had been silent for a minute. */
    takeOver: () => {
      ahead += 2 * LEASE;
      return inner.claim({ owner: 'other', leaseMs: 100 * LEASE, network: 'network', limit: 10 });
    },
  };
}

describe('the end of a detached run that is still to be told', () => {
  it('is in the ledger from before the run is closed until it is told', async () => {
    const { ownership, reports, build, marker } = await create();
    await reports.owe(ownership, build, result);
    const report = { run: { runId, contextId: 'yard' }, result, data };
    expect(await marker()).toMatchObject({ open: true, parentRunId: runId, data: { report } });
    await ownership.close(build);
    await reports.told(runId);
    expect(await marker()).toMatchObject({ open: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is told also when the store has closed the run and its answer got lost', async () => {
    const { ownership, reports, build, marker, lost } = await create();
    await reports.owe(ownership, build, result);
    lost.close = 1;
    await expect(ownership.close(build)).rejects.toThrow('the answer got lost');
    // All of it once more.
    await reports.owe(ownership, build, result);
    await ownership.close(build);
    await reports.told(runId);
    expect(await marker()).toMatchObject({ open: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is there once when the answer to that got lost', async () => {
    const { ownership, reports, build, marker, lost } = await create();
    lost.open = 1;
    await expect(reports.owe(ownership, build, result)).rejects.toThrow('the answer got lost');
    await reports.owe(ownership, build, result);
    await ownership.close(build);
    await reports.told(runId);
    expect(await marker()).toMatchObject({ open: false });
    expect(await ownership.count()).toBe(0);
  });

  it('leaves nothing open when it was told before the store took it', async () => {
    const { ownership, reports, build, marker, lost } = await create();
    lost.open = 1;
    await expect(reports.owe(ownership, build, result)).rejects.toThrow('the answer got lost');
    // This process knows of it, and tries again when nobody could be told.
    expect(reports.has(runId)).toBe(true);
    await reports.told(runId);
    expect(reports.has(runId)).toBe(false);
    // Nobody else has to tell it.
    const next = vi.fn();
    reports.tellWith(next);
    expect(reports.leave(runId)).toBe(true);
    expect(next).not.toHaveBeenCalled();
    expect(await marker()).toMatchObject({ open: true });

    await reports.owe(ownership, build, result);
    expect(await marker()).toMatchObject({ open: false });
    await ownership.close(build);
    expect(vi.getTimerCount()).toBe(0);
    expect(reports.leave(runId)).toBe(false);
  });

  describe('while nobody knows whether the store has that run', () => {
    it('is known, and in the ledger once that has it', async () => {
      const { ownership, reports, build, marker } = await create();
      reports.expect(ownership, build, result);
      expect(reports.has(runId)).toBe(true);
      expect(await marker()).toBeUndefined();
      await reports.owe(ownership, build, result);
      expect(await marker()).toMatchObject({ open: true });
      await reports.told(runId);
      expect(await marker()).toMatchObject({ open: false });
      expect(reports.has(runId)).toBe(false);
    });

    it.each([
      ['before', true],
      ['after', false],
    ])('is told by this process alone when it never had it, %s that is known', async (_, isFirst) => {
      const { ownership, reports, build, marker } = await create();
      reports.expect(ownership, build, result);
      if (!isFirst) reports.tellAlone(runId);
      expect(reports.has(runId)).toBe(true);
      await reports.told(runId);
      if (isFirst) reports.tellAlone(runId);
      expect(reports.has(runId)).toBe(false);
      expect(reports.leave(runId)).toBe(false);
      expect(await marker()).toBeUndefined();
      reports.tellAlone('another-run');
      expect(reports.has('another-run')).toBe(false);
    });

    it('is nothing to tell when another process turns out to have it', async () => {
      const { ownership, reports, build } = await create();
      reports.expect(ownership, build, result);
      reports.forget(runId);
      expect(reports.has(runId)).toBe(false);
      expect(reports.leave(runId)).toBe(false);
    });
  });

  it('is nothing to tell when it was told before, and only that answer got lost', async () => {
    const { ownership, reports, build, inner } = await create();
    await reports.owe(ownership, build, result);
    await reports.told(runId);
    await reports.owe(ownership, build, result);
    expect(reports.leave(runId)).toBe(false);
    expect(await inner.get(key, owedIdOf(runId))).toMatchObject({ open: false });
  });

  it('is still to be told when the run is closed twice at once, and one of them is too late', async () => {
    const { ownership, reports, build, marker, late } = await create();
    late.open = 1;
    const close = async (): Promise<void> => {
      await reports.owe(ownership, build, result);
      await ownership.close(build);
    };
    const both = Promise.allSettled([close(), close()]);
    await vi.advanceTimersByTimeAsync(10);
    late.arrive();
    expect((await both)[0]).toEqual({ status: 'fulfilled', value: undefined });
    expect(reports.has(runId)).toBe(true);
    expect(ownership.isStray((await marker()) as RunRecord)).toBe(false);
    await reports.told(runId);
    expect(await marker()).toMatchObject({ open: false });
  });

  it('is left to the process that has the run by now', async () => {
    const { ownership, reports, build, marker, lost, takeOver } = await create();
    lost.open = 1;
    await expect(reports.owe(ownership, build, result)).rejects.toThrow('the answer got lost');
    await takeOver();
    await expect(reports.owe(ownership, build, result)).rejects.toThrow('claimed');
    expect(reports.leave(runId)).toBe(false);
    await reports.told(runId);
    expect(await marker()).toMatchObject({ open: true, owner: 'other' });
    // What this process does not know of is a stray, should the ledger ever say that it has it.
    const { owner } = build as unknown as { owner: string };
    const record = { ...(await marker()), owner } as Parameters<typeof ownership.isStray>[0];
    expect(ownership.isStray(record)).toBe(true);
  });

  it('is still to be told when it comes back, and the store says late that it had gone', async () => {
    const { ownership, reports, build, inner, late, takeOver } = await create();
    late.open = 1;
    const owing = reports.owe(ownership, build, result);
    const [run] = await takeOver();
    const other = {
      runId: owedIdOf(runId),
      key,
      slot: 'none',
      data: {},
      network: 'network',
    } as const;
    const lease = { owner: 'other', leaseMs: 1 };
    const marker = await inner.open({ ...other, ...lease, parent: run as OwnedRun });
    // The other one is gone as well, and this process gets what it has left.
    await vi.advanceTimersByTimeAsync(10);
    const record = { ...marker.run, epoch: 2 };
    reports.takeOver(ownership, record, { run: { runId, contextId: 'yard' }, result, data });
    late.arrive();
    await expect(owing).rejects.toThrow('claimed');
    // Whoever closes the run hears of that, too.
    reports.forget(runId);
    expect(reports.has(runId)).toBe(true);
    expect(ownership.isStray({ ...record, owner: (build as unknown as RunRecord).owner })).toBe(
      false,
    );
    ownership.forget(record);
  });

  it('is told by the next plane of the network when this one is gone', async () => {
    const { ownership, reports, build } = await create();
    await reports.owe(ownership, build, result);
    const early = vi.fn();
    reports.tellWith(early)();
    expect(early).not.toHaveBeenCalled(); // the plane that it belongs to is there
    expect(reports.leave(runId)).toBe(true);
    const [next, another] = [vi.fn(), vi.fn()];
    reports.tellWith(next);
    reports.tellWith(another);
    expect(next.mock.calls).toMatchObject([[{ run: { runId }, result, data }]]);
    expect(another).not.toHaveBeenCalled();
    expect(early).not.toHaveBeenCalled();
  });

  it('is told by the plane that is there the longest when others are there', async () => {
    const { ownership, reports, build } = await create();
    await reports.owe(ownership, build, result);
    const [app, request] = [vi.fn(), vi.fn()];
    const stopApp = reports.tellWith(app);
    reports.tellWith(request);
    expect(reports.leave(runId)).toBe(true);
    expect(app.mock.calls).toMatchObject([[{ run: { runId } }]]);
    expect(request).not.toHaveBeenCalled();

    stopApp();
    expect(reports.leave(runId)).toBe(true);
    expect(request.mock.calls).toMatchObject([[{ run: { runId } }]]);
    expect(app).toHaveBeenCalledTimes(1);
    expect(reports.leave('another-run')).toBe(false);
  });

  it('is nothing to tell once its ownership has let go of all', async () => {
    const { ownership, reports, build } = await create();
    await reports.owe(ownership, build, result);
    const { ownership: another } = await create();
    reports.release(another);
    expect(reports.has(runId)).toBe(true);
    reports.leave(runId);
    reports.release(ownership);
    expect(reports.has(runId)).toBe(false);
    const next = vi.fn();
    reports.tellWith(next);
    expect(next).not.toHaveBeenCalled();
  });

  it('is nothing to tell any more when another process has it', async () => {
    const { ownership, reports, build, takeOver } = await create();
    await reports.owe(ownership, build, result);
    await takeOver();
    await vi.advanceTimersByTimeAsync(LEASE);
    expect(reports.leave(runId)).toBe(false);
  });
});
