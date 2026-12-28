import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { AgentNetworkSetupOptions } from './agent-network.js';
import { FAKED, HALF_PAST, letTimePass } from './fake-clock.spec-helper.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { RunLedger } from './stores/run-ledger.js';
import { createTalk, names, type TalkOptions } from './when-busy.spec-helper.js';

export const contextId = 'chat';
export const key = { namespace: 'anonymous', contextId };
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
/** How often a process gives a sign of life, and gets what was sent to its runs. */
export const BEAT = 2 * SECOND;

const stops: Array<() => Promise<void>> = [];

/** To be called once by a spec: time passes when it says so, and nothing is left of its processes. */
export function useTalks(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [...FAKED], now: HALF_PAST });
  });
  afterEach(async () => {
    for (const stop of stops.splice(0)) await letTimePass(stop(), 100);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
}

/** Time passes until `done` is settled. */
export const soon = <T>(done: Promise<T>): Promise<T> => letTimePass(done, 100);

/** How long that takes, in milliseconds. */
export async function timeOf(done: Promise<unknown>): Promise<number> {
  const since = Date.now();
  await soon(done);
  return Date.now() - since;
}

/** A store whose ledger does what `change` makes of it. */
export const changeRuns =
  (change: (runs: RunLedger) => Partial<RunLedger>) =>
  (store: AgentNetworkStore): AgentNetworkStore => {
    const runs = store.runs as RunLedger;
    return { ...store, runs: { ...runs, ...change(runs) } };
  };

/** A store that several processes share, with a clock of its own. */
export function shareStore(wrap: (store: AgentNetworkStore) => AgentNetworkStore = (it) => it) {
  let ahead = 0;
  const clock = { currentTimeMillisUnsafe: () => Date.now() + ahead };
  const inner = createInMemoryNetworkStore({ durable: true, clock });
  const runs = inner.runs as RunLedger;
  return {
    /** What is in it, without what a test does to its processes. */
    inner,
    runs,
    store: wrap(inner),
    /** Everybody was silent for longer than their lease. */
    letLeasesEnd: () => {
      ahead += MINUTE;
    },
    stored: async (of = key) => names((await inner.readContext(of)).events),
  };
}

/** A process: the network of `createTalk`, started, on the store that it shares with others. */
export async function startTalk(
  { store }: { readonly store: AgentNetworkStore },
  {
    setup,
    start,
    ...options
  }: TalkOptions & {
    readonly setup?: AgentNetworkSetupOptions;
    readonly start?: NetworkStartOptions;
  } = {},
) {
  const talk = createTalk({ ...options, setup: { store, name: 'support', ...setup } });
  const app: RunningNetwork = await talk.network.start(start);
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= app.stop();
    return stopping;
  };
  stops.push(stop);
  return { ...talk, app, stop };
}
