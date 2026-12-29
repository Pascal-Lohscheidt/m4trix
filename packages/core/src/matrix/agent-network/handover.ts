import { Deferred, Effect } from 'effect';
import * as Duration from 'effect/Duration';
import { lastWordsPublished } from './last-words.js';
import { NetworkStoppedError } from './run-errors.js';
import type { RunRecord } from './run-records.js';
import type { RunElsewhere } from './runs-elsewhere.js';

/**
 * Handing over: an app that is stopped leaves the runs that go on to another process, which carries
 * them on at once. For that one it is like a crash (see `recovery.ts`), but this process chooses the
 * moment, and brings to an end what it has begun:
 *
 * 1. Every run of a tree `isHandedOver`. Its agents' signals abort, and from now on nothing they emit
 *    is taken, and no step of `ctx.once` begins: it would not have the time that it needs.
 * 2. What they emitted before is stored, with the notes of what they are done with. A step that has
 *    begun comes to its end and is noted, and so does a tool that needs no more (see
 *    `kept-calls.ts`). What agents have reported of their usage that are still at work is noted last.
 * 3. Then the run `isLost`: over here, without a word of it. The ledger still has it as one of this
 *    process, until its trace is sent as well and the tree is given up (see `handOverRuns`).
 *
 * What is not noted by then the other process does again.
 */

/** How long the store has at most to note what the agents of a run have used. */
const SPENT_TIMEOUT = Duration.seconds(1);

/** The signals of its agents abort with this. `undefined` for a run that does not go on elsewhere. */
export const reasonToLeave = ({ isHandedOver, runId }: RunRecord): Error | undefined =>
  isHandedOver ? new NetworkStoppedError(runId) : undefined;

/** Whether nothing here can say how the run ends, although it is over here. */
export const goesOnElsewhere = ({ isLost, isHandedOver }: RunRecord): boolean =>
  isLost || isHandedOver;

/**
 * Whether the run is over here only because the app stops: when the store has it after all, it goes on
 * elsewhere, also one that was refused as it waited.
 */
export const isLeftByStop = ({ isHandedOver, isLeftInLine, outcome }: RunRecord): boolean =>
  isHandedOver ||
  isLeftInLine ||
  (outcome?.status === 'cancelled' && outcome.payload.reason === 'shutdown');

/** Whether what is noted of the run is still of use: it goes on, here or elsewhere. */
export const isNotable = ({ outcome, isHandedOver, isLost }: RunRecord): boolean =>
  outcome === undefined || (isHandedOver && !isLost);

/** `work`, for which the run waits when it is handed over. */
export function untilNoted<A>(run: RunRecord, work: Promise<A>): Promise<A> {
  const done = (): void => {
    run.noting.delete(settled);
  };
  const settled: Promise<unknown> = work.then(done, done);
  run.noting.add(settled);
  return work;
}

/** Succeeds once all is noted, also what comes to that meanwhile. */
const allNoted = (run: RunRecord): Effect.Effect<void> =>
  Effect.promise(async () => {
    // What the last thing in the queue has begun counts as well.
    do await Promise.all([...run.noting]);
    while (run.noting.size > 0);
  });

/**
 * Brings to an end what goes on in the run, or gives up on that after `timeout`: its invocations
 * (`returned`), and what they have emitted and noted. From then on the run `isLost`.
 */
export const leaveRun = (
  run: RunRecord,
  {
    returned,
    enqueue,
    noteSpent,
    timeout,
  }: {
    readonly returned: Effect.Effect<unknown>;
    readonly enqueue: (effect: Effect.Effect<void>) => boolean;
    /** Notes what its agents have used and have not noted themselves. */
    readonly noteSpent: Effect.Effect<void>;
    readonly timeout: Duration.Input;
  },
): Effect.Effect<void> =>
  returned.pipe(
    Effect.andThen(lastWordsPublished(run, enqueue, timeout)),
    Effect.andThen(allNoted(run)),
    Effect.andThen(Effect.promise(() => run.writes)),
    Effect.timeoutOption(timeout),
    // Last, as they may report until then. Also for an agent that does not heed its `signal`.
    Effect.andThen(Effect.timeoutOption(noteSpent, SPENT_TIMEOUT)),
    Effect.andThen(
      Effect.sync(() => {
        run.isCut = true;
        run.isLost = true;
        run.noting.clear();
      }),
    ),
  );

/** Succeeds once the logic of an agent is over in a run that is handed over, or was left without. */
export const returnedInTime = (
  run: RunRecord,
  invocation: Promise<unknown> | undefined,
): Effect.Effect<void> => {
  const nothing = (): void => {};
  return Effect.raceFirst(
    Effect.promise(async () => invocation?.then(nothing, nothing)),
    Deferred.await(run.concluded),
  );
};

/**
 * `elsewhere`, a run that this process hands over, for who still follows it here: they are sent to the
 * other one. It can still be stopped from here, and what it waits for be sent to it.
 */
export const handedOver = (elsewhere: RunElsewhere): RunElsewhere => ({
  ...elsewhere,
  outcome: () => Promise.reject(new NetworkStoppedError(elsewhere.meta.runId)),
  follow: () => ({ resume: () => {}, pause: () => {}, finish: async () => {}, stop: () => {} }),
});
