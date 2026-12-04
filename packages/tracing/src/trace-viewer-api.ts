import type { AddCorrectionInput, TraceCorrection } from './corrections.js';
import type { LabelInput } from './labels.js';
import { type ExtractModelCallOptions, extractModelCall, type ModelCall } from './model-call.js';
import { readScores, type ScoreInput, type TraceScore } from './scores.js';
import type {
  BulkLabelInput,
  BulkSetTraceKeepInput,
  GetPayloadOptions,
  PutProjectTagGroupsInput,
  SetTraceKeepInput,
  TraceStore,
} from './trace-store.js';
import type {
  ListTracesQuery,
  ListTracesResult,
  PatchRunAnnotationInput,
  PatchTraceAnnotationInput,
  ProjectTagGroupsConfig,
  Trace,
  TraceLabels,
  TraceMetadata,
  TraceRecord,
  TraceRun,
  TraceRunNode,
} from './types.js';

/** A trace's top-level input and output, ready to become an evaluation test case. */
export type TraceExample = {
  traceId: string;
  name: string;
  input: unknown;
  output?: unknown;
  status: Trace['status'];
  tags?: string[];
  metadata?: TraceMetadata;
  scores: Record<string, TraceScore>;
};

export class TraceViewerApi {
  private constructor(private readonly traceStore: TraceStore) {}

  static from(traceStore: TraceStore): TraceViewerApi {
    return new TraceViewerApi(traceStore);
  }

  listTraces(query?: ListTracesQuery): Promise<ListTracesResult> {
    return this.traceStore.listTraces(query);
  }

  getTrace(traceId: string): Promise<TraceRecord | null> {
    return this.traceStore.getTrace(traceId);
  }

  async getTraceTree(traceId: string): Promise<{ trace: Trace; root: TraceRunNode } | null> {
    const record = await this.traceStore.getTrace(traceId);
    if (!record) return null;

    const nodes = new Map<string, TraceRunNode>();
    for (const run of record.runs) {
      nodes.set(run.runId, { ...run, children: [] });
    }

    for (const node of nodes.values()) {
      if (!node.parentRunId) continue;

      const parent = nodes.get(node.parentRunId);
      if (parent) parent.children.push(node);
    }

    for (const node of nodes.values()) {
      node.children.sort(compareRunsByStartTime);
    }

    const root = nodes.get(record.trace.rootRunId);
    if (!root || root.parentRunId) return null;

    return { trace: record.trace, root };
  }

  getPayload<T = unknown>(ref: string, options?: GetPayloadOptions): Promise<T> {
    return this.traceStore.getPayload<T>(ref, options);
  }

  /** The root run's input and output, e.g. to turn a production trace into a test case. */
  async getTraceExample(traceId: string): Promise<TraceExample | null> {
    const record = await this.traceStore.getTrace(traceId);
    const root = record?.runs.find((run) => run.runId === record.trace.rootRunId);
    if (!record || !root) return null;

    const [input, output] = await Promise.all([
      root.inputRef ? this.traceStore.getPayload(root.inputRef) : undefined,
      root.outputRef ? this.traceStore.getPayload(root.outputRef) : undefined,
    ]);
    const { trace } = record;
    return {
      traceId,
      name: trace.name,
      input,
      ...(output !== undefined ? { output } : {}),
      status: trace.status,
      ...(trace.tags ? { tags: trace.tags } : {}),
      ...(trace.metadata ? { metadata: trace.metadata } : {}),
      scores: readScores(trace.annotation),
    };
  }

  score(input: ScoreInput): Promise<TraceScore | null> {
    return this.traceStore.score(input);
  }

  label(input: LabelInput): Promise<TraceLabels | null> {
    return this.traceStore.label(input);
  }

  bulkLabel(
    input: BulkLabelInput,
  ): Promise<Array<{ traceId: string; labels: TraceLabels | null }>> {
    return this.traceStore.bulkLabel(input);
  }

  addCorrection(input: AddCorrectionInput): Promise<TraceCorrection | null> {
    return this.traceStore.addCorrection(input);
  }

  getProjectTagGroups(projectId?: string): Promise<ProjectTagGroupsConfig> {
    return this.traceStore.getProjectTagGroups(projectId);
  }

  putProjectTagGroups(input: PutProjectTagGroupsInput): Promise<ProjectTagGroupsConfig> {
    return this.traceStore.putProjectTagGroups(input);
  }

  setTraceKeep(input: SetTraceKeepInput): Promise<Trace | null> {
    return this.traceStore.setTraceKeep(input);
  }

  bulkSetTraceKeep(
    input: BulkSetTraceKeepInput,
  ): Promise<Array<{ traceId: string; keep: boolean | null }>> {
    return this.traceStore.bulkSetTraceKeep(input);
  }

  /**
   * Extracts a provider-neutral {@link ModelCall} for a single `llm` or `chat_model` run in a
   * trace. Returns `null` if the trace/run does not exist or is not a model call run.
   */
  async getModelCall(
    traceId: string,
    runId: string,
    options?: ExtractModelCallOptions,
  ): Promise<ModelCall | null> {
    const record = await this.traceStore.getTrace(traceId);
    if (!record) return null;

    const run = record.runs.find((candidate) => candidate.runId === runId);
    if (!run || (run.type !== 'llm' && run.type !== 'chat_model')) return null;

    return extractModelCall(record, runId, this.traceStore.payloadStoreAdapter, options);
  }

  /**
   * Extracts provider-neutral {@link ModelCall} records for all `llm` / `chat_model` runs in a
   * trace, ordered chronologically by `startTime`.
   */
  async getModelCallsForTrace(
    traceId: string,
    options?: ExtractModelCallOptions,
  ): Promise<ModelCall[]> {
    const record = await this.traceStore.getTrace(traceId);
    if (!record) return [];

    const modelRuns = record.runs
      .filter((run) => run.type === 'llm' || run.type === 'chat_model')
      .sort(compareRunsByStartTime);

    return Promise.all(
      modelRuns.map((run) =>
        extractModelCall(record, run.runId, this.traceStore.payloadStoreAdapter, options),
      ),
    );
  }

  patchTraceAnnotation(input: PatchTraceAnnotationInput): Promise<Trace | null> {
    return this.traceStore.patchTraceAnnotation(input);
  }

  patchRunAnnotation(input: PatchRunAnnotationInput): Promise<TraceRun | null> {
    return this.traceStore.patchRunAnnotation(input);
  }
}

function compareRunsByStartTime(left: TraceRun, right: TraceRun): number {
  return left.startTime.localeCompare(right.startTime) || left.runId.localeCompare(right.runId);
}
