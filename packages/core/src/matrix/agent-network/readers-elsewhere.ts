import type { RunMeta } from './envelope.js';
import { storeKeyOf } from './history.js';
import { needsReader } from './run-data.js';
import { type RunCancelledPayload, RunLifecycleEvent } from './run-lifecycle.js';
import { readRequest } from './run-messages.js';
import type { Conversation } from './run-registry.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import type { RunLedger } from './stores/run-ledger.js';

/**
 * Who reads runs of other processes here. A run that a request has begun is cancelled when nobody
 * reads it for a while (`reconnectWindow`), and the process that has it cannot see who reads it
 * somewhere else. So that is told, again and again.
 */
export type ReadersElsewhere = {
  /** Counts one more for the run; call what it returns when it is gone. */
  readonly open: (run: RunMeta & Conversation) => () => void;
};

export function createReadersElsewhere(own: {
  readonly ledger: Pick<RunLedger, 'get' | 'send'>;
  /** How long a process may be silent before its runs are taken over. */
  readonly leaseMs: number;
  /** How often a process gets what was sent to its runs. */
  readonly beatMs: number;
}): ReadersElsewhere {
  const { ledger, leaseMs, beatMs } = own;
  const everyMs = leaseMs / 3;
  const forMs = everyMs + 2 * beatMs;
  const reading = new Map<string, { readers: number; readonly stop: () => void }>();

  /** Tells the process of the run that it has a reader, until it is stopped or the run is over. */
  const tell = (run: RunMeta & Conversation): (() => void) => {
    const key = storeKeyOf(run);
    const { runId } = run;
    let isStopped = false;
    let isAsked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Whether somebody still has to know. */
    const say = async (): Promise<boolean> => {
      if (!isAsked) {
        const record = await ledger.get(key, runId);
        if (!record?.open || !needsReader(record.data)) return false;
        isAsked = true;
      }
      if (isStopped) return false;
      return ledger.send(key, runId, { id: crypto.randomUUID(), body: readRequest(forMs) });
    };
    const goOn = async (): Promise<void> => {
      // A store that does not answer is asked again: whoever reads the run says that it is away.
      const isWanted = await say().catch(() => true);
      if (isWanted && !isStopped) timer = setTimeout(goOn, everyMs);
    };
    void goOn();
    return () => {
      isStopped = true;
      clearTimeout(timer);
    };
  };

  return {
    open: (run) => {
      const { runId, principalId } = run;
      const id = JSON.stringify([principalId, runId]);
      const entry = reading.get(id) ?? { readers: 0, stop: tell(run) };
      reading.set(id, entry);
      entry.readers++;
      let hasLeft = false;
      return () => {
        if (hasLeft) return;
        hasLeft = true;
        if (--entry.readers > 0) return;
        entry.stop();
        reading.delete(id);
      };
    },
  };
}

const { completed, failed, cancelled } = RunLifecycleEvent;
const forLackOfReaders: ReadonlySet<string> = new Set<RunCancelledPayload['reason']>([
  'client-abort',
  'stream-closed',
]);

/**
 * Whether nobody reads the conversation, in any process: the run that ended last in it was cancelled
 * for that. Its process has known all its readers. `false` when the store does not answer: somebody
 * who is there would not get the next run.
 */
export async function isLeftByAll(
  store: Pick<AgentNetworkStore, 'readContext'>,
  conversation: Conversation,
): Promise<boolean> {
  try {
    const { events } = await store.readContext(storeKeyOf(conversation), {
      names: [completed, failed, cancelled],
      limit: 10,
    });
    const [last] = events
      .map(({ payload }) => (payload as Partial<RunCancelledPayload>).reason)
      // The runs that it had begun end with it, and may be stored after it.
      .filter((reason) => reason !== 'parent-ended')
      .reverse();
    return last !== undefined && forLackOfReaders.has(last);
  } catch {
    return false;
  }
}
