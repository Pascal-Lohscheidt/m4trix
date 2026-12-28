import { Cause, Effect, Exit } from 'effect';
import type { CallScope } from '../call-scope.js';
import { AgentAbortedError } from './run-lifecycle.js';
import type { RunRecord } from './run-records.js';

/** What an invocation waits for with `ask`, `run` and `start`. */
export type OpenCalls = {
  /**
   * What `work` comes to, for a call made in `scope`. Once that is told to stop, the call settles in
   * one way only: a macrotask later it rejects, if what it was made in still goes on by then. Logic
   * that passes its `signal` on has ended by then. What it began before, to wait for it afterwards
   * (`const texts = Promise.all(…)`), it does not wait for any more: a rejection that nobody
   * handles would end the process.
   */
  readonly settle: <A>(work: Effect.Effect<A, unknown>, scope: CallScope) => Promise<A>;
  /** Succeeds once those that are left open were told, so that `finally` blocks begin to run. */
  readonly told: Effect.Effect<void>;
};

/** The open calls of an invocation in `run`; `signal` aborts when that ends. */
export function createOpenCalls(run: RunRecord, signal: AbortSignal): OpenCalls {
  const telling = new Set<Promise<void>>();
  const hasEnded = (): boolean => run.outcome !== undefined || signal.aborted;
  return {
    settle: (work, scope) =>
      new Promise((resolve, reject) => {
        /** Leaves the call to `stop`, which comes for sure once the run has ended. */
        const isStopping = (): boolean => scope.isStopped() || hasEnded();
        const fiber = Effect.runFork(work);
        let stopListening = (): void => {};
        const stop = (): void => {
          // The call rejects, so who waits for it knows.
          scope.heed();
          const told = new Promise<void>((done) => {
            setTimeout(() => {
              if (!scope.isOver()) {
                reject(
                  hasEnded()
                    ? new AgentAbortedError(run.outcome?.status ?? 'cancelled')
                    : scope.reason(),
                );
              }
              telling.delete(told);
              done();
            }, 0);
          });
          telling.add(told);
          fiber.interruptUnsafe();
        };
        if (scope.isStopped()) stop();
        else stopListening = scope.onStop(stop);
        fiber.addObserver((exit) => {
          if (isStopping()) return;
          stopListening();
          if (Exit.isSuccess(exit)) resolve(exit.value);
          else reject(Cause.squash(exit.cause));
        });
      }),
    told: Effect.asVoid(Effect.promise(() => Promise.all(telling))),
  };
}
