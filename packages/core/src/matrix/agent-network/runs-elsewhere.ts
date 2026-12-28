import type { NetworkLogger } from '../logger.js';
import type { ConversationTails } from './conversation-tail.js';
import type { RunMeta } from './envelope.js';
import { type Following, followRun, type RunFollower } from './follow-run.js';
import { storeKeyOf } from './history.js';
import { outcomeOf, type RunResult } from './run-data.js';
import { abandonedOutcome, type RunOutcome } from './run-lifecycle.js';
import type { RunRegistry } from './run-registry.js';
import { createRequestsToRun, type RequestsToRun } from './send-to-run.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import type { RunLedger, RunRecord } from './stores/run-ledger.js';

/** For how many signs of life of other processes nobody asks whether a silent run is over. */
const BEATS_TO_ASK = 5;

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
   * Follows it, not sooner than it is resumed the first time. `since`: only from the event with that
   * id on. Default: `takenId`.
   */
  readonly follow: (follower: RunFollower) => Following;
  /** Has `listener` called when somebody who follows it is told that it is over. */
  readonly onOver: (listener: () => void) => void;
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
  /** What tells of events in the store. */
  readonly tails: ConversationTails;
  /** What finds the runs of this process: it may get this one. */
  readonly registry: RunRegistry;
  /** How often other processes give a sign of life, and get what was sent to their runs. */
  readonly beatMs: number;
  /** How long one may be silent before its runs are taken over. */
  readonly leaseMs: number;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
  /** Whether the app is stopped: then it holds up nobody who wants to exit. */
  readonly isStopped: () => boolean;
}): RunElsewhere {
  const { ledger, endAbandoned, store, run, tails, registry, beatMs, logger, isStopped } = options;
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

  const listeners = new Set<() => void>();
  const follow: RunElsewhere['follow'] = (follower) =>
    followRun(
      {
        ...{ tails, registry, run, logger, isStopped },
        readRun: ({ contextId, runId }) => store.readRun(keyOf(contextId), runId),
        findEnd: async () => endOf(await find()),
        askEveryMs: BEATS_TO_ASK * beatMs,
      },
      {
        since: run.takenId,
        ...follower,
        onEnd: (end) => {
          for (const listener of listeners) listener();
          listeners.clear();
          follower.onEnd(end);
        },
      },
    );

  return {
    meta: { runId, contextId: run.contextId },
    takenId: run.takenId,
    follow,
    onOver: (listener) => void listeners.add(listener),
    ...createRequestsToRun({ ...options, key: keyOf(run.contextId), runId, find }),
    outcome: () =>
      new Promise((resolve) => {
        follow({ children: false, seen: new Set(), onEnd: resolve }).resume();
      }),
  };
}
