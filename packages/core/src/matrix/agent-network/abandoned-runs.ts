import type { NetworkLogger } from '../logger.js';
import type { RunMeta } from './envelope.js';
import type { Ownership } from './ownership.js';
import { type RunData, resultOf, takerIdOf } from './run-data.js';
import { abandonedOutcome, runEndEnvelope } from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import type { RunRecord } from './stores/run-ledger.js';

/** The event that ends a run which nobody carries on. `channels` are all of the network. */
export function abandonedEnd(
  run: RunMeta & {
    readonly principalId?: string | undefined;
    readonly parentRunId?: string | undefined;
  },
  channels: readonly string[],
): StoredEvent {
  const { runId, contextId, principalId, parentRunId } = run;
  const { name, meta, payload } = runEndEnvelope(
    {
      runId,
      contextId,
      ...(principalId !== undefined && { principalId }),
      ...(parentRunId !== undefined && { parentRunId }),
    },
    abandonedOutcome(),
  );
  const stamped = { ...meta, eventId: crypto.randomUUID(), ts: Date.now(), depth: 0 };
  return { name, meta: stamped, payload, channels };
}

/** The plane whose run, or whose reader, has found one that nobody works on. */
export type FoundBy = {
  /** Its agents are there until `work` is done, for as long as a lease, unless the app stops. */
  readonly stayFor: (work: Promise<unknown>) => void;
  /** Called for each run that was taken over from another process, once the ledger has its end. */
  readonly onEnded: (run: RunRecord) => void;
};

/** How many trees of runs are taken over at once. */
const AT_ONCE = 10;

/**
 * Ends the open runs that nobody works on: those of a process that is gone, or was silent for longer
 * than its lease. Nobody looks for them. Who finds one in its way says so.
 */
export type AbandonedRuns = {
  /**
   * Has `ownership` end the run that the ledger has as `record`, and others like it. Resolves with
   * `false` when none was ended: somebody works on it, or another process was faster, or the store
   * failed.
   */
  readonly end: (
    record: RunRecord,
    ownership: Ownership,
    foundBy: FoundBy | undefined,
  ) => Promise<boolean>;
  /** Whether nobody works on it, as far as this process can say. */
  readonly has: (record: RunRecord) => boolean;
};

export function createAbandonedRuns(options: {
  /** Those of this process. */
  readonly ownerships: Iterable<Ownership>;
  readonly channels: () => readonly string[];
  readonly logger: Pick<Required<NetworkLogger>, 'error' | 'warn'>;
}): AbandonedRuns {
  const { ownerships, channels, logger } = options;
  const ownerOf = (record: RunRecord): Ownership | undefined =>
    [...ownerships].find((ownership) => ownership.isStray(record) || ownership.isOver(record));

  const endAll = async (
    records: readonly RunRecord[],
    ownership: Ownership,
    foundBy: FoundBy | undefined,
  ): Promise<void> => {
    const ids = new Set(records.map(({ runId }) => runId));
    // A parent comes before the runs begun in it, and is closed after them.
    for (const record of [...records].reverse()) {
      const { principalId } = record.data as Partial<RunData>;
      const { contextId } = record.key;
      const event = abandonedEnd({ ...record, contextId, principalId }, channels());
      // There was no run when another one has its event.
      const isRun = takerIdOf(record.data) === undefined;
      const end = isRun ? { event, result: resultOf(event) } : undefined;
      // What became of a run that it began itself, this process has said already.
      const isNews = isRun && record.epoch > 1;
      const { runId, parentRunId } = record;
      const isInAnother = parentRunId !== undefined && ids.has(parentRunId);
      const settling = ownership.settle(record, async () => {
        // Rejects for one that has ended since it was found: a store may take its time to answer.
        await ownership.close(record, end);
        if (isRun && !isInAnother) {
          logger.warn(
            `[m4trix] ended run ${runId} as failed (abandoned): the process that had it is gone, ` +
              'or was silent for longer than its lease.',
          );
        }
        if (isNews) foundBy?.onEnded(record);
      });
      // The store may take it only later, and somebody may have to hear of it then.
      if (isNews) foundBy?.stayFor(ownership.settled(record));
      await settling;
    }
  };

  const endNow = async (
    record: RunRecord,
    ownership: Ownership,
    foundBy: FoundBy | undefined,
  ): Promise<boolean> => {
    const owner = ownerOf(record);
    if (owner?.isOver(record)) return owner.settleNow(record);
    const records = owner ? await owner.strays() : await ownership.claim(AT_ONCE);
    await endAll(records, owner ?? ownership, foundBy);
    return records.length > 0;
  };

  let ending: Promise<boolean> | undefined;
  let hasFailed = false;
  return {
    has: (record) => record.open && (record.abandoned || ownerOf(record) !== undefined),
    end: (record, ownership, foundBy) => {
      if (ending) return ending;
      ending = endNow(record, ownership, foundBy)
        .then(
          (hasEnded) => {
            hasFailed = false;
            return hasEnded;
          },
          (error) => {
            if (!hasFailed) {
              logger.error('[m4trix] could not end the runs of a process that is gone:', error);
            }
            hasFailed = true;
            return false;
          },
        )
        .finally(() => {
          ending = undefined;
        });
      foundBy?.stayFor(ending);
      return ending;
    },
  };
}
