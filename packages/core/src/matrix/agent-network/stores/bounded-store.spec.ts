import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentNetworkStore } from './agent-network-store.js';
import { boundStore, StoreTimeoutError } from './bounded-store.js';
import { createInMemoryNetworkStore } from './inmemory-network-store.js';
import type { RunLedger } from './run-ledger.js';
import { runStoreContract } from './store-contract.js';

/** What a network does with it is in `store-timeout.integration.spec.ts`. */

describe('a store that answers in time is the store it was', () => {
  runStoreContract({ describe, it, expect }, () =>
    boundStore(createInMemoryNetworkStore(), '10 seconds'),
  );
});

const never = (): Promise<never> => new Promise(() => {});
const silentRuns: RunLedger = {
  durable: true,
  open: never,
  get: never,
  find: never,
  close: never,
  note: never,
  notes: never,
  send: never,
  heartbeat: never,
  claim: never,
  owned: never,
  release: never,
  releaseRun: never,
};
const silent: AgentNetworkStore = {
  append: never,
  readRun: never,
  readContext: never,
  readLatest: never,
  readEnds: never,
  deleteContext: never,
  check: never,
  runs: silentRuns,
};

/** What a store can be asked, by the name that the error has for it. */
type Call = [name: string, ask: () => Promise<unknown>];
const isCall = (member: [string, unknown]): member is Call => typeof member[1] === 'function';
const membersOf = (target: object): Array<[string, unknown]> => Object.entries(target);
const callsOf = (store: AgentNetworkStore): Call[] => [
  ...membersOf(store).filter(isCall),
  ...membersOf(store.runs ?? {})
    .filter(isCall)
    .map(([name, ask]): Call => [`runs.${name}`, ask]),
];

describe('a store that does not answer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(callsOf(boundStore(silent, '2 seconds')))('rejects %s in time', async (call, ask) => {
    const settled = vi.fn();
    const answer = ask().catch(settled);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await answer;
    expect(settled).toHaveBeenCalledExactlyOnceWith(new StoreTimeoutError(call, 2_000));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is asked all that it can do, and nothing that it cannot', () => {
    const names = (store: AgentNetworkStore) => callsOf(store).map(([name]) => name);
    expect(names(boundStore(silent, 1))).toEqual(names(silent));
    expect(names(silent)).toHaveLength(19);
    const { releaseRun: _, ...runs } = silentRuns;
    const older = { ...silent, runs };
    expect(names(boundStore(older, 1))).toEqual(names(older));
    const { append, readRun, readContext } = silent;
    const small = { append, readRun, readContext };
    expect(boundStore(small, 1)).toEqual({
      append: expect.any(Function),
      readRun: expect.any(Function),
      readContext: expect.any(Function),
    });
  });

  it('without a limit it is the store itself', () => {
    expect(boundStore(silent, Number.POSITIVE_INFINITY)).toBe(silent);
    // Longer than a timer can wait: `setTimeout` would fire at once.
    expect(boundStore(silent, '25 days')).toBe(silent);
    expect(boundStore(silent, '24 days')).not.toBe(silent);
  });
});
