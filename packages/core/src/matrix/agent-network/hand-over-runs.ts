import { Clock, Effect, Exit, Fiber, Option } from 'effect';
import * as Duration from 'effect/Duration';
import * as Scope from 'effect/Scope';
import type { NetworkLogger } from '../logger.js';
import type { EventPlane } from './event-plane.js';
import type { Ownership } from './ownership.js';
import { internalsOf, runStreams } from './plane-internals.js';
import type { Recovery } from './recovery.js';
import type { RunningRun, RunRegistry } from './run-registry.js';
import type { RunStarter } from './run-starter.js';

/**
 * By when each step is over, from the moment on at which the time to drain is up: whoever stops a
 * server has to know how long that takes at most. By the first one the runs are left, and their
 * traces are sent: five seconds are for an agent that does not heed its `signal` (see `leaveRun`).
 */
const LEFT_AFTER = Duration.millis(7_500);
/** Everything. The store may be slow to answer that this process has none of them any more. */
const OVER_AFTER = Duration.seconds(10);

/** What the store has at most to answer, and streams to send what they still have to. */
const GRACE = Duration.seconds(5);
/** How soon a run is found that begins while others are left. */
const LOOK_AGAIN = Duration.millis(50);
/** What the store has at most to take the report of a detached run that has just ended. */
const REPORT_GRACE = Duration.seconds(1);

/**
 * Stops an app whose runs others carry on (see `Recovery`), and leaves them those that go on after
 * the time to drain. Nothing is cancelled but what waits for its turn: that never began.
 *
 * Each run is left by itself, as soon as it is ready: one whose tool takes its time holds up no
 * other. For each of them, with the runs begun in it, the order matters. Another process begins with
 * it as soon as the ledger says that it is free: so before that none of its agents is at work here
 * any more, all that was emitted is stored, and its trace is sent. Its streams end last: whoever
 * comes back finds the run where it is by then.
 *
 * What is not ready in time is left with all that this process still has: so are those that wait here
 * to be carried on, and all of them if the ledger cannot give up one alone (`RunLedger.releaseRun`).
 */
