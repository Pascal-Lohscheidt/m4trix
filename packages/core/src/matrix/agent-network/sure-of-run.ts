import { Deferred, Effect } from 'effect';
import { takesLastWords } from './last-words.js';
import type { RunRecord } from './run-records.js';

/**
 * Whether this process has the run for sure. A process may have stood still for longer than its lease,
 * and nothing tells it: another one has the run by then, and does all that this one was about to do.
 * What is written to the store is refused then. Ask this before what goes elsewhere, and must not
 * happen twice. `false` also for a run that is over, or comes to its end before it is known.
 *
 * `isEnding`: whether it is for a tool that comes to its end here although the run is handed over (see
 * `kept-calls.ts`). Until all of them have, no other process gets the run.
 */
export function isSureOf(
  run: RunRecord,
  isEnding: () => boolean = () => false,
): boolean | Promise<boolean> {
  const isOver = (): boolean => run.outcome !== undefined && !takesLastWords(run) && !isEnding();
  if (isOver()) return false;
  const isHeld = run.place?.isHeld() ?? true;
  if (isHeld === true) return true;
  const known = Effect.promise(async () => (await isHeld) && !isOver());
  // Those of a run that was cancelled: its end does not wait for anything else.
  if (run.outcome && !isEnding()) return Effect.runPromise(known);
  const ended = Effect.flatMap(Deferred.await(run.ended), () =>
    Effect.as(isEnding() ? Deferred.await(run.concluded) : Effect.void, false),
  );
  return Effect.runPromise(Effect.raceFirst(known, ended));
}
