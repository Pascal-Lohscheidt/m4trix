import { Deferred, Effect } from 'effect';
import type { RunRecord } from './run-records.js';

/**
 * Whether this process has the run for sure. A process may have stood still for longer than its lease,
 * and nothing tells it: another one has the run by then, and does all that this one was about to do.
 * What is written to the store is refused then. Ask this before what goes elsewhere, and must not
 * happen twice. `false` also when the run comes to its end before it is known.
 */
export function isSureOf(run: RunRecord): true | Promise<boolean> {
  const isHeld = run.place?.isHeld() ?? true;
  // Of a run that is over it still has the last words.
  if (isHeld === true || run.outcome) return isHeld;
  const ended = Effect.as(Deferred.await(run.ended), false);
  return Effect.runPromise(
    Effect.raceFirst(
      Effect.promise(() => isHeld),
      ended,
    ),
  );
}
