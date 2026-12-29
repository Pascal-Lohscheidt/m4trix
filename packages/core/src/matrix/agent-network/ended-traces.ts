import {
  type NetworkRunStart,
  type NetworkTracer,
  noopRunTraceScope,
} from '../tracing/network-tracer.js';
import type { RunMeta } from './envelope.js';
import type { Ownership } from './ownership.js';
import type { RunData } from './run-data.js';
import { outcomeError, outcomeTraceStatus, type RunOutcome } from './run-lifecycle.js';
import { isFencedError, type RunRecord } from './stores/run-ledger.js';

/** A run of a process that is gone, which this one has ended, and how. */
export type EndedRun = { readonly run: RunRecord; readonly outcome: RunOutcome };

/**
 * Has `ownership` settle `run` with `close`, which gives how it ended. `tried` resolves once that was
 * tried, and `ended` once the ledger has it: with `undefined` when the run is somebody else's now.
 */
export function settleEnd(
  ownership: Ownership,
  run: RunRecord,
  close: () => Promise<RunOutcome>,
): { readonly tried: Promise<void>; readonly ended: Promise<EndedRun | undefined> } {
  let done = (_ended: EndedRun | undefined): void => {};
  const ended = new Promise<EndedRun | undefined>((resolve) => {
    done = resolve;
  });
  const tried = ownership.settle(run, async () => {
    try {
      done({ run, outcome: await close() });
    } catch (error) {
      if (isFencedError(error)) done(undefined);
      throw error;
    }
  });
  return {
    tried: tried.then(() => {
      if (!ownership.isOver(run)) done(undefined);
    }),
    ended,
  };
}

/**
 * Tells `tracer` of `runs` that this process has ended: the one that had them may have recorded a part
 * of their traces, which would never end. A parent comes before those begun in it. One whose parent is
 * not among them is a part of what `beginOther` begins, which is told of a run that goes on here: if
 * that gives nothing, nobody knows its place in a trace, so it is left out.
 */
export async function traceEnded(
  tracer: NetworkTracer,
  runs: readonly EndedRun[],
  beginOther: (runId: string) => Promise<RunMeta | undefined>,
): Promise<void> {
  const begun = new Map<string, RunMeta>();
  const told: Array<EndedRun & { readonly meta: RunMeta }> = [];
  for (const { run, outcome } of runs) {
    const { runId, parentRunId, key } = run;
    const parent =
      parentRunId === undefined
        ? undefined
        : (begun.get(parentRunId) ?? (await beginOther(parentRunId)));
    if (parentRunId !== undefined && !parent) continue;
    const meta = { runId, contextId: key.contextId };
    await tracer.onRunStart(startOf(meta, run.data as RunData, parent));
    begun.set(runId, meta);
    told.unshift({ run, outcome, meta });
  }
  for (const { meta, outcome } of told) {
    await tracer.onRunEnd(meta, outcomeError(outcome), { status: outcomeTraceStatus(outcome) });
  }
  if (told.length > 0) await tracer.flush();
}

/** What a tracer is told when the run goes on, which this one does only to end. */
function startOf(
  meta: RunMeta,
  { start, principalId, begunBy, origin }: RunData,
  parent: RunMeta | undefined,
): NetworkRunStart {
  const { agentId = '', tool } = begunBy ?? {};
  return {
    ...meta,
    event: start.name,
    ...(principalId !== undefined && { principalId }),
    resumed: true,
    ...(parent && {
      parent: {
        runId: parent.runId,
        agentId,
        ...(tool && { tool }),
        scope: noopRunTraceScope(parent),
      },
    }),
    ...(origin && {
      detachedFrom: {
        runId: origin.runId,
        contextId: origin.contextId,
        agentId: origin.agentId,
        ...(origin.tool && { tool: origin.tool }),
      },
    }),
  };
}
