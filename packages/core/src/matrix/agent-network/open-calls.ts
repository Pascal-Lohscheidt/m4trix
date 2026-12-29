import { Cause, Effect, Exit } from 'effect';
import type { CallScope } from '../call-scope.js';
import type { TracedToolCall } from '../tracing/network-tracer.js';
import type { KeptCalls } from './kept-calls.js';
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
   *
   * What `isDone` says cannot be undone: from then on the call says what `work` comes to, told to
   * stop or not. `by`: the call of the tool that waits for it.
   */
  readonly settle: <A>(
    work: Effect.Effect<A, unknown>,
    scope: CallScope,
    by?: Pick<TracedToolCall, 'toolCallId'>,
    isDone?: () => boolean,
  ) => Promise<A>;
  /** Succeeds once those that are left open were told, so that `finally` blocks begin to run. */
  readonly told: Effect.Effect<void>;
};

/** The open calls of an invocation in `run`, and those of its tools; `signal` aborts when that ends. */
export function createOpenCalls(
  run: RunRecord,
  signal: AbortSignal,
  calls: Pick<KeptCalls, 'isEnding' | 'cut'>,
): OpenCalls {
  const telling = new Set<Promise<void>>();
  const hasEnded = (): boolean => run.outcome !== undefined || signal.aborted;
  /** A run that goes on elsewhere is not over, and nobody has cancelled it. */
  const whyEnded = (): unknown =>
    run.isHandedOver && signal.aborted
      ? signal.reason
      : new AgentAbortedError(run.outcome?.status ?? 'cancelled');
  return {
    settle: (work, scope, by, isDone = () => false) =>
      new Promise((resolve, reject) => {
        /** Leaves the call to `stop`, which comes for sure once the run has ended. */
        const isStopping = (): boolean => (scope.isStopped() || hasEnded()) && !isDone();
        const fiber = Effect.runFork(work);
        let stopListening = (): void => {};
        const stop = (): void => {
          // The call settles, so who waits for it knows.
          scope.heed();
          if (isDone()) return;
          const told = new Promise<void>((done) => {
            setTimeout(() => {
              // The logic does not wait for a tool that comes to its end here.
              if (!scope.isOver() || calls.isEnding(by?.toolCallId)) {
                calls.cut(by?.toolCallId);
                reject(hasEnded() ? whyEnded() : scope.reason());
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
          else if (!isDone() || !scope.isOver()) reject(Cause.squash(exit.cause));
        });
      }),
    told: Effect.asVoid(Effect.promise(() => Promise.all(telling))),
  };
}
