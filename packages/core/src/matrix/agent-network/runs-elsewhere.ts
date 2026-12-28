import { letGoOfTimer } from '../duration.js';
import { readUnseen } from '../io/run-tree.js';
import type { NetworkLogger } from '../logger.js';
import type { RunMeta } from './envelope.js';
import { storeKeyOf } from './history.js';
import { outcomeOf, type RunResult } from './run-data.js';
import { abandonedOutcome, type RunOutcome } from './run-lifecycle.js';
import { createRequestsToRun, type RequestsToRun } from './send-to-run.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';

/** Looks after something every now and then, but only between `resume()` and `pause()`. */
export type Looking = { readonly resume: () => void; readonly pause: () => void };

/**
 * A run that is not in this process, as the store has it. Nobody tells this process of it, so who
 * wants to know something has to look, again and again.
 */
export type RunElsewhere = RequestsToRun & {
  readonly meta: RunMeta;
  /**
   * For a run that has taken the event of a start which is asked about: the id of that event. It
   * concerns who asks from there on.
   */
  readonly takenId: string | undefined;
  /** Resolves with how the run ended, once it has. */
  readonly outcome: () => Promise<RunOutcome>;
  /**
   * Calls `onLook` with how the run ended, with `undefined` while it goes on, until it is over. All
   * its events are in the store by then. Not sooner than it is resumed the first time.
   */
  readonly look: (onLook: (end: RunOutcome | undefined) => Promise<void> | void) => Looking;
  /**
   * Its events that are not among those `seen`, in their order, with `children` those of the runs
   * begun in it as well; with `since` only from the event with that id on. Default: `takenId`.
   */
  readonly read: (
    seen: ReadonlySet<string>,
    options: { readonly children: boolean; readonly since?: string | undefined },
  ) => Promise<StoredEvent[]>;
};

/** How the run of `record` ended; `undefined` while it goes on. */
function endOf(record: RunRecord | undefined): RunOutcome | undefined {
  // It goes with its conversation.
  if (!record) return { status: 'cancelled', payload: { reason: 'deleted' } };
  if (record.open) return undefined;
  return record.result === undefined ? abandonedOutcome() : outcomeOf(record.result as RunResult);
}

export function createRunElsewhere(options: {
  readonly ledger: RunLedger;
  /** Ends the run if nobody works on it any more: then nobody else would. `true`: it may be over. */
  readonly endAbandoned: (record: RunRecord) => Promise<boolean>;
  readonly store: AgentNetworkStore;
  readonly run: RunMeta & {
    readonly principalId?: string | undefined;
    readonly takenId?: string | undefined;
  };
  /** How long it waits before it looks again. */
  readonly everyMillis: number;
  /** How often other processes give a sign of life, and get what was sent to their runs. */
  readonly beatMs: number;
  /** How long one may be silent before its runs are taken over. */
  readonly leaseMs: number;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
  /** Whether the app is stopped: then it holds up nobody who wants to exit. */
  readonly isStopped: () => boolean;
}): RunElsewhere {
  const { ledger, endAbandoned, store, run, everyMillis, logger, isStopped } = options;
  const { runId } = run;
  const keyOf = (contextId: string) =>
    storeKeyOf({
      contextId,
      ...(run.principalId !== undefined && { principalId: run.principalId }),
    });

  /** The run as the ledger has it. When nobody works on it any more, it is ended first. */
  const find = async (): Promise<RunRecord | undefined> => {
    const get = () => ledger.get(keyOf(run.contextId), runId);
    const record = await get();
    return record && (await endAbandoned(record)) ? await get() : record;
  };
  const findEnd = async (): Promise<RunOutcome | undefined> => endOf(await find());

  const look: RunElsewhere['look'] = (onLook) => {
    let isWanted = false;
    let isLooking = false;
    let isOver = false;
    let hasFailed = false;
    let nextAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lookNow = async (): Promise<void> => {
      timer = undefined;
      isLooking = true;
      try {
        const end = await findEnd();
        await onLook(end);
        isOver = end !== undefined;
        hasFailed = false;
      } catch (error) {
        if (!hasFailed) {
          logger.error(`[m4trix] could not ask the store about run ${runId}, trying again:`, error);
        }
        hasFailed = true;
      }
      isLooking = false;
      nextAt = Date.now() + everyMillis;
      lookLater();
    };
    const lookLater = (): void => {
      if (!isWanted || isLooking || isOver || timer !== undefined) return;
      timer = setTimeout(lookNow, Math.max(0, nextAt - Date.now()));
      if (isStopped()) letGoOfTimer(timer);
    };
    return {
      resume: () => {
        isWanted = true;
        lookLater();
      },
      pause: () => {
        isWanted = false;
        clearTimeout(timer);
        timer = undefined;
      },
    };
  };

  return {
    meta: { runId, contextId: run.contextId },
    takenId: run.takenId,
    look,
    ...createRequestsToRun({ ...options, key: keyOf(run.contextId), runId, find }),
    outcome: () =>
      new Promise((resolve) => {
        look((end) => {
          if (end) resolve(end);
        }).resume();
      }),
    read: (seen, { children, since = run.takenId }) =>
      readUnseen({
        readRun: ({ contextId, runId }) => store.readRun(keyOf(contextId), runId),
        run,
        seen,
        children,
        since,
      }),
  };
}
