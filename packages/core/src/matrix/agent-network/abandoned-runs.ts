import type { NetworkLogger } from '../logger.js';
import { type EndedRun, settleEnd } from './ended-traces.js';
import type { RunMeta } from './envelope.js';
import type { OwedReports } from './owed-reports.js';
import type { Ownership } from './ownership.js';
import {
  isOfRun,
  type OwedReport,
  outcomeOf,
  type RunData,
  type RunResult,
  reportIn,
  resultOf,
} from './run-data.js';
import {
  abandonedOutcome,
  type RunCancelledPayload,
  type RunOutcome,
  runEndEnvelope,
} from './run-lifecycle.js';
import { type CancelRequest, requestOf } from './run-messages.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import type { CloseRun, RunMessage, RunRecord } from './stores/run-ledger.js';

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
  /** Gets what was sent to a run that was taken over and is closed now, and nobody has dealt with. */
  readonly onLeft: (messages: readonly RunMessage[]) => void;
  /** Gets the runs of a tree that were ended here, once the ledger has it. A parent comes first. */
  readonly onEnded: (runs: readonly EndedRun[]) => void;
};

/** Closes a run that was taken over from another process. */
export async function closeFor(
  foundBy: FoundBy | undefined,
  ownership: Ownership,
  run: RunRecord,
  end?: CloseRun,
): Promise<void> {
  const left = await ownership.close(run, end);
  if (left.length > 0) foundBy?.onLeft(left);
}

/** Tells `foundBy` of runs that are about to end, once all of them have, or are somebody else's. */
export function tellEnded(
  foundBy: FoundBy | undefined,
  runs: ReadonlyArray<Promise<EndedRun | undefined>>,
): void {
  void Promise.all(runs).then((all) => {
    const ended = all.filter((run) => run !== undefined);
    if (ended.length > 0) foundBy?.onEnded(ended);
  });
}

/**
 * Carries on runs that nobody works on, as many as it finds. Resolves with `false` when there were
 * none, when the store has failed, or when it takes no more.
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
   * begun in it. `why` nobody carries them on: see `RunAbandonedError`. One that was to be cancelled
   * when its process was gone ends like that, with all that was begun in it.
   */
  readonly endAll: (
    records: readonly RunRecord[],
    ownership: Ownership,
    foundBy: FoundBy | undefined,
    why?: string,
  ) => Promise<void>;
  /**
   * The same for those that were to be cancelled, and no others. Resolves with the others, and with
   * what was sent to all of them. Without `sent` it asks for that.
   */
  readonly endCancelled: (
    records: readonly RunRecord[],
    ownership: Ownership,
    foundBy: FoundBy | undefined,
    sent?: readonly RunMessage[],
  ) => Promise<{ readonly open: readonly RunRecord[]; readonly sent: readonly RunMessage[] }>;
  /** From now on such runs are carried on. What it returns takes that back. */
  readonly carryOnWith: (takeOver: TakeOver) => () => void;
};

