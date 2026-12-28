import { Clock, Deferred, Effect } from 'effect';
import * as Duration from 'effect/Duration';
import {
  DEFAULT_RUN_IDLE_TIMEOUT,
  DEFAULT_RUN_MAX_DURATION,
  type RunOutcome,
  RunTimeoutError,
  serializeError,
} from './run-lifecycle.js';
import type { RunTimeouts } from './run-options.js';
import type { RunRecord } from './run-records.js';

type Supervision = {
  readonly run: RunRecord;
  readonly timeouts: RunTimeouts;
  /** Names of the events that end it. */
  readonly awaited: readonly string[];
  /** Called whenever nothing is going on in it any more: something may have waited for that. */
  readonly onQuiet: () => void;
  /** Ends it; with `ifQuiet` only if nothing is going on in it at that very moment. */
  readonly end: (
    outcome: RunOutcome,
    options?: { readonly ifQuiet: boolean },
  ) => Effect.Effect<unknown>;
};

/**
 * Ends a run in which nothing is left to do, or that takes longer than it may. Nothing left to do
 * is nothing that counts (see `RunRecord.pending`), and stays so for as long as the run is open for
 * events from outside. One that waits for an event to end it has failed then, any other is
 * complete. So is one that a report has begun, and at once: nobody waits for what comes of it, but
 * others may wait for its place. Completes once the run has ended, however it ended.
 */
export const superviseRun = (supervision: Supervision): Effect.Effect<void> => {
  const { run, timeouts, awaited, onQuiet, end } = supervision;
  const isAwaiting = awaited.length > 0;
  const idleMillis = Duration.toMillis(
    timeouts.idleTimeout ?? (isAwaiting ? DEFAULT_RUN_IDLE_TIMEOUT : 0),
  );
  run.endsWhenQuiet = idleMillis === 0;
  const maxMillis = Duration.toMillis(timeouts.maxDuration ?? DEFAULT_RUN_MAX_DURATION);

  const endWhenQuiet = Effect.gen(function* () {
    while (!run.outcome) {
      while (run.quiet) {
        yield* Deferred.await(run.quiet);
        // Who waited for the last thing to be done goes on first, and may begin another.
        yield* Effect.yieldNow;
      }
      onQuiet();
      if (run.quiet) continue;
      const { isForReports } = run;
      if (idleMillis > 0 && !isForReports) {
        const stirred = Deferred.makeUnsafe<void>();
        run.stirred = stirred;
        const isStillQuiet = yield* Effect.raceFirst(
          Effect.as(sleep(idleMillis), true),
          Effect.as(Deferred.await(stirred), false),
        );
        if (!isStillQuiet) continue;
      }
      yield* end(
        isAwaiting && !isForReports
          ? timedOut(new RunTimeoutError('idle-timeout', idleMillis, awaited))
          : { status: 'completed', payload: { reason: 'settled' } },
        { ifQuiet: true },
      );
    }
  });
  const endWhenTimeIsUp = Effect.gen(function* () {
    yield* sleep(maxMillis);
    // The time it waited for its place in the conversation does not count.
    for (;;) {
      if (run.waiting) {
        yield* Deferred.await(run.waiting);
        continue;
      }
      const now = yield* Clock.currentTimeMillis;
      const left = (run.waitedUntil ?? Number.NEGATIVE_INFINITY) + maxMillis - now;
      if (left <= 0) break;
      yield* sleep(left);
    }
    // The error is made when it is needed: hardly any run takes that long, and its stack costs time.
    yield* end(timedOut(new RunTimeoutError('max-duration', maxMillis)));
  });
  return Effect.raceAll([Deferred.await(run.ended), endWhenQuiet, endWhenTimeIsUp]).pipe(
    Effect.asVoid,
  );
};

const timedOut = (error: RunTimeoutError): RunOutcome => ({
  status: 'failed',
  error,
  payload: { error: { ...serializeError(error), kind: error.kind } },
});

/**
 * Sleeps, for `Infinity` without end: and keeps the process alive meanwhile, as a network that waits
 * for events should (`Effect.never` lets a process with nothing else to do exit).
 */
const sleep = (millis: number): Effect.Effect<void> =>
  Number.isFinite(millis)
    ? Effect.sleep(Duration.millis(millis))
    : Effect.callback(() => {
        const timer = setInterval(() => {}, 2 ** 31 - 1);
        return Effect.sync(() => clearInterval(timer));
      });
