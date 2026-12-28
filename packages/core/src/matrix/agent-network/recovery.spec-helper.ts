import type { Schema as S } from 'effect';
import { expect, vi } from 'vitest';
import type { NetworkLogger } from '../logger.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import { letTimePass } from './fake-clock.spec-helper.js';
import { storeKeyOf } from './history.js';
import { contextId, soon, stopAfterwards } from './processes.spec-helper.js';
import type { NetworkStartOptions } from './running-network.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { breakableConnection, connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { CloseRun, OpenRun } from './stores/run-ledger.js';

type AnyAgent = Parameters<
  Parameters<Parameters<typeof AgentNetwork.setup>[0]>[0]['registerAgent']
>[0];

export const SECOND = 1_000;

export type ProcessOptions = AgentNetworkSetupOptions & {
  readonly start?: NetworkStartOptions;
  /** The event that completes a run. Default: none does. */
  readonly endsOn?: AgentNetworkEventDef<string, S.Constraint>;
  /** Kills the process at a call of the store: right before that, or right after it. */
  readonly dieAt?: DieAt;
};

export type StoreCall = {
  /** Such as `append` or `runs.open`. */
  readonly name: string;
  /** The event that it is to store, without the prefix of those of the runtime. */
  readonly event: string | undefined;
  /** The run that it is about. */
  readonly runId: string | undefined;
  readonly args: readonly unknown[];
};
export type DieAt = (call: StoreCall) => 'before' | 'after' | undefined;

/** What a call of the store is about. */
export function storeCall(name: string, args: readonly unknown[]): StoreCall {
  const [first, second] = args as [Partial<OpenRun> | undefined, unknown];
  const event =
    name === 'append'
      ? (second as StoredEvent)
      : name === 'runs.open'
        ? first?.start
        : name === 'runs.close'
          ? (second as CloseRun | undefined)?.event
          : undefined;
  return {
    name,
    event: event?.name.replace('m4trix:', ''),
    runId: name === 'append' ? event?.meta.runId : first?.runId,
    args,
  };
}

/** The agents of a process, all on the main channel, or a network that it makes itself. */
export type Deployed =
  | readonly AnyAgent[]
  | ((options: AgentNetworkSetupOptions) => AgentNetwork<never>);

const networkOf =
  (agents: readonly AnyAgent[], last: ProcessOptions['endsOn']) =>
  (options: AgentNetworkSetupOptions): AgentNetwork<never> =>
    AgentNetwork.setup(({ mainChannel, proxy, registerAgent, endsOn }) => {
      mainChannel.proxy(proxy.sse());
      if (last) endsOn(last);
      for (const agent of agents) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    }, options);

/** A process of the network with `agents`. */
export async function startWith(
  store: AgentNetworkStore,
  agents: Deployed,
  { start, endsOn: last, ...setup }: ProcessOptions = {},
) {
  const error = vi.fn<Required<NetworkLogger>['error']>();
  const warn = vi.fn<Required<NetworkLogger>['warn']>();
  const setUp = typeof agents === 'function' ? agents : networkOf(agents, last);
  const network = setUp({ store, name: 'support', logger: { warn, error }, ...setup });
  const app = await network.start(start);
  stopAfterwards(app);
  return { network, app, error, warn };
}

/** Processes that share a store. Each of them can be killed: nothing it says is heard from then on. */
export function deployment(store = createInMemoryNetworkStore({ durable: true })) {
  return {
    store,
    start: async (agents: Deployed, { dieAt, ...options }: ProcessOptions = {}) => {
      const { store: broken, cut, mend } = breakableConnection(store);
      let isDead = false;
      const kill = (): void => {
        isDead = true;
        cut();
      };
      const never = new Promise<never>(() => {});
      const connection = connectionTo(broken, async (name, goOn, args) => {
        const when = isDead ? undefined : dieAt?.(storeCall(name, args));
        if (when === 'before') kill();
        const answer = await goOn();
        if (when === 'after') kill();
        return isDead ? never : answer;
      });
      const process = await startWith(connection, agents, options);
      return {
        ...process,
        kill,
        resume: () => {
          isDead = false;
          mend();
        },
        isDead: () => isDead,
        /** Resolves once `dieAt` has killed it. */
        dead: () => soon(vi.waitFor(() => expect(isDead).toBe(true), { timeout: 120_000 })),
      };
    },
    /** What the conversation has: names, without the prefix of those of the runtime. */
    log: async (of = contextId, principalId?: string): Promise<string[]> => {
      const { events } = await store.readContext(storeKeyOf({ contextId: of, principalId }));
      return events.map(({ name }) => name.replace('m4trix:', ''));
    },
    events: async (of = contextId, principalId?: string) =>
      (await store.readContext(storeKeyOf({ contextId: of, principalId }))).events,
    record: (runId: string, of = contextId, principalId?: string) =>
      store.runs?.get(storeKeyOf({ contextId: of, principalId }), runId),
  };
}
export type Deployment = ReturnType<typeof deployment>;

/** Lets time pass, and all that goes on meanwhile come to its end or to its next wait. */
export const wait = (ms: number): Promise<void> =>
  soon(new Promise((resolve) => setTimeout(resolve, ms)));

/** Waits until `check` does not throw any more, and lets no more time pass than that takes. */
export async function waitUntil(check: () => unknown): Promise<void> {
  for (let left = 10_000; ; left--) {
    try {
      await check();
      return;
    } catch (error) {
      if (left === 0) throw error;
    }
    await letTimePass(new Promise((resolve) => setTimeout(resolve, 10)), 10);
  }
}

/** Waits until the run is over in the ledger, whoever ends it. */
export async function untilOver(
  { record }: Deployment,
  runId: string,
  of = contextId,
  principalId?: string,
) {
  const isOver = async (): Promise<void> =>
    expect(await record(runId, of, principalId)).toMatchObject({ open: false });
  await soon(vi.waitFor(isOver, { timeout: 120_000 }));
  return record(runId, of, principalId);
}
