import { Effect, type Schema as S } from 'effect';
import type { AgentNetworkEventDef, EventMeta } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import type { TrackedRun } from './plane-internals.js';
import { isRunEndEnvelope, type RunOutcome } from './run-lifecycle.js';
import type { RunLog } from './run-log.js';
import type { RunEventsOptions, RunHandle } from './run-options.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Resolves with how `run` ends, which counts as asking for it (see `Askers`). */
export async function outcomeOf(run: TrackedRun): Promise<RunOutcome> {
  run.askers.asked();
  await Effect.runPromise(run.awaitConcluded);
  return run.outcome() as RunOutcome;
}

/**
 * The handle of a run, whose events are in `log`. `startedAs`: the id its start event had. While that
 * was to begin a run of its own, what is there of that one is nothing of this.
 */
export function createRunHandle(own: {
  readonly run: TrackedRun;
  readonly meta: EventMeta;
  readonly log: RunLog;
  readonly startedAs: string;
  readonly runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>;
}): RunHandle {
  const { run, log, startedAs, runPromise } = own;
  const { runId, contextId } = own.meta;
  const { askers } = run;
  const eventsOf = (
    only: ReadonlyArray<EventDef> | undefined,
    { children = false }: RunEventsOptions = {},
  ): AsyncIterable<Envelope> => {
    const names = only && new Set(only.map((def) => def.name));
    const accepts = (envelope: Envelope): boolean => {
      if (names && !names.has(envelope.name)) return false;
      if (envelope.meta.runId !== runId) return envelope.meta.runId !== startedAs;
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
    runId,
    contextId,
    outcome: () => outcomeOf(run),
    cancel: () => runPromise(run.cancel('requested')),
    events: ((first?: ReadonlyArray<EventDef> | RunEventsOptions, second?: RunEventsOptions) =>
      first === undefined || 'length' in first
        ? eventsOf(first, second)
        : eventsOf(undefined, first)) as RunHandle['events'],
  };
}
