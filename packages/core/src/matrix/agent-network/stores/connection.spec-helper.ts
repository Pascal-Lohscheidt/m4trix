import type { AgentNetworkStore } from './agent-network-store.js';
import type { RunLedger } from './run-ledger.js';

/**
 * Carries out a call of the store, or not: `call` is its name, such as `append` or `runs.open`, and
 * `args` is what it is called with.
 */
export type Conduct = <A>(
  call: string,
  goOn: () => Promise<A>,
  args: readonly unknown[],
) => Promise<A>;

/** `store` as one process reaches it: every call goes as `conduct` says. */
export function connectionTo(store: AgentNetworkStore, conduct: Conduct): AgentNetworkStore {
  const conducted = <T extends object>(target: T, prefix = ''): T =>
    Object.fromEntries(
      Object.entries(target).map(([name, member]) => [
        name,
        typeof member === 'function'
          ? (...args: unknown[]) =>
              conduct(`${prefix}${name}`, async () => member.apply(target, args), args)
          : member,
      ]),
    ) as T;
  const { runs } = store;
  return { ...conducted(store), ...(runs && { runs: conducted<RunLedger>(runs, 'runs.') }) };
}

/** A connection that the test can cut: from then on no call gets through, and none has an answer. */
export function breakableConnection(store: AgentNetworkStore) {
  let isCut = false;
  return {
    store: connectionTo(store, (_, goOn) => (isCut ? new Promise(() => {}) : goOn())),
    cut: () => {
      isCut = true;
    },
    mend: () => {
      isCut = false;
    },
  };
}
