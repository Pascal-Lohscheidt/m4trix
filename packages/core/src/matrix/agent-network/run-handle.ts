import { Effect, type Schema as S } from 'effect';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import type { Askers } from './askers.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { internalsOf, type TrackedRun } from './plane-internals.js';
import type { AwaitedEvents } from './replies.js';
import { isRunEndEnvelope, type RunOutcome } from './run-lifecycle.js';
import type { RunLog } from './run-log.js';
import type { RunEventsOptions, RunHandle } from './run-options.js';
import type { RunElsewhere } from './runs-elsewhere.js';
import { createStoredReader } from './stored-events.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Resolves with how `run` ends, wherever that is, which counts as asking for it (see `Askers`). */
export async function outcomeOf(run: TrackedRun): Promise<RunOutcome> {
  run.askers.asked();
  await Effect.runPromise(run.awaitConcluded);
  return run.elsewhere()?.outcome() ?? (run.outcome() as RunOutcome);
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
  cancel: () => Effect.runPromise(run.cancel('requested')),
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
  },
): Promise<Envelope | undefined> {
  const { plane, ended, until, startId } = of;
  // What it emitted while it was cancelled answers nobody.
  if (ended.status === 'cancelled') return undefined;
  const defs = new Map([until].flat().map((def) => [def.name, def]));
  const events = await run.read(new Set([startId]), { children: false, since: startId });
  const found = events.find(({ name }) => defs.has(name));
  return found && createHandleReader(plane)(found, defs.get(found.name));
}
