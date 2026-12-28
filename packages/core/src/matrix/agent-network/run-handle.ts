import { Effect, type Schema as S } from 'effect';
import type { NetworkLogger } from '../logger.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import type { Askers } from './askers.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { internalsOf, type TrackedRun } from './plane-internals.js';
import { isRunEndEnvelope, type RunCancelledPayload, type RunOutcome } from './run-lifecycle.js';
import type { RunLog } from './run-log.js';
import type { RunEventsOptions, RunHandle } from './run-options.js';
import type { RunElsewhere } from './runs-elsewhere.js';
import { createStoredReader } from './stored-events.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;
type CancelReason = RunCancelledPayload['reason'];

/** Resolves with how `run` ends, wherever that is, which counts as asking for it (see `Askers`). */
export async function outcomeOf(run: TrackedRun): Promise<RunOutcome> {
  run.askers.asked();
  await Effect.runPromise(run.awaitConcluded);
  return run.elsewhere()?.outcome() ?? (run.outcome() as RunOutcome);
}

/**
 * Cancels `run`, also when this process does not have it any more. Resolves with whether it is over by
 * that.
 */
export async function cancelWherever(run: TrackedRun, reason: CancelReason): Promise<boolean> {
  const wasElsewhere = run.elsewhere() !== undefined;
  if (await Effect.runPromise(run.cancel(reason))) return true;
  const elsewhere = run.elsewhere();
  // Another run has just taken the event: that one is not to be cancelled.
  if (elsewhere?.takenId !== undefined && !wasElsewhere) return false;
  return (await elsewhere?.cancel(reason)) ?? false;
}

/** Has each of `stops` cancel `run`, which goes on in another process. */
export function stopElsewhere(
  run: RunElsewhere,
  stops: ReadonlyArray<readonly [AbortSignal, CancelReason]>,
  logger: Pick<Required<NetworkLogger>, 'error'>,
): void {
  for (const [signal, reason] of stops) {
    const stop = (): void => {
      run.cancel(reason).catch((error) => {
        logger.error(`[m4trix] could not cancel run ${run.meta.runId}:`, error);
      });
    };
    if (signal.aborted) {
      stop();
      continue;
    }
    signal.addEventListener('abort', stop, { once: true });
    run.onOver(() => signal.removeEventListener('abort', stop));
  }
}

/** What a handle is about. */
type HandledRun = {
  /** Which run it is may change while it waits, so these two are asked each time. */
  readonly runId: () => string;
  readonly isDuplicate: () => boolean;
  readonly outcome: () => Promise<RunOutcome>;
  readonly cancel: () => Promise<boolean>;
  readonly askers: Askers;
};

/** A run that began, or waits, in this process, as its handle knows it. */
export const handledRun = (run: TrackedRun, { runId }: RunMeta): HandledRun => ({
  runId: () => run.elsewhere()?.meta.runId ?? runId,
  isDuplicate: run.isDuplicate,
  outcome: () => outcomeOf(run),
  cancel: () => cancelWherever(run, 'requested'),
  askers: run.askers,
});

/**
 * The handle of a run, whose events are in `log`. `startedAs`: the id its start event had. While that
 * was to begin a run of its own, what is there of that one is nothing of this.
 */
export function createRunHandle(
  { runId, isDuplicate, outcome, cancel, askers }: HandledRun,
  of: { readonly contextId: string; readonly log: RunLog; readonly startedAs: string },
): RunHandle {
  const { contextId, log, startedAs } = of;
  const eventsOf = (
    only: ReadonlyArray<EventDef> | undefined,
    { children = false }: RunEventsOptions = {},
  ): AsyncIterable<Envelope> => {
    const names = only && new Set(only.map((def) => def.name));
    const accepts = (envelope: Envelope): boolean => {
      if (names && !names.has(envelope.name)) return false;
      if (envelope.meta.runId !== runId()) return envelope.meta.runId !== startedAs;
      if (isRunEndEnvelope(envelope)) askers.asked();
      return true;
    };
    const onReader = () => {
      const letGo = askers.hold();
      // What follows the loop goes on first: it may ask.
      return () => setTimeout(letGo, 0);
    };
    return log.read(accepts, { children, onReader });
  };
  return {
    get runId() {
      return runId();
    },
    contextId,
    get duplicate() {
      return isDuplicate();
    },
    outcome,
    cancel,
    events: ((first?: ReadonlyArray<EventDef> | RunEventsOptions, second?: RunEventsOptions) =>
      first === undefined || 'length' in first
        ? eventsOf(first, second)
        : eventsOf(undefined, first)) as RunHandle['events'],
  };
}

/** Makes events that the store has of a run what those are that its handle heard on `plane`. */
export const createHandleReader = (plane: EventPlane): ReturnType<typeof createStoredReader> =>
  createStoredReader(internalsOf(plane), 'the handle of a run');
