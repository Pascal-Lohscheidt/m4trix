import { addUsage, latestUsage, type RunUsage, snapshotUsage, type UsageReport } from '../usage.js';
import { type Handling, invocationKey } from './run-notes.js';
import type { RunRecord } from './run-records.js';
import { isSameJson } from './same-json.js';

/**
 * What an agent has reported with `reportUsage` while it handles one event, its tools included. The
 * note that it is done says so (see `HandledNote`). When its run is handed over while it is still at
 * work, there is no such note: then this is noted, and the next process goes on counting from there.
 */
export type Spent = {
  readonly agentId: string;
  readonly eventId: string;
  /** All of it, along with what the processes before have noted. */
  readonly usage: RunUsage;
  /**
   * Of that, the reports made after a step of `ctx.once`. An agent that handles its event again gets
   * the result of the step, and reports the same again: that is no other call of a model.
   */
  readonly afterSteps?: readonly StepReport[];
};
export type StepReport = {
  readonly report: UsageReport;
  /** The call of the tool that made it; none for the agent itself. */
  readonly toolCallId?: string;
};

/** The later one of two notes of the same agent and event: what is reported only ever grows. */
export const laterSpent = (one: Spent | undefined, other: Spent): Spent =>
  one && latestUsage(one.usage, other.usage) === one.usage ? one : other;

/** Counts what one invocation reports. */
export type Spending = {
  /** That a step of `once` is done, in the call of a tool or in the agent itself. */
  readonly stepDone: (toolCallId: string | undefined) => void;
  /** That an earlier process had done it. */
  readonly stepFound: (toolCallId: string | undefined) => void;
  /** Whether an earlier process has counted this report. To be asked once for each. */
  readonly isCounted: (report: UsageReport, toolCallId: string | undefined) => boolean;
  /** Adds a report that is not counted yet. */
  readonly add: (report: UsageReport, toolCallId: string | undefined) => void;
  readonly usage: () => RunUsage | undefined;
  /** What the next process has to know: nothing when it can read that already. */
  readonly spent: () => Spent | undefined;
};

export function createSpending(
  of: Pick<Spent, 'agentId' | 'eventId'>,
  /** What the processes before this one have noted. */
  earlier?: Spent,
): Spending {
  let usage = earlier && snapshotUsage(earlier.usage);
  let isNew = false;
  const afterSteps = [...(earlier?.afterSteps ?? [])];
  /** Those of earlier processes that were not made again yet. */
  const left = new Set(afterSteps);
  /** The calls of tools with a step that is done, or was by then. `undefined`: the agent itself. */
  const done = new Set<string | undefined>();
  const found = new Set<string | undefined>();
  return {
    stepDone: (toolCallId) => {
      done.add(toolCallId);
    },
    stepFound: (toolCallId) => {
      found.add(toolCallId);
      done.add(toolCallId);
    },
    isCounted: (report, toolCallId) => {
      // Without such a step it is the report of another call, which costs as much as the first one.
      if (!found.has(toolCallId)) return false;
      const isIt = (it: StepReport): boolean =>
        it.toolCallId === toolCallId && isSameJson(it.report, report);
      const same = [...left].find(isIt);
      return same !== undefined && left.delete(same);
    },
    add: (report, toolCallId) => {
      usage = addUsage(usage, report);
      isNew = true;
      if (!done.has(toolCallId)) return;
      afterSteps.push({ report, ...(toolCallId !== undefined && { toolCallId }) });
    },
    usage: () => usage,
    spent: () =>
      usage && isNew
        ? {
            ...of,
            usage: snapshotUsage(usage),
            ...(afterSteps.length > 0 && { afterSteps: [...afterSteps] }),
          }
        : undefined,
  };
}

/** What an agent uses that handles an event in `run`. It goes on from what is noted of that. */
export function spendingIn(
  run: RunRecord,
  { agentId, trigger }: Handling,
  /** Nobody is given such an event again. So all of those count as one. */
  isTransient: boolean,
): Spending {
  const eventId = isTransient ? '' : (trigger.meta.eventId as string);
  const key = invocationKey(agentId, eventId);
  const known = isTransient ? run.spent.get(key) : undefined;
  if (known) return known;
  const spending = createSpending(
    { agentId, eventId },
    run.resumed?.work.spentOn(agentId, eventId),
  );
  const spendingOfRun: Spending = {
    ...spending,
    add: (...report) => {
      // Again when the agent was done: a report may come after that.
      run.spent.set(key, spendingOfRun);
      spending.add(...report);
    },
  };
  if (isTransient) run.spent.set(key, spendingOfRun);
  return spendingOfRun;
}
