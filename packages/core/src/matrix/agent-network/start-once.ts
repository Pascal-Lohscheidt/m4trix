import { Effect, Exit } from 'effect';
import type { AgentNetwork } from './agent-network.js';
import { createAskers } from './askers.js';
import type { Envelope } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { isLastWord } from './last-words.js';
import { inspectRun, internalsOf, type TrackedRun } from './plane-internals.js';
import { awaitedNames } from './replies.js';
import { type AnsweringRun, findStoredAnswer, findTaker } from './run-answers.js';
import { DuplicateRunError, type EarlierRun, RunIdInUseError } from './run-errors.js';
import { createHandleReader, createRunHandle, handledRun, stopElsewhere } from './run-handle.js';
import { type Recording, type RecordOptions, recordElsewhere, recordRun } from './run-log.js';
import { hasBegunHere, type RunningRun } from './run-registry.js';
import type { CheckedRun, ClaimedRun, RunStarter } from './run-starter.js';

/** The run of a start with the same `idempotencyKey` that came before, as the later one gets it. */
export type FirstRun = Pick<ClaimedRun, 'meta' | 'answer' | 'storedAnswer' | 'outcome' | 'taker'> &
  // Its plane is the one it goes on on, if it does so in this process. It is recorded from the event
  // of that start on.
  Pick<AnsweringRun, 'startId' | 'plane' | 'record'> & {
    /** `undefined` when it is not in this process. */
    readonly run: TrackedRun | undefined;
    /** Its handle. `isDuplicate`: whether that says that another start has begun it (the default). */
    readonly follow: (as?: { readonly isDuplicate: boolean }) => ReturnType<ClaimedRun['follow']>;
  };

/**
 * What the ledger knows of an `idempotencyKey`: a start that names a conversation and one that names
 * none never have the same, nor do those that name others. `nthSent` is there for a key that a client
 * has sent: how many runs its request has begun before this one. Such a key is never that of a start
 * whose key the app has made, or a client could take the place of what the app wants to happen once.
 */
export const ledgerKeyOf = (
  idempotencyKey: string,
  contextId: string | undefined,
  nthSent?: number,
): string => {
  const place = nthSent === undefined ? '' : `+${nthSent}`;
  return `${contextId?.length ?? ''}${place}:${contextId ?? ''}${idempotencyKey}`;
};

/**
 * `earlier`, for a start that came later. `sameId` is what goes on in this process with its id: it,
 * or another start with the id that is asking for its place just now, to be told the same.
 */
export function joinRun(
  plane: EventPlane,
  { runId, contextId, startId, isTaker = false }: EarlierRun,
  sameId: RunningRun | undefined,
  { principal, until, stops = [] }: Pick<CheckedRun, 'principal'> & Partial<CheckedRun>,
): FirstRun {
  const meta = { runId, contextId };
  const owned = { ...meta, ...(principal && { principalId: principal.id }) };
  const isIt =
    sameId &&
    (isTaker ? hasBegunHere(sameId) : inspectRun(sameId.plane, runId)?.startId === startId);
  const running = isIt ? sameId : undefined;
  // What an event of the run is, its own plane knows best.
  const home = running?.plane ?? plane;
  const run: TrackedRun | undefined = running?.run;
  const takenId = isTaker ? startId : undefined;
  const stored = internalsOf(home).elsewhere({ ...owned, takenId });

  let answer: Envelope | undefined;
  if (run && until && !isTaker) {
    const names = awaitedNames(until, 'until');
    run.listen((envelope) => {
      const isStart = envelope.meta.eventId === startId;
      if (!isStart && names.has(envelope.name) && !isLastWord(envelope)) answer ??= envelope;
    });
  }
  // Who only has an event in it does not end it.
  if (!run && !isTaker) stopElsewhere(stored, stops, internalsOf(home).logger);
  if (run && !isTaker) {
    for (const [signal, reason] of stops) {
      const stop = (): void => {
        Effect.runFork(run.cancel(reason));
      };
      signal.addEventListener('abort', stop, { once: true });
      Effect.runFork(Effect.map(run.awaitEnd, () => signal.removeEventListener('abort', stop)));
    }
  }
  const handled = run
    ? handledRun(run, meta)
    : {
        runId: () => runId,
        outcome: stored.outcome,
        cancel: () => stored.cancel('requested'),
        askers: createAskers(),
      };
  const record = (options: RecordOptions): Recording => {
    if (!run) return recordElsewhere(plane, stored, owned, options);
    // Nothing is stored of one that has not begun. What the store has under its id is another run's.
    const hasBegun = !running?.place || running.place.hasBegun() === true;
    const queuedAs = inspectRun(home, runId)?.queuedAs;
    return recordRun(home, run, owned, {
      ...options,
      before: { stored: hasBegun ? stored : undefined, queuedAs },
    });
  };
  const { outcome } = handled;
  return {
    meta,
    run,
    startId,
    plane: home,
    record,
    outcome,
    taker: async () => {
      if (isTaker) return { meta, plane: home, startId, outcome, record };
      return run && findTaker(home, run, owned);
    },
    answer: () => answer,
    storedAnswer: async (ended, signal) =>
      until &&
      findStoredAnswer(run?.elsewhere() ?? stored, { plane: home, ended, until, startId, signal }),
    follow: ({ isDuplicate } = { isDuplicate: true }) => {
      const { log } = record({ children: true, fromStore: createHandleReader(home) });
      const { taken } = run?.steerer ?? { taken: Effect.undefined };
      return Effect.map(taken, (taker) =>
        createRunHandle(
          {
            ...(taker ? handledRun(taker.run, taker.meta) : handled),
            isDuplicate: () => isDuplicate,
          },
          { contextId, log, startedAs: runId },
        ),
      );
    },
  };
}

