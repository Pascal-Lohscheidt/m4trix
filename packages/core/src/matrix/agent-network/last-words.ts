import { Deferred, Effect, Exit } from 'effect';
import type * as Duration from 'effect/Duration';
import type { Envelope } from './envelope.js';
import type { RunRecord } from './run-records.js';

/**
 * Last words: the durable events that agents emit after their run was cancelled, until they return.
 * They are stored and streamed before the end of the run, and nothing comes of them: no agent gets
 * them, and they answer nobody.
 *
 * The end of the run waits for an agent only when it may have some, which is when it can know of the
 * stop: it has read its `signal`, a tool it waits for has, or an `ask`, `run` or `start` of it is
 * open and rejects. A run whose agents know nothing ends at once, although they go on.
 */

export type LastWords = {
  /** Whether agents that are still at work may emit more. What they have emitted is published. */
  isOpen: boolean;
  /** Whether there were any. */
  wereSaid: boolean;
};

/* ─── Of a run ─── */

/** To be called when the run has its outcome. Only one that was cancelled takes last words. */
export function openLastWords(run: RunRecord): void {
  if (run.outcome?.status === 'cancelled') run.lastWords = { isOpen: true, wereSaid: false };
}

/** To be called when nobody is at work any more, or their time is up: it takes no more of them. */
export function closeLastWords(run: RunRecord): void {
  if (run.lastWords) run.lastWords.isOpen = false;
}

/** Succeeds once those that were said are published. After `timeout` the others are left out. */
export const lastWordsPublished = (
  run: RunRecord,
  enqueue: (effect: Effect.Effect<void>) => boolean,
  timeout: Duration.Input,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const { lastWords } = run;
    // When nothing of the agents is on its way, nothing else that is slow holds up the end.
    if (!lastWords || (!lastWords.wereSaid && run.unstored.size === 0)) return Effect.void;
    const published = Deferred.makeUnsafe<void>();
    // It is in the queue behind them. Whoever drops the queue settles it, too.
    const done = (): void => {
      run.unstored.delete(done);
      Deferred.doneUnsafe(published, Exit.void);
    };
    run.unstored.add(done);
    if (!enqueue(Effect.sync(done))) done();
    return Effect.asVoid(Effect.timeoutOption(Deferred.await(published), timeout));
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        run.lastWords = undefined;
      }),
    ),
  );

const said = new WeakSet<Envelope>();

/** To be called for each one before it is published. */
export function markLastWord(lastWords: LastWords, envelope: Envelope): void {
  lastWords.wereSaid = true;
  said.add(envelope);
}

/** Whether an event was emitted after its run was cancelled. Then it is the answer to nothing. */
export const isLastWord = (envelope: Envelope): boolean => said.has(envelope);

/* ─── Of an invocation ─── */

/** The logic of an agent, or one attempt of a tool call. */
type Worker = { readonly isOver: () => boolean };

/** What those at work in an invocation say of themselves. */
type Workers = {
  /** From now on `worker` knows when the run is cancelled. */
  readonly heeds: (worker: Worker) => void;
  /** `worker` is over. */
  readonly left: (worker: Worker) => void;
};

/** By the signal of the invocation: it is all that agents and tools know of the run. */
const workers = new WeakMap<AbortSignal, Workers>();

/** Those at work in the invocation that `signal` stops. `undefined` outside a network. */
export const workersOf = (signal: AbortSignal): Workers | undefined => workers.get(signal);

/**
 * Follows the invocation that `signal` stops, and succeeds once it has no more last words: its
 * `logic` is over, or nobody at work in it knows of the stop. When a tool ends that knew of it, the
 * logic that waited for it knows as well.
 */
export function finishOf(signal: AbortSignal, logic: Worker): Effect.Effect<void> {
  const heeding = new Set<Worker>();
  const waiting = new Set<() => void>();
  const isFinished = (): boolean => logic.isOver() || heeding.size === 0;
  workers.set(signal, {
    heeds: (worker) => {
      if (!worker.isOver()) heeding.add(worker);
    },
    left: (worker) => {
      if (heeding.delete(worker) && signal.aborted) heeding.add(logic);
      if (!isFinished()) return;
      for (const goOn of waiting) goOn();
      waiting.clear();
    },
  });
  return Effect.callback<void>((resume) => {
    if (isFinished()) return resume(Effect.void);
    const goOn = (): void => resume(Effect.void);
    waiting.add(goOn);
    return Effect.sync(() => waiting.delete(goOn));
  });
}
