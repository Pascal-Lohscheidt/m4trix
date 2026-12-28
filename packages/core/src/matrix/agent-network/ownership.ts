import type { CloseRun, OpenRun, OpenRunResult, RunLedger, RunRef } from './stores/run-ledger.js';

/** A run to open; whose it is, the ledger is told here. */
export type NewRun = Omit<OpenRun, 'owner' | 'leaseMs' | 'group'>;

/**
 * Those runs in the ledger that are of one started app, or of all requests that a network serves
 * without one: they belong together, and to nobody else, for as long as this process is there.
 */
export type Ownership = {
  readonly open: (run: NewRun) => Promise<OpenRunResult>;
  readonly close: (run: RunRef, end?: CloseRun) => Promise<void>;
  /** For tests: how many runs the ledger has of it. */
  readonly count: () => Promise<number>;
};

type OwnershipOptions = {
  readonly ledger: RunLedger;
  /** The network, for the ledger. */
  readonly group: () => string;
  readonly leaseMs: number;
};

export function createOwnership({ ledger, group, leaseMs }: OwnershipOptions): Ownership {
  // Not before the first run: some hosts have no random values while they load a module.
  let id: string | undefined;
  const owner = (): string => {
    id ??= crypto.randomUUID();
    return id;
  };
  return {
    open: (run) => ledger.open({ ...run, owner: owner(), leaseMs, group: group() }),
    close: async (run, end) => void (await ledger.close(run, end)),
    count: async () => (id === undefined ? 0 : (await ledger.owned(id)).length),
  };
}
