import { Effect, Exit } from 'effect';
import type { AgentNetwork } from './agent-network.js';
import { createAskers } from './askers.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { isLastWord } from './last-words.js';
import { inspectRun, internalsOf, type TrackedRun } from './plane-internals.js';
import { awaitedNames } from './replies.js';
import { DuplicateRunError, type EarlierRun, RunIdInUseError } from './run-errors.js';
import { createHandleReader, createRunHandle, findStoredAnswer, handledRun } from './run-handle.js';
import { recordElsewhere, recordRun } from './run-log.js';
import type { RunningRun } from './run-registry.js';
import type { CheckedRun, ClaimedRun, RunStarter } from './run-starter.js';

/** The run of a start with the same `idempotencyKey` that came before, as the later one gets it. */
export type FirstRun = Pick<ClaimedRun, 'answer' | 'storedAnswer' | 'outcome' | 'follow'> & {
  readonly meta: RunMeta;
  /** `undefined` when it is not in this process. */
  readonly run: TrackedRun | undefined;
};

/**
 * What the ledger knows of an `idempotencyKey`: a start that names a conversation and one that names
 * none never have the same, nor do those that name others.
 */
export const ledgerKeyOf = (idempotencyKey: string, contextId: string | undefined): string =>
  `${contextId?.length ?? ''}:${contextId ?? ''}${idempotencyKey}`;

/** `earlier`, which `running` is when it goes on in this process, for the start `again`. */
function joinRun(
  plane: EventPlane,
  { runId, contextId, startId }: EarlierRun,
  running: RunningRun | undefined,
  { principal, until, stops }: CheckedRun,
): FirstRun {
  const meta = { runId, contextId };
  const owned = { ...meta, ...(principal && { principalId: principal.id }) };
  // What an event of the run is, its own plane knows best.
  const home = running?.plane ?? plane;
  const run: TrackedRun | undefined = running?.run;
  const stored = internalsOf(home).elsewhere(owned);

  let answer: Envelope | undefined;
  if (run && until) {
    const names = awaitedNames(until, 'until');
    run.listen((envelope) => {
      const isStart = envelope.meta.eventId === startId;
      if (!isStart && names.has(envelope.name) && !isLastWord(envelope)) answer ??= envelope;
    });
  }
  if (run) {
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
        cancel: async () => false,
        askers: createAskers(),
      };
  return {
    meta,
    run,
    outcome: handled.outcome,
    answer: () => answer,
    storedAnswer: async (ended) =>
      until && findStoredAnswer(run?.elsewhere() ?? stored, { plane: home, ended, until, startId }),
    follow: () => {
      const options = { children: true, fromStore: createHandleReader(home) };
      const { log } = run
        ? recordRun(home, run, owned, {
            ...options,
            before: { stored, queuedAs: inspectRun(home, runId)?.queuedAs },
          })
        : recordElsewhere(plane, stored, owned, options);
      const { taken } = run?.steerer ?? { taken: Effect.undefined };
      return Effect.map(taken, (taker) =>
        createRunHandle(
          {
            ...(taker ? handledRun(taker.run, taker.meta) : handled),
            isDuplicate: () => true,
          },
          { contextId, log, startedAs: runId },
        ),
      );
    },
  };
}

/**
 * Starts the run `checked`, or finds the one that a start with its `idempotencyKey` began before.
 * `use` gets the claimed run before anything happened in it. Rejects when the run is refused.
 */
export async function startOnce<A>(
  { network, plane, starter }: { network: AgentNetwork; plane: EventPlane; starter: RunStarter },
  checked: CheckedRun,
  use: (claimed: ClaimedRun) => A,
): Promise<{ readonly started: A } | { readonly first: FirstRun }> {
  const registry = network.getRunRegistry();
  const principalId = checked.principal?.id;
  const { idempotencyKey } = checked;
  const { runId } = checked.meta;

  const start = async (): Promise<{ readonly started: A }> => {
    const claimed = starter.claim(checked);
    const started = use(claimed);
    starter.fork(claimed.carryOut);
    // Stored, waiting, or over before (its store failed, it was cancelled at once).
    await Effect.runPromise(claimed.run.accepted);
    return { started };
  };
  const join = (earlier: EarlierRun): { readonly first: FirstRun } => {
    const running = registry.find(earlier.runId, principalId);
    return { first: joinRun(plane, earlier, running, checked) };
  };

  if (idempotencyKey === undefined) return start();
  for (;;) {
    const here = registry.startedWith(idempotencyKey, principalId);
    if (here) {
      const isRun = Exit.isSuccess(await Effect.runPromiseExit(here.run.accepted));
      // Refused, or over before it began: then this start is as good as the first.
      if (!isRun || registry.startedWith(idempotencyKey, principalId) !== here) continue;
      const startId = inspectRun(here.plane, here.meta.runId)?.startId as string;
      return join({ ...here.meta, startId });
    }
    if (checked.isIdGiven && isTaken()) {
      if (await freeId()) continue;
      const earlier = await internalsOf(plane).findStarted(idempotencyKey, principalId);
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

  /** Whether this process knows a run with its id: claiming it would throw. */
  function isTaken(): boolean {
    const known = inspectRun(plane, runId);
    return registry.has(runId) || (known?.startId ?? known?.outcome) !== undefined;
  }
  /** `true`: that one was over before it began, so the id is free again. */
  async function freeId(): Promise<boolean> {
    const running = registry.find(runId, principalId);
    if (running?.run.outcome()) await Effect.runPromise(running.run.awaitConcluded);
    return internalsOf(running?.plane ?? plane).forgetUnbegun(runId);
  }
}
