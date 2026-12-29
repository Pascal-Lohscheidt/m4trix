import { Deferred, Effect } from 'effect';
import { takesLastWords } from './last-words.js';
import type { RunRecord } from './run-records.js';

/**
 * Whether this process has the run for sure. A process may have stood still for longer than its lease,
 * and nothing tells it: another one has the run by then, and does all that this one was about to do.
 * What is written to the store is refused then. Ask this before what goes elsewhere, and must not
 * happen twice. `false` also for a run that is over, or comes to its end before it is known.
 *
 * `false` as well for one that is handed over, also for a tool that comes to its end here (see
 * `kept-calls.ts`): the next process does not wait for long, and would do the same again.
 */
export function isSureOf(run: RunRecord): boolean | Promise<boolean> {
  const isOver = (): boolean =>
    run.isHandedOver || (run.outcome !== undefined && !takesLastWords(run));
  if (isOver()) return false;
  const isHeld = run.place?.isHeld() ?? true;
  if (isHeld === true) return true;
  const known = Effect.promise(async () => (await isHeld) && !isOver());
  // Those of a run that was cancelled: its end does not wait for anything else.
  if (run.outcome) return Effect.runPromise(known);
  const ended = Effect.as(Deferred.await(run.ended), false);
  return Effect.runPromise(Effect.raceFirst(known, ended));
}
