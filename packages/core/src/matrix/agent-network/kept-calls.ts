import type { InvocationLink } from '../invocation-link.js';
import { untilNoted } from './handover.js';
import { AgentAbortedError } from './run-lifecycle.js';
import type { CalledNote } from './run-notes.js';
import type { RunRecord } from './run-records.js';

/**
 * The calls of tools that are at work in an invocation which says itself what came of them, as that of
 * a loop agent does. When the run is handed over, such a call may come to its end here. Nothing is
 * said in the run any more then, so its result is noted, and the next process says it.
 *
 * That holds only when the tool got all that it wanted. After the hand-over its `ask`, `run`, `start`
 * and any step of `once` that it has not begun reject, and what it emits is dropped. A tool may take
 * that for an answer ("could not reach the shop"), which is not what would have come of it.
 */
export type KeptCalls = {
  readonly keep: InvocationLink['keepCall'];
  readonly keptOf: InvocationLink['keptCall'];
  /** Whether a call goes on here for now, although its run was handed over. */
  readonly isEnding: (toolCallId: string | undefined) => boolean;
  /** To be called when something that a call wanted has come to nothing. */
  readonly cut: (toolCallId: string | undefined) => void;
};

export function createKeptCalls(
  run: RunRecord,
  of: {
    /** What earlier processes have noted of a call. */
    readonly before: (toolCallId: string) => readonly CalledNote[];
    /** Resolves once the `n`-th note of a call is stored, or the run is over here. */
    readonly note: (toolCallId: string, n: number, note: CalledNote) => Promise<void>;
    /** Resolves when it is known of all that the invocation has done by now whether it came to nothing. */
    readonly settled: () => Promise<unknown>;
  },
): KeptCalls {
  const calls = new Map<string | undefined, { isCut: boolean }>();
  const keep: KeptCalls['keep'] = async (toolCallId, { ready, work, say }) => {
    if (ready) await ready;
    const before = of.before(toolCallId);
    let n = before.length;
    const note = (one: CalledNote): Promise<void> => of.note(toolCallId, n++, one);
    if (before[n - 1]?.state === 'waits') {
      // That still holds.
      if (run.isHandedOver) return;
      await note({ state: 'begun' });
      // It is not sure that the next process would know.
      if (run.outcome && !run.isHandedOver) throw new AgentAbortedError(run.outcome.status);
    }
    if (run.isHandedOver) return note({ state: 'waits' });
    const call = { isCut: false };
    calls.set(toolCallId, call);
    try {
      const result = await work();
      if (!run.isHandedOver) return say(result);
      await of.settled();
      if (!call.isCut) await note({ state: 'over', result });
    } finally {
      calls.delete(toolCallId);
    }
  };
  return {
    keep: (...call) => untilNoted(run, keep(...call)),
    keptOf: (toolCallId) => {
      const [last] = of.before(toolCallId).slice(-1);
      return last?.state === 'begun' ? undefined : last;
    },
    isEnding: (toolCallId) => run.isHandedOver && !run.isLost && calls.has(toolCallId),
    cut: (toolCallId) => {
      const call = calls.get(toolCallId);
      if (call) call.isCut = true;
    },
  };
}
