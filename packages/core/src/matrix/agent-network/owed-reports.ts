import type { NewRun, OwnedRun, Ownership } from './ownership.js';
import { type OwedReport, type RunData, type RunResult, reportIn } from './run-data.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import { isFencedError, type RunRecord } from './stores/run-ledger.js';

/** A record is only a run when its id does not begin with this. */
const PREFIX = 'm4trix:report/';

/** @internal The id of the record that says that the end of the run is still to be told. */
export const owedIdOf = (runId: string): string => `${PREFIX}${runId}`;

/**
 * The ends of detached runs that this process still has to tell where they were begun. The ledger
 * has a record of each, a child of that run in the same conversation:
 *
 * - The process dies right before that is there: the run goes on elsewhere, and ends once more.
 * - Right after it: the run is over, as the record says, and who takes over tells it.
 * - Right before the record is closed: who takes over tells it again. The report is in the log
 *   already, and there is only one with its id.
 */
export type OwedReports = {
  /** Has the ledger know that the end of `run` is to be told, before that is closed. */
  readonly owe: (
    ownership: Ownership,
    run: OwnedRun & { readonly data: RunData },
    result: RunResult,
  ) => Promise<void>;
  /** This process tells it, which another one owed. */
  readonly takeOver: (ownership: Ownership, record: RunRecord, owed: OwedReport) => void;
  /** Nobody has to tell the end of the run any more. */
  readonly told: (runId: string) => Promise<void>;
  /**
   * Who was about to tell it cannot: the next plane of the network does, or another process. `false`
   * when nobody will, as the ledger does not know of it.
   */
  readonly leave: (runId: string) => boolean;
  /** Who has left it tells it after all. `false` when somebody else does by now. */
  readonly takeBack: (runId: string) => boolean;
  /** Those that were left, for a plane that begins: it tells them. */
  readonly pickUp: () => readonly OwedReport[];
  /** This process has none of `ownership` any more. */
  readonly release: (ownership: Ownership) => void;
};

type Entry = {
  readonly ownership: Ownership;
  readonly record: RunRecord;
  isLeft: boolean;
};

export function createOwedReports(): OwedReports {
  const owed = new Map<string, Entry>();
  const lost = (runId: string) => (): void => {
    owed.delete(runId);
  };
  return {
    owe: async (ownership, { key, runId, epoch, data }, result) => {
      // Who closes the run may have to do that twice, as an answer got lost: it may be closed by now,
      // and takes no child any more.
      if (owed.has(runId)) return;
      const report: OwedReport = { run: { runId, contextId: key.contextId }, result, data };
      const { version, start } = data;
      const marker: NewRun = {
        key,
        runId: owedIdOf(runId),
        slot: 'none',
        parent: { key, runId, epoch },
        data: {
          version,
          start: { eventId: `ended:${start.eventId}`, name: RunLifecycleEvent.childEnded },
          report,
        },
      };
      try {
        const { run } = await ownership.open(marker, lost(runId));
        if (run.open) owed.set(runId, { ownership, record: run, isLeft: false });
      } catch (error) {
        // Another process has the run, and tells its end.
        if (isFencedError(error)) ownership.forget(marker);
        throw error;
      }
    },
    takeOver: (ownership, record, { run: { runId } }) => {
      ownership.hold(record, lost(runId));
      owed.set(runId, { ownership, record, isLeft: false });
    },
    told: async (runId) => {
      const { ownership, record } = owed.get(runId) ?? {};
      if (!ownership || !record) return;
      owed.delete(runId);
      await ownership.settle(record, () => ownership.close(record));
    },
    leave: (runId) => {
      const entry = owed.get(runId);
      if (entry) entry.isLeft = true;
      return entry !== undefined;
    },
    takeBack: (runId) => {
      const entry = owed.get(runId);
      if (!entry?.isLeft) return false;
      entry.isLeft = false;
      return true;
    },
    pickUp: () => {
      const left = [...owed.values()].filter(({ isLeft }) => isLeft);
      for (const entry of left) entry.isLeft = false;
      return left.map(({ record }) => reportIn(record.data) as OwedReport);
    },
    release: (of) => {
      for (const [runId, { ownership }] of owed) if (ownership === of) owed.delete(runId);
    },
  };
}
