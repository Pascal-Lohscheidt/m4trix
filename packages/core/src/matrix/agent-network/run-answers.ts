import { Deferred, Effect, Exit } from 'effect';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { isLastWord } from './last-words.js';
import { internalsOf, type TrackedRun } from './plane-internals.js';
import { type AwaitedEvents, type AwaitedResult, awaitedNames, awaitedResult } from './replies.js';
import { RunEndedError } from './run-errors.js';
import { createHandleReader, outcomeOf } from './run-handle.js';
import type { RunOutcome } from './run-lifecycle.js';
import { type Recording, type RecordOptions, recordElsewhere } from './run-log.js';
import type { RunElsewhere } from './runs-elsewhere.js';
import type { Steerer } from './steering.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/**
 * The answer that `app.run` and `ctx.run` wait for: the first event `until` of the run they start,
 * or of the one that takes their event (see `Steerer`), in whichever process that is.
 */

/** A run that has taken the event of a start, as who waits for an answer to that needs it. */
export type AnsweringRun = {
  readonly meta: RunMeta;
  readonly plane: EventPlane;
  /** The `eventId` of the event. */
  readonly startId: string;
  readonly outcome: () => Promise<RunOutcome>;
  /** Records the events of the run, from that one on. */
  readonly record: (options: RecordOptions) => Recording;
};

/** What a start has begun, or found, before anything has happened in it. */
export type AwaitedRun = {
  readonly meta: RunMeta;
  /** `undefined` when it is not in this process. */
  readonly run?: TrackedRun | undefined;
  /** The event it was to run `until`, once that came. */
  readonly answer: () => Envelope | undefined;
  /** Resolves with how it ends, wherever that is. */
  readonly outcome: () => Promise<RunOutcome>;
  /** Its answer when it has `ended` in another process, where nobody here could hear it. */
  readonly storedAnswer: (ended: RunOutcome, signal?: AbortSignal) => Promise<Envelope | undefined>;
  /**
   * The run that has taken the event of an earlier start with the same `idempotencyKey`, once it is
   * known whether this is about such a one.
   */
  readonly taker: () => Promise<AnsweringRun | undefined>;
};

/** The run of another process that has taken the event which `run` was to begin with, if any did. */
export async function findTaker(
  plane: EventPlane,
  run: TrackedRun,
  principal: { readonly principalId?: string },
): Promise<AnsweringRun | undefined> {
  await Effect.runPromise(run.awaitConcluded);
  const elsewhere = run.elsewhere();
  if (elsewhere?.takenId === undefined) return undefined;
  const { meta, outcome, takenId: startId } = elsewhere;
  const record = (options: RecordOptions): Recording =>
    recordElsewhere(plane, elsewhere, { ...meta, ...principal }, options);
  return { meta, plane, startId, outcome, record };
}

/** The first event `until`, or how the run `runId` has ended without. */
type Answered = {
  readonly runId: string;
  readonly answered?: Envelope | undefined;
  readonly ended?: RunOutcome | undefined;
};

/**
 * The answer of a run started to wait for `until`. Throws `RunEndedError` when it gave none, and why
 * it was refused when there is no such run. To be called before anything has happened in it.
 *
 * When another run takes the event, it is the first one that comes in there after that. It does not
 * end that run, and neither does `signal`: that only ends the waiting.
 */
export async function answerOf<TUntil extends AwaitedEvents>(
  { meta, run, outcome, answer, storedAnswer, taker }: AwaitedRun,
  until: TUntil,
  caller: string,
  signal?: AbortSignal,
): Promise<AwaitedResult<TUntil>> {
  const names = awaitedNames(until, caller);
  const taken = run?.steerer && awaitAnswerOfTaker(run.steerer, until, names, signal);
  if (run) await Effect.runPromise(run.accepted);
  const itsOwn = async (): Promise<Answered> => {
    // From now on: who hears why it failed need not read that in the log.
    run?.askers.asked();
    const earlier = await taker();
    if (earlier) return awaitRecordedAnswer(earlier, until, names, signal);
    const ended = await outcome();
    return { runId: meta.runId, ended, answered: answer() ?? (await storedAnswer(ended, signal)) };
  };
  const { runId, answered, ended } = (await taken) ?? (await itsOwn());
  if (!answered) throw new RunEndedError(runId, ended as RunOutcome, names);
  return awaitedResult(until, answered) as AwaitedResult<TUntil>;
}

/**
 * Says that somebody waits for the answer to the event of `steerer`: the first event `names` after it
 * in the run that takes it, which `onAnswer` gets. Nobody waits any more once that returns `true`, or
 * when what this returns is called.
 */
