import type { NetworkLogger } from '../logger.js';
import type { RunMeta } from './envelope.js';
import type { OwedReports } from './owed-reports.js';
import type { Ownership } from './ownership.js';
import {
  type OwedReport,
  type RunData,
  type RunResult,
  reportIn,
  resultOf,
  takerIdOf,
} from './run-data.js';
import { abandonedOutcome, type RunOutcome, runEndEnvelope } from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import type { RunRecord } from './stores/run-ledger.js';

/** The event that ends a run in the name of the process that had it. `channels`: all of the network. */
export function endOfRun(
  run: RunMeta & {
    readonly principalId?: string | undefined;
    readonly parentRunId?: string | undefined;
  },
  outcome: RunOutcome,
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
    outcome,
  );
  const stamped = { ...meta, eventId: crypto.randomUUID(), ts: Date.now(), depth: 0 };
  return { name, meta: stamped, payload, channels };
}

/** The same for a run which nobody carries on. */
export const abandonedEnd = (
  run: Parameters<typeof endOfRun>[0],
  channels: readonly string[],
): StoredEvent => endOfRun(run, abandonedOutcome(), channels);

/** The plane whose run, or whose reader, has found one that nobody works on. */
export type FoundBy = {
  /** Its agents are there until `work` is done, for as long as a lease, unless the app stops. */
  readonly stayFor: (work: Promise<unknown>) => void;
  /** Tells the end of a detached run where that was begun: the process that had to is gone. */
  readonly tellEnd: (owed: OwedReport) => void;
};

/**
 * Carries on runs that nobody works on, as many as it finds. Resolves with `false` when there were
 * none, or the store has failed.
 */
export type TakeOver = () => Promise<boolean>;

/** How many trees of runs are taken over at once. */
export const AT_ONCE = 10;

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
  /**
   * Ends those of `records` that this process has taken over, a tree of runs, a parent before those
   * begun in it. `why` nobody carries them on: see `RunAbandonedError`.
   */
  readonly endAll: (
    records: readonly RunRecord[],
    ownership: Ownership,
    foundBy: FoundBy | undefined,
    why?: string,
  ) => Promise<void>;
  /** From now on such runs are carried on. What it returns takes that back. */
  readonly carryOnWith: (takeOver: TakeOver) => () => void;
};

export function createAbandonedRuns(options: {
  /** Those of this process. */
  readonly ownerships: Iterable<Ownership>;
  readonly channels: () => readonly string[];
  readonly reports: OwedReports;
  readonly logger: Pick<Required<NetworkLogger>, 'error' | 'warn'>;
}): AbandonedRuns {
  const { ownerships, channels, reports, logger } = options;
  const ownerOf = (record: RunRecord): Ownership | undefined =>
    [...ownerships].find((ownership) => ownership.isStray(record) || ownership.isOver(record));

  const endAll: AbandonedRuns['endAll'] = async (records, ownership, foundBy, why) => {
    const ids = new Set(records.map(({ runId }) => runId));
    const isRun = ({ data }: RunRecord): boolean =>
      takerIdOf(data) === undefined && reportIn(data) === undefined;
    // A parent comes before the runs begun in it, and is closed after them.
    for (const record of [...records].reverse()) {
      const owed = reportIn(record.data);
      if (owed) {
        reports.takeOver(ownership, record, owed);
        foundBy?.tellEnd(owed);
        continue;
      }
      // There was no run when another one has its event.
      if (!isRun(record)) {
        await ownership.settle(record, () => ownership.close(record));
        continue;
      }
      const { runId, key } = record;
      const data = record.data as RunData;
      const run = { ...record, contextId: key.contextId, principalId: data.principalId };
      const event = endOfRun(run, abandonedOutcome(why), channels());
      const result = resultOf(event) as RunResult;
      // What became of a run that it began itself, this process has said already.
      const isToldOf = record.epoch > 1 && data.origin !== undefined && foundBy !== undefined;
      const { parentRunId } = record;
      const isInAnother = parentRunId !== undefined && ids.has(parentRunId);
      const settling = ownership.settle(record, async () => {
        // Both reject for one that has ended since it was found: a store may take its time to answer.
        if (isToldOf) await reports.owe(ownership, { ...record, data }, result);
        await ownership.close(record, { event, result });
        if (!isInAnother) {
          logger.warn(
            `[m4trix] ended run ${runId} as failed (abandoned): ` +
              `${why ?? 'the process that had it is gone, or was silent for longer than its lease'}.`,
          );
        }
        if (isToldOf) foundBy.tellEnd({ run: { runId, contextId: key.contextId }, result, data });
      });
      // The store may take it only later, and somebody may have to hear of it then.
      if (isToldOf) foundBy.stayFor(ownership.settled(record));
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
    const [takeOver] = takers;
    if (takeOver) return takeOver();
    const records = owner ? await owner.strays() : await ownership.claim(AT_ONCE);
    await endAll(records, owner ?? ownership, foundBy);
    return records.length > 0;
  };

  const takers = new Set<TakeOver>();
  let ending: Promise<boolean> | undefined;
  let hasFailed = false;
  return {
    endAll,
    carryOnWith: (takeOver) => {
      takers.add(takeOver);
      return () => {
        takers.delete(takeOver);
      };
    },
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