/** What came of a start: a run of its own, or the one of an earlier start with the same key. */
export type Started<A> = { readonly started: A } | { readonly first: FirstRun };

/**
 * Starts the run `checked`, or finds the one that a start with its `idempotencyKey` began before.
 * `use` gets the claimed run before anything happened in it: at once, unless another one has to be
 * waited for or looked up first. Rejects when the run is refused. Without a key it throws at once
 * what `RunStarter.claim` throws.
 */
export function startOnce<A>(
  { network, plane, starter }: { network: AgentNetwork; plane: EventPlane; starter: RunStarter },
  checked: CheckedRun,
  use: (claimed: ClaimedRun) => A,
): Promise<Started<A>> {
  const registry = network.getRunRegistry();
  const principalId = checked.principal?.id;
  const { idempotencyKey } = checked;
  const { runId } = checked.meta;

  const start = (): Promise<Started<A>> => {
    const claimed = starter.claim(checked);
    const started = use(claimed);
    starter.fork(claimed.carryOut);
    // Stored, waiting, or over before (its store failed, it was cancelled at once).
    return Effect.runPromise(claimed.run.accepted).then(() => ({ started }));
  };
  const join = (earlier: EarlierRun): Started<A> => {
    const running = registry.find(earlier.runId, principalId);
    return { first: joinRun(plane, earlier, running, checked) };
  };

  const startOrJoin = async (key: string): Promise<Started<A>> => {
    for (;;) {
      const here = registry.startedWith(key, principalId);
      if (here) {
        const isRun = Exit.isSuccess(await Effect.runPromiseExit(here.run.accepted));
        // Refused, or over before it began: then this start is as good as the first.
        if (!isRun || registry.startedWith(key, principalId) !== here) continue;
        const startId = inspectRun(here.plane, here.meta.runId)?.startId as string;
        return join({ ...here.meta, startId });
      }
      if (checked.isIdGiven && isTaken()) {
        if (await freeId()) continue;
        const earlier = await internalsOf(plane).findStarted(key, principalId);
        if (!earlier) throw new RunIdInUseError(runId);
        return join(earlier);
      }
      try {
        return await start();
      } catch (error) {
        if (error instanceof DuplicateRunError) return join(error.earlier);
        throw error;
      }
    }
  };
  return idempotencyKey === undefined ? start() : startOrJoin(idempotencyKey);

  /** Whether this process knows a run with its id: claiming it would throw. */
  function isTaken(): boolean {
    const known = inspectRun(plane, runId);
    const isRemembered = (known?.startId ?? known?.outcome) !== undefined;
    return isRemembered || registry.has(runId) || registry.whereTo(runId) !== undefined;
  }
  /** `true`: that one was over before it began, so the id is free again. */
  async function freeId(): Promise<boolean> {
    const running = registry.find(runId, principalId);
    if (running?.run.outcome()) await Effect.runPromise(running.run.awaitConcluded);
    return internalsOf(running?.plane ?? plane).forgetUnbegun(runId);
  }
}
