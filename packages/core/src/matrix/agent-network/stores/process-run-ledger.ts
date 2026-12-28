import type { AgentNetworkStore, AgentNetworkStoreKey } from './agent-network-store.js';
import { createInMemoryRunLedger } from './inmemory-run-ledger.js';
import {
  type OpenRun,
  type OpenRunResult,
  RunFencedError,
  type RunLedger,
  type RunRecord,
} from './run-ledger.js';

/**
 * How many closed runs are remembered, so that no other run gets the id of one. Those begun in
 * others are counted apart: one run may begin hundreds of them, whose ids nobody has chosen.
 */
export const CLOSED_RUNS_REMEMBERED = { outermost: 5_000, begunInOthers: 1_000 };

/** A run to open. One that starts with a transient event has no start event in the store. */
export type OpenProcessRun = OpenRun & {
  /** Whether `start` is appended. Default `true`. */
  readonly isStartStored?: boolean;
};

export type ProcessRunLedger = Omit<RunLedger, 'open'> & {
  readonly open: (run: OpenProcessRun) => Promise<OpenRunResult>;
  /** The run that has the id, whatever its conversation: no other one gets it. */
  readonly find: (runId: string) => Promise<RunRecord | undefined>;
};

/** Where a run is that the ledger knows, and with which others it is remembered. */
type Place = {
  readonly key: AgentNetworkStoreKey;
  readonly kind: keyof typeof CLOSED_RUNS_REMEMBERED;
};

/** The calls of `open` for one run whose start event is on its way to the store. */
type Opening = { inFlight: number; isStored: boolean };

/**
 * The `RunLedger` of one process, over a store that only has events: the runs are known here, their
 * start and run-end events go through `store.append`. It says what the ledger of the in-memory store
 * says, with three differences:
 *
 * - A run is only open once its start event is stored; when that fails, `open` rejects and nothing
 *   is left of it. Its place is taken from the call on.
 * - A run id is one run's in all namespaces, as it is for everything else in a process.
 * - Closed runs are forgotten after a while (`CLOSED_RUNS_REMEMBERED`), the oldest first.
 *
 * It says nothing about `append` with a guard or `deleteContext`: those are the store's.
 */
export function createProcessRunLedger(store: Pick<AgentNetworkStore, 'append'>): ProcessRunLedger {
  const {
    runs: known,
    forgetRun,
    isOpen,
    check,
  } = createInMemoryRunLedger({
    durable: false,
    now: Date.now,
    sweep: () => {},
    // Written here, before the step in memory is taken or while it can be taken back.
    append: () => {},
    // Asked about the end of a closed run, which `close` has looked at by then.
    has: () => true,
  });
  /** The runs it knows, by their id alone. */
  const places = new Map<string, Place>();
  const openings = new Map<string, Opening>();
  const closings = new Map<string, Promise<unknown>>();
  /** The ids of the events that ended closed runs, of those that were given one. */
  const ends = new Map<string, string>();
  /** The ids of closed runs, and where the next one goes. */
  const closed = {
    outermost: { ids: [] as string[], at: 0 },
    begunInOthers: { ids: [] as string[], at: 0 },
  };

  /** Forgets a run it knows. */
  const forget = (runId: string): void => {
    forgetRun((places.get(runId) as Place).key, runId);
    places.delete(runId);
    ends.delete(runId);
  };

  /** Remembers a closed run in the place of the one that was closed longest ago. */
  const remember = (runId: string): void => {
    const { kind } = places.get(runId) as Place;
    const { ids, at } = closed[kind];
    const oldest = ids[at];
    ids[at] = runId;
    closed[kind].at = (at + 1) % CLOSED_RUNS_REMEMBERED[kind];
    if (oldest !== undefined) forget(oldest);
  };

  const close: RunLedger['close'] = async (ref, end = {}) => {
    const wasOpen = isOpen(ref.key, ref.runId);
    const endId = end.event?.meta.eventId;
    if (wasOpen) {
      check(ref.key, ref);
      if (end.event) await store.append(ref.key, end.event);
      if (endId !== undefined) ends.set(ref.runId, endId);
      const opening = openings.get(ref.runId);
      // Whether its start event is stored or not: from here on the run is over.
      if (opening) opening.isStored = true;
    } else if (end.event && (ends.get(ref.runId) ?? endId) !== endId) {
      throw new RunFencedError(ref.runId);
    }
    const left = await known.close(ref, end);
    if (wasOpen) remember(ref.runId);
    return left;
  };

  const find = async (runId: string): Promise<RunRecord | undefined> => {
    const place = places.get(runId);
    return place && known.get(place.key, runId);
  };

  return {
    ...known,
    find,

    open: async (run) => {
      const { key, runId } = run;
      const place = places.get(runId);
      if (place && place.key.namespace !== key.namespace) {
        return { status: 'duplicate', run: (await find(runId)) as RunRecord };
      }
      const answer = await known.open(run);
      if (answer.status !== 'opened') return answer;
      places.set(runId, {
        key: answer.run.key,
        kind: run.parent ? 'begunInOthers' : 'outermost',
      });
      const opening = openings.get(runId) ?? { inFlight: 0, isStored: false };
      openings.set(runId, opening);
      opening.inFlight++;
      try {
        if (run.isStartStored !== false) await store.append(key, run.start);
        opening.isStored = true;
      } finally {
        // Of several calls, one that comes back late does not take away what another one got.
        if (--opening.inFlight === 0) {
          openings.delete(runId);
          if (!opening.isStored) forget(runId);
        }
      }
      return answer;
    },

    // One after the other: a second one finds the run closed, and stores nothing.
    close: async (ref, end) => {
      for (;;) {
        const closing = closings.get(ref.runId);
        if (!closing) break;
        await closing.catch(() => {});
      }
      const closing = close(ref, end);
      closings.set(ref.runId, closing);
      return closing.finally(() => closings.delete(ref.runId));
    },
  };
}
