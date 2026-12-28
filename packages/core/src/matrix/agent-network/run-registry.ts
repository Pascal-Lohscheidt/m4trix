import type { RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import type { TrackedRun } from './plane-internals.js';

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
 * reply to an `ask`, an event published into a run.
 */
export type RunRegistry = {
  /** Adds a run (its plane does, once it has an owner); call what it returns when the run is over. */
  readonly add: (run: RunningRun) => () => void;
  /**
   * The runs `runId` of `principalId` that have not ended, oldest first. Usually one: a plane knows
   * a run id once, but requests with a plane each may use the same one.
   */
  readonly find: (runId: string, principalId: string | undefined) => readonly RunningRun[];
  /** The runs on `plane`, those just ending (their run-end event is not stored yet) included. */
  readonly on: (plane: EventPlane) => readonly RunningRun[];
  /** True while a run `runId` goes on, whoever it belongs to. */
  readonly has: (runId: string) => boolean;
  /** How many runs are in it, those just ending included. */
  readonly size: () => number;
};

export function createRunRegistry(): RunRegistry {
  const runs = new Map<string, Set<RunningRun>>();
  const goingOn = (runId: string): RunningRun[] =>
    [...(runs.get(runId) ?? [])].filter(({ run }) => !run.outcome());
  return {
    add: (running) => {
      const { runId } = running.meta;
      const entry = { ...running };
      const entries = runs.get(runId) ?? new Set();
      runs.set(runId, entries.add(entry));
      return () => {
        entries.delete(entry);
        if (entries.size === 0 && runs.get(runId) === entries) runs.delete(runId);
      };
    },
    find: (runId, principalId) => goingOn(runId).filter((run) => run.principalId === principalId),
    on: (plane) =>
      [...runs.values()].flatMap((entries) => [...entries]).filter((run) => run.plane === plane),
    has: (runId) => goingOn(runId).length > 0,
    size: () => [...runs.values()].reduce((n, entries) => n + entries.size, 0),
  };
}
