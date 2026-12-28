import type { FoldReadInfo } from '../context/fold-reader.js';
import type { NetworkMetricHandler } from '../metrics.js';
import type { RunOutcome } from './run-lifecycle.js';
import type { RunRecord } from './run-records.js';

/** The metric `reason` of an outcome: completion reason, failure kind or cancel reason. */
function outcomeReason(outcome: RunOutcome): string {
  switch (outcome.status) {
    case 'completed':
      return outcome.payload.reason;
    case 'failed':
      return outcome.payload.error.kind;
    case 'cancelled':
      return outcome.payload.reason;
  }
}

/** Reports each fold read (`onRead` of a fold reader); `undefined` without a metric handler. */
export const foldReadReporter = (
  metric: NetworkMetricHandler | undefined,
): ((read: FoldReadInfo) => void) | undefined =>
  metric &&
  (({ fold, start, events }) =>
    metric({
      name: 'm4trix.fold.read.events',
      kind: 'histogram',
      unit: '{event}',
      value: events,
      attributes: { fold, start },
    }));

/** Reports the metrics of a run that just ended with `outcome`. */
export function recordRunMetrics(
  metric: NetworkMetricHandler | undefined,
  run: RunRecord,
  outcome: RunOutcome,
  now: number,
): void {
  if (!metric) return;
  const status = outcome.status;
  metric({
    name: 'm4trix.run.duration_ms',
    kind: 'histogram',
    unit: 'ms',
    value: Math.max(0, now - (run.startedAt ?? now)),
    attributes: { status, reason: outcomeReason(outcome) },
  });
  for (const [durability, value] of [
    ['durable', run.durableEvents],
    ['transient', run.transientEvents],
  ] as const) {
    metric({
      name: 'm4trix.run.events',
      kind: 'histogram',
      unit: '{event}',
      value,
      attributes: { status, durability },
    });
  }
  // Its own: the runs begun in it report theirs, and who adds up all runs counts each once.
  const usage = run.ownUsage;
  if (!usage) return;
  for (const [type, value] of [
    ['input', usage.inputTokens],
    ['output', usage.outputTokens],
    ['total', usage.totalTokens],
  ] as const) {
    metric({
      name: 'm4trix.run.tokens',
      kind: 'histogram',
      unit: '{token}',
      value,
      attributes: { status, type },
    });
  }
  metric({
    name: 'm4trix.run.cost_usd',
    kind: 'histogram',
    unit: 'USD',
    value: usage.costUsd,
    attributes: { status },
  });
}
