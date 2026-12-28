import type { RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import type { TrackedRun } from './plane-internals.js';
import { ENDED_RUNS_REMEMBERED } from './run-records.js';

/** A run going on in this process, and the plane it goes on. */
export type RunningRun = {
  readonly plane: EventPlane;
  readonly meta: RunMeta;
  /** The run's principal; `undefined` for an anonymous run. */
  readonly principalId: string | undefined;
  readonly run: TrackedRun;
  /** True for a run begun in another one, which ends it. */
  readonly isChild: boolean;
};

/**
 * The runs of one network going on in this process, on whichever of its planes (an app's, an
 * exposed request's). It is how a call that only knows a run id finds the run: a stop request, the
 * reply to an `ask`, an event published into a run, a client that comes back. And it knows which
 * ids are taken.
 */
export type RunRegistry = {
  /** Adds a run (its plane does, once it has an owner); call what it returns when the run is over. */
  readonly add: (run: RunningRun) => () => void;
  /**
   * The run `runId` of `principalId`, also when it is just ending (it has an outcome, but its
   * run-end event is not stored yet).
   */
  readonly find: (runId: string, principalId: string | undefined) => RunningRun | undefined;
  /** The runs on `plane`, those just ending included. */
  readonly on: (plane: EventPlane) => readonly RunningRun[];
  /**
   * True for the id of a run that goes on, or of one of those that ended last, whoever it belongs
   * to: no other run gets it.
   */
  readonly isUsed: (runId: string) => boolean;
  /** How many runs are in it, those just ending included. */
  readonly size: () => number;
};

export function createRunRegistry(): RunRegistry {
  const runs = new Map<string, RunningRun>();
  const ended = new Set<string>();
  return {
    add: (running) => {
      const { runId } = running.meta;
      runs.set(runId, running);
      return () => {
        if (runs.get(runId) !== running) return;
        runs.delete(runId);
        ended.add(runId);
        if (ended.size > ENDED_RUNS_REMEMBERED) {
          for (const oldest of ended) {
            ended.delete(oldest);
            break;
          }
        }
      };
    },
    find: (runId, principalId) => {
      const running = runs.get(runId);
      return running?.principalId === principalId ? running : undefined;
    },
    on: (plane) => [...runs.values()].filter((run) => run.plane === plane),
    isUsed: (runId) => runs.has(runId) || ended.has(runId),
    size: () => runs.size,
  };
}