/** Why a run is to end as cancelled, and the message that said so. */
type Cancel = Pick<RunCancelledPayload, 'reason'> & { readonly acknowledge: readonly string[] };
type Cancels = ReadonlyMap<string, Cancel>;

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

  /** Those of a tree that were to be cancelled when their process was gone, and how each ends. */
  const cancelsOf = (records: readonly RunRecord[], sent: readonly RunMessage[]): Cancels => {
    const requests = new Map<string, CancelRequest & { readonly id: string }>();
    for (const { run, id, body } of sent) {
      const request = requestOf(body);
      if (request?.kind !== 'cancel' || request.runId !== run.runId) continue;
      if (requests.has(run.runId)) continue;
      requests.set(run.runId, { ...request, id });
    }
    const cancels: Map<string, Cancel> = new Map();
    for (const { runId, parentRunId } of records) {
      const request = requests.get(runId);
      if (request) {
        cancels.set(runId, { reason: request.reason, acknowledge: [request.id] });
      } else if (parentRunId !== undefined && cancels.has(parentRunId)) {
        cancels.set(runId, { reason: 'parent-ended', acknowledge: [] });
      }
    }
    return cancels;
  };

  const endThose = async (
    records: readonly RunRecord[],
    findCancels: () => Promise<Cancels>,
    ownership: Ownership,
    foundBy: FoundBy | undefined,
    why?: string,
  ): Promise<void> => {
    // Who reads a run without an app has no agents. Those of this process tell it, now or later.
    const tellEnd: FoundBy['tellEnd'] =
      foundBy?.tellEnd ?? (({ run }) => void reports.leave(run.runId));
    const ids = new Set(records.map(({ runId }) => runId));
    /** What is to be told of runs whose process had ended them, and was gone before the ledger knew. */
    const owedOf = new Map(
      records.flatMap(({ data }) => {
        const owed = reportIn(data);
        return owed ? [[owed.run.runId, owed.result] as const] : [];
      }),
    );
    let cancels: Cancels | undefined;
    /** How a run ended, and what the ledger is told of that. */
    const endOf = async (record: RunRecord) => {
      // Once for all of them.
      cancels ??= await findCancels();
      const { runId, key, data } = record;
      const cancel = cancels.get(runId);
      const known = owedOf.get(runId);
      const outcome: RunOutcome = known
        ? outcomeOf(known)
        : cancel
          ? { status: 'cancelled', payload: { reason: cancel.reason } }
          : abandonedOutcome(why);
      const { principalId } = data as RunData;
      const event = endOfRun(
        { ...record, contextId: key.contextId, principalId },
        outcome,
        channels(),
      );
      const result = resultOf(event) as RunResult;
      return { outcome, result, end: { event, result, acknowledge: cancel?.acknowledge ?? [] } };
    };
    const ending: Array<Promise<EndedRun | undefined>> = [];
    // A parent comes before the runs begun in it, and is closed after them.
    for (const record of [...records].reverse()) {
      const owed = reportIn(record.data);
      if (owed) {
        reports.takeOver(ownership, record, owed);
        tellEnd(owed);
        continue;
      }
      if (!isOfRun(record)) {
        await ownership.settle(record, () => closeFor(foundBy, ownership, record));
        continue;
      }
      const { runId, key } = record;
      const data = record.data as RunData;
      // What became of a run that it began itself, this process has said already.
      const isTold = record.epoch === 1 || owedOf.has(runId);
      const isToldOf = !isTold && data.origin !== undefined;
      const { parentRunId } = record;
      const isInAnother = parentRunId !== undefined && ids.has(parentRunId);
      let itsEnd: Awaited<ReturnType<typeof endOf>> | undefined;
      // From here on it is to be ended, also when the store fails with the first question.
      const { tried, ended } = settleEnd(ownership, record, async () => {
        itsEnd ??= await endOf(record);
        const { outcome, result, end } = itsEnd;
        // Both reject for one that has ended since it was found: a store may take its time to answer.
        if (isToldOf) await reports.owe(ownership, { ...record, data }, result);
        await closeFor(foundBy, ownership, record, end);
        if (!isInAnother && !owedOf.has(runId) && outcome.status !== 'cancelled') {
          logger.warn(
            `[m4trix] ended run ${runId} as failed (abandoned): ` +
              `${why ?? 'the process that had it is gone, or was silent for longer than its lease'}.`,
          );
        }
        if (isToldOf) tellEnd({ run: { runId, contextId: key.contextId }, result, data });
        return outcome;
      });
      // Of one that it began itself, the tracer has heard.
      if (record.epoch > 1) ending.unshift(ended);
      // The store may take it only later, and somebody may have to hear of it then.
      if (isToldOf) foundBy?.stayFor(ownership.settled(record));
      await tried;
    }
    tellEnded(foundBy, ending);
  };

  const endAll: AbandonedRuns['endAll'] = (records, ownership, foundBy, why) =>
    endThose(
      records,
      async () => cancelsOf(records, await ownership.sentTo(records)),
      ownership,
      foundBy,
      why,
    );

  const endCancelled: AbandonedRuns['endCancelled'] = async (
    records,
    ownership,
    foundBy,
    known,
  ) => {
    const sent = known ?? (await ownership.sentTo(records));
    const cancels = cancelsOf(records, sent);
    const isCancelled = ({ runId }: RunRecord): boolean => cancels.has(runId);
    await endThose(records.filter(isCancelled), async () => cancels, ownership, foundBy);
    return { open: records.filter((record) => !isCancelled(record)), sent };
  };

  const endNow = async (
    record: RunRecord,
    ownership: Ownership,
    foundBy: FoundBy | undefined,
  ): Promise<boolean> => {
    const owner = ownerOf(record);
    if (owner?.isOver(record)) return owner.settleNow(record);
    if (takers.size > 0) {
      // One that is about to stop takes none, and another one may.
      for (const takeOver of [...takers]) if (await takeOver()) return true;
      return false;
    }
    const records = owner ? await owner.strays() : await ownership.claim(AT_ONCE);
    await endAll(records, owner ?? ownership, foundBy);
    return records.length > 0;
  };

  const takers = new Set<TakeOver>();
  let ending: Promise<boolean> | undefined;
  let hasFailed = false;
  return {
    endAll,
    endCancelled,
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