export function listenForAnswer(
  steerer: Steerer,
  names: ReadonlySet<string>,
  onAnswer: (answer: Envelope) => boolean,
): () => void {
  const startId = steerer.event.meta.eventId as string;
  let stop = (): void => {};
  steerer.answeredBy = names;
  steerer.onMove(({ run }) => {
    const stopWaiting = run.awaitAnswer(steerer);
    let isOn = false;
    const stopListening = run.listen((envelope) => {
      const isAnswer = isOn && names.has(envelope.name) && !isLastWord(envelope);
      if (isAnswer && onAnswer(envelope)) stop();
      isOn ||= envelope.meta.eventId === startId;
    });
    stop = () => {
      stopListening();
      stopWaiting();
    };
    return (isStored) => {
      if (!isStored) stop();
    };
  });
  return () => stop();
}

/** What the run that takes the event answers, or how it ends without. `undefined`: none takes it. */
async function awaitAnswerOfTaker(
  steerer: Steerer,
  until: AwaitedEvents,
  names: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<Answered | undefined> {
  const isAnswered = Deferred.makeUnsafe<void>();
  const startId = steerer.event.meta.eventId as string;
  let answered: Envelope | undefined;
  steerer.onMove(({ plane }) => {
    internalsOf(plane).expectEvents(until);
    return () => {};
  });
  const stop = listenForAnswer(steerer, names, (envelope) => {
    answered ??= envelope;
    Deferred.doneUnsafe(isAnswered, Exit.void);
    return false;
  });
  const taker = await Effect.runPromise(steerer.taken);
  if (!taker) return undefined;
  const { run, meta, plane } = taker;
  try {
    const ended = await Effect.runPromise(
      Effect.raceFirst(
        Effect.as(Deferred.await(isAnswered), undefined),
        Effect.promise(() => outcomeOf(run)),
      ),
      signal && { signal },
    );
    const elsewhere = ended && run.elsewhere();
    answered ??=
      elsewhere && (await findStoredAnswer(elsewhere, { plane, ended, until, startId, signal }));
    return { runId: meta.runId, ended: ended ?? run.outcome(), answered };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    stop();
  }
}

/** The same for a run that had taken the event before anybody here asked. */
async function awaitRecordedAnswer(
  { meta: { runId }, plane, startId, outcome, record }: AnsweringRun,
  until: AwaitedEvents,
  names: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<Answered> {
  const isAnswer = (envelope: Envelope): boolean =>
    names.has(envelope.name) && envelope.meta.eventId !== startId && !isLastWord(envelope);
  const { log, stop } = record({
    children: false,
    accepts: isAnswer,
    fromStore: readerOf(plane, until),
  });
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  try {
    for await (const answered of log.read(isAnswer)) return { runId, answered };
    signal?.throwIfAborted();
    return { runId, ended: await outcome() };
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
  }
}

/** Reads events that the store has as `plane` has them, those `until` even if it does not know them. */
const readerOf = (
  plane: EventPlane,
  until: AwaitedEvents,
): ReturnType<typeof createHandleReader> => {
  const read = createHandleReader(plane);
  const defs = new Map([until].flat().map((def) => [def.name, def]));
  return (event) => read(event, defs.get(event.name));
};

/**
 * The first event `until` that the store has of a run after the event `startId`: its answer, when it
 * has `ended` and nobody here could hear that.
 */
export async function findStoredAnswer(
  run: RunElsewhere,
  of: {
    readonly plane: EventPlane;
    readonly ended: RunOutcome;
    readonly until: AwaitedEvents;
    readonly startId: string;
    /** Nobody waits for it any more. */
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Envelope | undefined> {
  const { plane, ended, until, startId, signal } = of;
  // What it emitted while it was cancelled answers nobody.
  if (ended.status === 'cancelled') return undefined;
  const names = awaitedNames(until, 'until');
  // Who waits for it would take an error of the store for one of the run: so it is asked again.
  const found = await new Promise<StoredEvent | undefined>((resolve, reject) => {
    let first: StoredEvent | undefined;
    const following = run.follow({
      children: false,
      since: startId,
      seen: new Set([startId]),
      onEvent: (event) => {
        if (names.has(event.name)) first ??= event;
      },
      onEnd: () => {
        signal?.removeEventListener('abort', giveUp);
        resolve(first);
      },
    });
    const giveUp = (): void => {
      following.stop();
      reject(signal?.reason);
    };
    if (signal?.aborted) return giveUp();
    signal?.addEventListener('abort', giveUp, { once: true });
    following.resume();
  });
  return found && readerOf(plane, until)(found);
}
