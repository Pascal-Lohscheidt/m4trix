import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  StoredEvent,
} from './agent-network-store.js';

/** Fixtures of the store contract suites. */

let uniqueCounter = 0;
export const unique = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${(uniqueCounter++).toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;

/** A fresh key per case, so a store shared between cases (e.g. one database) still passes. */
export const freshKey = (namespace = unique('principal:tenant')): AgentNetworkStoreKey => ({
  namespace,
  contextId: unique('ctx'),
});

export const makeEvent = (
  key: AgentNetworkStoreKey,
  runId: string,
  name: string,
  payload: unknown = { name },
): StoredEvent => ({
  name,
  meta: {
    runId,
    contextId: key.contextId,
    eventId: unique('evt'),
    ts: 1_700_000_000_000,
    depth: 0,
  },
  payload,
});

export const appendAll = async (
  store: AgentNetworkStore,
  key: AgentNetworkStoreKey,
  events: readonly StoredEvent[],
): Promise<void> => {
  for (const event of events) await store.append(key, event);
};

export const names = (events: readonly StoredEvent[]): string[] =>
  events.map((event) => event.name);
