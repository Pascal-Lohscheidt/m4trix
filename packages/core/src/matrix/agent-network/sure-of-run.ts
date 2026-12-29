import { Deferred, Effect } from 'effect';
import { takesLastWords } from './last-words.js';
import type { RunRecord } from './run-records.js';

/**
 * Whether this process has the run for sure. A process may have stood still for longer than its lease,
 * and nothing tells it: another one has the run by then, and does all that this one was about to do.
 * What is written to the store is refused then. Ask this before what goes elsewhere, and must not
 * happen twice. `false` also for a run that is over, or comes to its end before it is known.
 */
export function isSureOf(run: RunRecord): boolean | Promise<boolean> {
  if (run.outcome && !takesLastWords(run)) return false;
  const isHeld = run.place?.isHeld() ?? true;
  // Those of a run that was cancelled: its end does not wait for anything else.
  if (isHeld === true || run.outcome) return isHeld;
  const ended = Effect.as(Deferred.await(run.ended), false);
  return Effect.runPromise(
    Effect.raceFirst(
      Effect.promise(() => isHeld),
      ended,
    ),
  );
}
