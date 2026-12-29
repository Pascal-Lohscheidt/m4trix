import { describe, expect, it } from 'vitest';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  StoredEvent,
} from './agent-network-store.js';
import { makeEvent, names } from './contract-fixtures.js';
import { createInMemoryNetworkStore } from './inmemory-network-store.js';
import { CLOSED_RUNS_REMEMBERED, createProcessRunLedger } from './process-run-ledger.js';
import type { OpenRun, RunLedger, RunRef } from './run-ledger.js';
import { runLedgerContract } from './run-ledger-contract.js';

/**
 * What the contract says about guarded writes, which are those of a store that has a ledger; this one
 * is that of a process, and nobody else can claim its runs.
 */
const OF_THE_STORE = [
  'runs: guarded append',
  'runs: claim',
  'runs: releaseRun',
  'runs: deleteContext',
];

describe('the runs of a process', () => {
  const describeLedger = (name: string, run: () => void) => {
    if (!OF_THE_STORE.includes(name)) describe(name, run);
  };

  runLedgerContract({ describe: describeLedger, it, expect }, () => {
    const store = createInMemoryNetworkStore();
    const append: AgentNetworkStore['append'] = (key, event) => store.append(key, event);
    return { ...store, append, runs: createProcessRunLedger(store) };
  });

  const key: AgentNetworkStoreKey = { namespace: 'anonymous', contextId: 'c' };

  const input = (runId: string, run: Partial<OpenRun> = {}): OpenRun => ({
    key,
    runId,
    start: makeEvent(run.key ?? key, runId, 'start'),
    owner: 'process',
    leaseMs: 1_000,
    network: 'network',
    slot: 'exclusive',
    data: null,
    ...run,
  });
  const endOf = (ref: Pick<RunRef, 'key' | 'runId'>) => makeEvent(ref.key, ref.runId, 'end');

  /** A store whose writes wait until they are let go, each with success or a failure. */
  const heldStore = () => {
    const inner = createInMemoryNetworkStore();
    const held: Array<(failure?: Error) => void> = [];
    const store: Pick<AgentNetworkStore, 'append'> = {
      append: (at: AgentNetworkStoreKey, event: StoredEvent) =>
        new Promise((resolve, reject) => {
          held.push((failure) =>
            failure ? reject(failure) : inner.append(at, event).then(resolve, reject),
          );
        }),
    };
    const stored = async () => names((await inner.readContext(key)).events);
    return { ledger: createProcessRunLedger(store), held, stored };
  };

  const down = new Error('the store is down');
  const statusOf = async (opened: ReturnType<RunLedger['open']>) => (await opened).status;

  it('a place is taken from the call on, before the start event is stored', async () => {
    const { ledger, held, stored } = heldStore();
    const first = ledger.open(input('r1'));
    expect(await ledger.open(input('r2'))).toMatchObject({ status: 'busy', run: { runId: 'r1' } });
    expect(await stored()).toEqual([]);
    held[0]?.();
    expect(await statusOf(first)).toBe('opened');
    expect(await stored()).toEqual(['start']);
  });

  it('nothing is left of a run whose start event cannot be stored', async () => {
    const { ledger, held } = heldStore();
    const failing = ledger.open(input('r1'));
    await expect.poll(() => held.length).toBe(1);
    held[0]?.(down);
    await expect(failing).rejects.toBe(down);
    expect(await ledger.get(key, 'r1')).toBeUndefined();
    expect(await ledger.owned('process')).toEqual([]);
    await expect(
      ledger.close({ key, runId: 'r1', epoch: 1, owner: 'process' }),
    ).rejects.toMatchObject({
      _tag: 'RunFencedError',
    });

    // Its place and its id are free.
    const next = ledger.open(input('r1'));
    await expect.poll(() => held.length).toBe(2);
    held[1]?.();
    expect(await statusOf(next)).toBe('opened');
  });

  it('a call that comes back late takes nothing away from the one that was made after it', async () => {
    const { ledger, held } = heldStore();
    const run = input('r1');
    const late = ledger.open(run);
    const again = ledger.open(run);
    await expect.poll(() => held.length).toBe(2);
    held[1]?.();
    expect(await statusOf(again)).toBe('opened');
    held[0]?.(down);
    await expect(late).rejects.toBe(down);
    expect(await ledger.get(key, 'r1')).toMatchObject({ open: true });
  });

  it('finds a run by its id, whatever its conversation, until the id is free', async () => {
    const { ledger, held } = heldStore();
    // Whoever looks for it: it is taken in every namespace.
    const find = (runId: string) => ledger.find({ namespace: 'somebody', network: 'n', runId });
    expect(await find('r1')).toBeUndefined();
    const failing = ledger.open(input('r1'));
    await expect.poll(() => held.length).toBe(1);
    expect(await find('r1')).toMatchObject({ key, open: true });
    held[0]?.(down);
    await expect(failing).rejects.toBe(down);
    expect(await find('r1')).toBeUndefined();

    const elsewhere = { namespace: 'anonymous', contextId: 'other' };
    const opening = ledger.open(input('r1', { key: elsewhere }));
    await expect.poll(() => held.length).toBe(2);
    held[1]?.();
    const { run } = await opening;
    await ledger.close(run);
    expect(await find('r1')).toMatchObject({ key: elsewhere, open: false });
  });

  it('a run is closed also while its start event is on its way', async () => {
    const { ledger, held } = heldStore();
    const opening = ledger.open(input('r1'));
    await expect.poll(() => held.length).toBe(1);
    expect(await ledger.close({ key, runId: 'r1', epoch: 1, owner: 'process' })).toEqual([]);
    held[0]?.(down);
    await expect(opening).rejects.toBe(down);
    expect(await ledger.get(key, 'r1')).toMatchObject({ open: false });
    expect(await ledger.owned('process')).toEqual([]);
  });

  it('a run whose end cannot be stored goes on, until it is closed without', async () => {
    const { ledger, held } = heldStore();
    const opening = ledger.open(input('r1'));
    await expect.poll(() => held.length).toBe(1);
    held[0]?.();
    const { run } = await opening;
    const closing = ledger.close(run, { event: endOf(run) });
    await expect.poll(() => held.length).toBe(2);
    held[1]?.(down);
    await expect(closing).rejects.toBe(down);
    expect(await ledger.open(input('r2'))).toMatchObject({ status: 'busy', run: { runId: 'r1' } });
    expect(await ledger.close(run)).toEqual([]);
    expect(await ledger.get(key, 'r1')).toMatchObject({ open: false });
  });

  it('nobody stores an end for a run that is not theirs', async () => {
    const { ledger, held } = heldStore();
    const opening = ledger.open(input('r1'));
    await expect.poll(() => held.length).toBe(1);
    held[0]?.();
    const { run } = await opening;
    const other = { ...run, epoch: 2 };
    await expect(ledger.close(other, { event: endOf(run) })).rejects.toMatchObject({
      _tag: 'RunFencedError',
    });
    expect(held).toHaveLength(1);
  });

  it('an id is that of one run, also in the namespace of somebody else', async () => {
    const ledger = createProcessRunLedger(createInMemoryNetworkStore());
    const { run } = await ledger.open(input('r1'));
    const elsewhere = { namespace: 'principal:bob', contextId: 'c' };
    const taken = { status: 'duplicate', run: { runId: 'r1', key } };
    expect(await ledger.open(input('r1', { key: elsewhere }))).toMatchObject(taken);
    await ledger.close(run, { event: endOf(run) });
    expect(await ledger.open(input('r1', { key: elsewhere }))).toMatchObject(taken);
  });

  it('forgets the closed runs that are the oldest; the runs begun in others push out no other', async () => {
    const ledger = createProcessRunLedger({ append: async () => {} });
    const through = async (runId: string, parent?: RunRef) => {
      const slot = 'none';
      const answer = await ledger.open(input(runId, { slot, ...(parent && { parent }) }));
      if (answer.status === 'opened') await ledger.close(answer.run, { event: endOf(answer.run) });
      return answer.status;
    };
    const { run: parent } = await ledger.open(input('parent', { slot: 'none' }));
    await through('first');
    for (let i = 0; i <= CLOSED_RUNS_REMEMBERED.begunInOthers; i++) {
      await through(`child-${i}`, parent);
    }
    expect(await through('child-0', parent)).toBe('opened');
    expect(await through('child-9', parent)).toBe('duplicate');
    expect(await through('first')).toBe('duplicate');
    for (let i = 0; i < CLOSED_RUNS_REMEMBERED.outermost; i++) await through(`run-${i}`);
    expect(await through('first')).toBe('opened');
    expect(await ledger.owned('process')).toMatchObject([{ runId: 'parent' }]);
  });
});