export const handOverRuns = (app: {
  readonly registry: RunRegistry;
  readonly plane: EventPlane;
  readonly starter: RunStarter;
  readonly ownership: Ownership;
  readonly recovery: Recovery;
  readonly logger: Pick<Required<NetworkLogger>, 'warn'>;
  /** What its agents live in. */
  readonly scope: Scope.Closeable;
  /** Succeeds once the time to drain is up. */
  readonly drained: Effect.Effect<void>;
}): Effect.Effect<void> => {
  const { registry, plane, starter, ownership, recovery, logger, scope, drained } = app;
  const { handOver } = internalsOf(plane);

  /** Whether the agent begins it again that has begun it, wherever its own run goes on. */
  const isBegunAgain = ({ detachedFrom }: RunningRun): boolean =>
    detachedFrom !== undefined &&
    registry.on(plane).some(({ meta, run }) => meta.runId === detachedFrom.runId && !run.outcome());

  /**
   * Does `effect` for each run, also for those that begin meanwhile, such as the report of a detached
   * run that has ended: with `atOnce` while others are still at that. Those begun in others go with
   * these.
   */
  const forAll = (
    effect: (run: RunningRun) => Effect.Effect<unknown>,
    { atOnce = false } = {},
  ): Effect.Effect<void> => {
    const seen = new Set<string>();
    const those: Effect.Effect<void> = Effect.suspend(() => {
      const runs = registry
        .on(plane)
        .filter(({ meta, isChild }) => !isChild && !seen.has(meta.runId));
      for (const { meta } of runs) seen.add(meta.runId);
      // The end of one may have begun another.
      return each(runs, (run) => Effect.andThen(effect(run), those));
    });
    // What goes on without a run may be about to begin one.
    const later = Effect.flatMap(Effect.timeoutOption(starter.awaitIdle, LOOK_AGAIN), (idle) =>
      Option.isSome(idle) ? Effect.void : look,
    );
    const look: Effect.Effect<void> = atOnce ? all([those, later]) : Effect.andThen(those, later);
    return look;
  };

  /** Not what an agent that goes on waits for: that may still begin within the time to drain. */
  const refuseWaiting = Effect.suspend(() =>
    each(
      registry
        .on(plane)
        .filter(
          (it) => it.place?.isWaiting() && !it.isChild && !it.place.isReport && !isBegunAgain(it),
        ),
      ({ run }) => run.refuse,
    ),
  );
  const awaitRuns = Effect.andThen(
    Effect.promise(recovery.settled),
    forAll(({ run }) => run.awaitConcluded),
  );

  /** Those begun in the run `runId`, and in those. */
  const begunIn = (runId: string): RunningRun[] =>
    registry
      .on(plane)
      .filter(({ parent }) => parent?.runId === runId)
      .flatMap((child) => [child, ...begunIn(child.meta.runId)]);
  /** Those left. */
  const left = new Set<RunningRun>();
  const leave = (running: RunningRun): Effect.Effect<void> => {
    const { meta, run, place } = running;
    // Only this process knows of a report that the store does not have.
    const isOnItsWay = place?.isReport && place.isPending() && !place.isWaiting();
    return Effect.gen(function* () {
      if (isOnItsWay) yield* Effect.timeoutOption(run.awaitStored, REPORT_GRACE);
      const tree = [running, ...begunIn(meta.runId)];
      for (const each of tree) left.add(each);
      // On its own: whoever waits for the run is told, also when that takes too long.
      yield* Fiber.join(yield* Effect.forkDetach(handOver(meta)));
      yield* starter.awaitCarriedOut(meta.runId);
      const ref = place?.ref();
      if (!ref || !(yield* Effect.promise(() => ownership.leave(ref)))) return;
      for (const each of tree) runStreams(plane).leave(each.meta.runId);
    });
  };

  return Effect.gen(function* () {
    // On its own: only the store knows of a message that is on its way into a run whether that has it.
    yield* Effect.forkDetach(refuseWaiting, { startImmediately: true });
    yield* Effect.raceFirst(awaitRuns, drained);

    const startedAt = yield* Clock.currentTimeMillis;
    const until = (time: Duration.Duration, effect: Effect.Effect<unknown>) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.timeoutOption(effect, Duration.millis(startedAt + Duration.toMillis(time) - now)),
      );
    recovery.leave();
    yield* until(LEFT_AFTER, forAll(leave, { atOnce: true }));
    warnOfUnanswered(
      [...left].filter(({ run }) => !run.neverBegan()),
      logger,
    );
    // On its own: what is to be released there is released, however long that takes.
    const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void));
    yield* until(LEFT_AFTER, Fiber.await(closing));
    yield* until(OVER_AFTER, Effect.timeoutOption(Effect.promise(ownership.stop), GRACE));
    recovery.end();
    runStreams(plane).finish();
    yield* until(OVER_AFTER, Effect.timeoutOption(runStreams(plane).awaitNone, GRACE));
    yield* plane.shutdown;
  });
};

const all = (effects: ReadonlyArray<Effect.Effect<unknown>>): Effect.Effect<void> =>
  Effect.all(effects, { concurrency: 'unbounded', discard: true });
const each = <A>(
  items: readonly A[],
  effect: (item: A) => Effect.Effect<unknown>,
): Effect.Effect<void> => all(items.map(effect));

/** Says which of `runs`, those left on a plane that stops, the store may not know all of. */
export function warnOfUnanswered(
  runs: readonly RunningRun[],
  logger: Pick<Required<NetworkLogger>, 'warn'>,
): void {
  const unanswered = runs
    .filter(({ run }) => run.writing() !== undefined)
    .map(({ meta }) => meta.runId);
  if (unanswered.length === 0) return;
  logger.warn(
    '[m4trix] stopped before the store had answered: it may lack the last events of some runs',
    { runIds: unanswered },
  );
}
