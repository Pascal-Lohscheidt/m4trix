import {
  effectiveRunLabels,
  inferAgentFromRuns,
  type LabelFilter,
  matchesLabelFilter,
  readLabels,
  type Trace,
  type TraceAnnotation,
  type TraceRun,
} from '@m4trix/tracing';
import { isRunTruncated, type RunTreeNode } from './trace-access';

export type RunFilter = {
  type?: string[];
  /** Case-insensitive regex against run names. */
  name?: string;
  /** Owning agent name (case-insensitive exact match after trimming). */
  agent?: string;
  status?: Trace['status'];
  /** Case-insensitive substring of the run error message. */
  errorContains?: string;
  minLatencyMs?: number;
  /** Minimum input + output tokens. */
  minTokens?: number;
  /** Exact (stringified) equality against run metadata values. */
  metadata?: Record<string, string | number | boolean>;
  /** Only runs carrying every one of these tags. */
  tags?: string[];
  /** Exclude runs carrying any of these tags. */
  excludeTags?: string[];
  /** Filter by curation labels in `annotation.labels` (AND across groups; `null` matches missing explicit label). */
  labels?: LabelFilter;
  /** Filter to runs with (true) or without (false) truncated payloads. */
  truncated?: boolean;
  maxDepth?: number;
};

export function runMatchesFilter(
  run: RunTreeNode,
  filter: RunFilter,
  namePattern: RegExp | null,
  traceAnnotation?: TraceAnnotation,
  runs?: readonly TraceRun[],
): boolean {
  if (filter.type?.length && !filter.type.includes(run.type)) return false;
  if (namePattern && !namePattern.test(run.name)) return false;
  const wantedAgent = filter.agent?.trim().toLowerCase();
  if (wantedAgent) {
    const resolvedAgent =
      run.agent?.name ??
      (run.type === 'agent' ? run.name : undefined) ??
      (runs ? inferAgentFromRuns(runs, run)?.name : undefined);
    if (!resolvedAgent || resolvedAgent.trim().toLowerCase() !== wantedAgent) return false;
  }
  if (filter.status && run.status !== filter.status) return false;
  if (filter.errorContains) {
    const message = run.error?.message.toLowerCase() ?? '';
    if (!message.includes(filter.errorContains.toLowerCase())) return false;
  }
  if (filter.minLatencyMs !== undefined && (run.latencyMs ?? -1) < filter.minLatencyMs)
    return false;
  if (filter.minTokens !== undefined) {
    const tokens = run.tokens ? run.tokens.input + run.tokens.output : -1;
    if (tokens < filter.minTokens) return false;
  }
  if (filter.maxDepth !== undefined && run.depth > filter.maxDepth) return false;
  if (filter.tags?.length && !filter.tags.every((tag) => run.tags?.includes(tag))) return false;
  if (filter.excludeTags?.length && filter.excludeTags.some((tag) => run.tags?.includes(tag))) {
    return false;
  }
  if (
    filter.labels &&
    !matchesLabelFilter(effectiveRunLabels(traceAnnotation, run.annotation), filter.labels)
  ) {
    return false;
  }
  if (filter.truncated !== undefined && isRunTruncated(run) !== filter.truncated) return false;
  return metadataMatches(run.metadata, filter.metadata);
}

export function metadataMatches(
  metadata: Record<string, string | number | boolean> | undefined,
  expected: Record<string, string | number | boolean> | undefined,
): boolean {
  if (!expected) return true;
  return Object.entries(expected).every(
    ([key, value]) => metadata?.[key] !== undefined && String(metadata[key]) === String(value),
  );
}

export type TraceFilter = {
  status?: Trace['status'];
  projectId?: string;
  /** Conversation or thread the trace belongs to. */
  sessionId?: string;
  userId?: string;
  /** Case-insensitive regex against trace names. */
  name?: string;
  /** Only traces carrying every one of these tags. */
  tags?: string[];
  metadata?: Record<string, string | number | boolean>;
  minLatencyMs?: number;
  annotated?: boolean;
  /** Filter by curation labels in `annotation.labels` (AND across groups; `null` matches missing explicit label). */
  labels?: LabelFilter;
  /** Filter to traces with (true) or without (false) truncated payloads. */
  truncated?: boolean;
};

export function traceMatchesFilter(
  trace: Trace,
  filter: TraceFilter,
  namePattern: RegExp | null,
): boolean {
  if (filter.status && trace.status !== filter.status) return false;
  if (filter.projectId && trace.projectId !== filter.projectId) return false;
  if (filter.sessionId && trace.sessionId !== filter.sessionId) return false;
  if (filter.userId && trace.userId !== filter.userId) return false;
  if (namePattern && !namePattern.test(trace.name)) return false;
  if (filter.tags?.length && !filter.tags.every((tag) => trace.tags?.includes(tag))) return false;
  if (filter.minLatencyMs !== undefined && (trace.latencyMs ?? -1) < filter.minLatencyMs)
    return false;
  if (filter.annotated !== undefined && (trace.annotation !== undefined) !== filter.annotated)
    return false;
  if (filter.labels && !matchesLabelFilter(readLabels(trace.annotation), filter.labels)) {
    return false;
  }
  if (filter.truncated !== undefined && Boolean(trace.hasTruncatedPayloads) !== filter.truncated) {
    return false;
  }
  return metadataMatches(trace.metadata, filter.metadata);
}
