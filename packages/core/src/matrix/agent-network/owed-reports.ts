import type { NewRun, OwnedRun, Ownership } from './ownership.js';
import type { OwedReport, RunData, RunResult } from './run-data.js';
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
  /**
   * The end of `run` is to be told, and this process does not know yet whether the ledger has that
   * run: until it does, who cannot tell it tries again. Then comes one of the next three.
   */
  readonly expect: (
    ownership: Ownership,
    run: Pick<OwnedRun, 'key' | 'runId'> & { readonly data: RunData },
    result: RunResult,
  ) => void;
  /** The ledger never had that run: nobody but this process can tell its end. */
  readonly tellAlone: (runId: string) => void;
  /** Another process has that run, and tells its end. */
  readonly forget: (runId: string) => void;
  /**
   * Has the ledger know that the end of `run` is to be told, before that is closed. To be called
   * again when it rejects: until then this process knows of it alone.
   */
  readonly owe: (
    ownership: Ownership,
    run: OwnedRun & { readonly data: RunData },
    result: RunResult,
  ) => Promise<void>;
  /** This process tells it, which another one owed. */
  readonly takeOver: (ownership: Ownership, record: RunRecord, owed: OwedReport) => void;
  /** Whether this process still has to tell the end of the run. */
  readonly has: (runId: string) => boolean;
  /** Nobody has to tell the end of the run any more. */
  readonly told: (runId: string) => Promise<void>;
  /**
   * Has `tellEnd` of a plane tell those that others leave, at once those that nobody was there for.
   * What it returns takes that back: the plane is about to go.
   */
  readonly tellWith: (tellEnd: (owed: OwedReport) => void) => () => void;
  /**
   * The plane that was to tell it is gone: another one of the network does, the next one that begins,
   * or another process. `false` when nobody will, as the ledger does not know of it.
   */
  readonly leave: (runId: string) => boolean;
  /** This process has none of `ownership` any more. */
  readonly release: (ownership: Ownership) => void;
};

type Entry = {
  readonly ownership: Ownership;
  readonly report: OwedReport;
  /** What the ledger has of it, once it has taken that. */
  record: RunRecord | undefined;
  /** The last try to have the ledger take it. */
  owing: Promise<void> | undefined;
  /** It was told before the ledger knew of it. */
  isTold: boolean;
  /** The ledger will never know of it. */
  isAlone: boolean;
  /** No plane is there to tell it. */
  isLeft: boolean;
};

const newEntry = (ownership: Ownership, report: OwedReport, record?: RunRecord): Entry => ({
  ...{ ownership, report, record, owing: undefined },
  ...{ isTold: false, isAlone: false, isLeft: false },
});

export function createOwedReports(): OwedReports {
  const owed = new Map<string, Entry>();
  /** The one that is there the longest comes first: an app outlives the requests beside it. */
  const planes = new Set<(owed: OwedReport) => void>();
  const lost = (runId: string) => (): void => {
    owed.delete(runId);
  };
  const close = async (runId: string, ownership: Ownership, record: RunRecord): Promise<void> => {
    owed.delete(runId);
    await ownership.settle(record, () => ownership.close(record));
  };
  const expect = (...[ownership, run, result]: Parameters<OwedReports['expect']>): Entry => {
    const { key, runId, data } = run;
    const report: OwedReport = { run: { runId, contextId: key.contextId }, result, data };
    const entry = owed.get(runId) ?? newEntry(ownership, report);
    owed.set(runId, entry);
    return entry;
  };
  const owe = async (
    entry: Entry,
    ownership: Ownership,
    { key, runId, epoch, owner, data: { version, start } }: Parameters<OwedReports['owe']>[1],
  ): Promise<void> => {
    // Who closes the run may have to do that twice, as an answer got lost: it may be closed by now,
    // and takes no child any more.
    if (entry.record) return;
    const { report } = entry;
    const marker: NewRun = {
      key,
      runId: owedIdOf(runId),
      slot: 'none',
      parent: { key, runId, epoch, owner },
      data: {
        version,
        start: { eventId: `ended:${start.eventId}`, name: RunLifecycleEvent.childEnded },
        report,
      },
    };
    try {
      const { run } = await ownership.open(marker, lost(runId));
      entry.record = run;
      if (!run.open) owed.delete(runId);
      else if (entry.isTold) await close(runId, ownership, run);
    } catch (error) {
      // Another process has the run, and tells its end, unless it is gone and this one has that.
      if (isFencedError(error) && owed.get(runId) === entry) {
        owed.delete(runId);
        ownership.forget(marker);
      }
      throw error;
    }
  };
  return {
    expect: (ownership, run, result) => void expect(ownership, run, result),
    tellAlone: (runId) => {
      const entry = owed.get(runId);
      if (!entry) return;
      entry.isAlone = true;
      if (entry.isTold) owed.delete(runId);
    },
    forget: (runId) => {
      // What the ledger has of it is a record of its own, which may be lost, or not.
      if (!owed.get(runId)?.record) owed.delete(runId);
    },
    owe: (ownership, run, result) => {
      const entry = expect(ownership, run, result);
      // One after the other: the first one to be done closes the run, and the next would be too late.
      const before = entry.owing ?? Promise.resolve();
      const next = (): Promise<void> => owe(entry, ownership, run);
      entry.owing = before.then(next, next);
      return entry.owing;
    },
    takeOver: (ownership, record, report) => {
      const { runId } = report.run;
      ownership.hold(record, lost(runId));
      owed.set(runId, newEntry(ownership, report, record));
    },
    has: (runId) => owed.get(runId)?.isTold === false,
    told: async (runId) => {
      const entry = owed.get(runId);
      if (!entry) return;
      entry.isTold = true;
      if (entry.isAlone) owed.delete(runId);
      if (entry.record) await close(runId, entry.ownership, entry.record);
    },
    tellWith: (tellEnd) => {
      planes.add(tellEnd);
      for (const entry of [...owed.values()].filter(({ isLeft }) => isLeft)) {
        entry.isLeft = false;
        tellEnd(entry.report);
      }
      return () => void planes.delete(tellEnd);
    },
    leave: (runId) => {
      const entry = owed.get(runId);
      if (!entry) return false;
      if (entry.isTold) return true;
      const [tellEnd] = planes;
      entry.isLeft = tellEnd === undefined;
      tellEnd?.(entry.report);
      return true;
    },
    release: (of) => {
      for (const [runId, { ownership }] of owed) if (ownership === of) owed.delete(runId);
    },
  };
}
