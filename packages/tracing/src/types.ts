/** `cancelled`: aborted before it finished (e.g. the client went away); neither a success nor a failure. */
export type TraceStatus = 'running' | 'success' | 'error' | 'cancelled';

export type TraceRunType =
  | 'agent'
  | 'chain'
  | 'llm'
  | 'chat_model'
  | 'tool'
  | 'retriever'
  | 'embedding'
  | 'prompt'
  | 'parser'
  | (string & {});

/**
 * Token usage. `input` and `output` are totals; the other counts are subsets of them, as in the
 * OpenTelemetry GenAI conventions: `cached` (cache reads) and `cacheCreation` (cache writes) are
 * part of `input`, `reasoning` is part of `output`.
 */
export type TraceTokens = {
  input: number;
  output: number;
  cached?: number;
  cacheCreation?: number;
  reasoning?: number;
};

export type TraceMetadata = Record<string, string | number | boolean>;

export type TraceAnnotation = Record<string, unknown>;

export type TraceError = {
  message: string;
  /** Error class name, e.g. `RateLimitError`. */
  type?: string;
  stack?: string;
  /** HTTP status reported by provider SDK errors. */
  status?: number;
  /** Machine-readable error code, e.g. `ECONNRESET` or `rate_limit_exceeded`. */
  code?: string;
  cause?: TraceError;
};

/** A point-in-time event inside a run, such as a custom event or an agent action. */
export type TraceEvent = {
  name: string;
  time: string;
  data?: unknown;
};

/** W3C trace context of an upstream caller this trace continues (from a `traceparent` header). */
export type RemoteParent = {
  /** 32 lowercase hex characters. */
  traceId: string;
  /** 16 lowercase hex characters. */
  spanId: string;
  sampled: boolean;
};

/** Marks which payloads on a run exceeded `maxPayloadBytes` and were stored as truncated previews. */
export type TruncatedPayloadFlags = {
  input?: boolean;
  output?: boolean;
  events?: boolean;
};

/** Value assigned to a single-value or multi-value tag group on a trace or run. */
export type LabelValue = string | string[];

/** Editable curation labels stored on a trace or run, keyed by tag group name. */
export type TraceLabels = Record<string, LabelValue>;

/**
 * Filter on a tag group: a string matches that value, an array matches every listed value, and
 * `null` matches traces/runs that have no explicit label in that group.
 */
export type LabelFilterValue = string | string[] | null;

/** Label filter map keyed by tag group name; entries combine with AND. */
export type LabelFilter = Record<string, LabelFilterValue>;

/** Per-project definition of a structured tag group (e.g. `pii`, `quality`, `split`, `issue`). */
export type TagGroupDefinition = {
  name: string;
  /** Allowed values; an empty array allows any non-empty string value. */
  values: string[];
  /** Whether a trace/run may carry several values from this group at once. */
  multiple?: boolean;
  /** Implicit value when no explicit label has been set (e.g. `'unreviewed'` for `pii`). */
  defaultValue?: string;
  description?: string;
  /** True for system-managed groups such as `pii` that cannot be removed. */
  builtIn?: boolean;
};

/** Versioned tag group configuration stored per project. */
export type ProjectTagGroupsConfig = {
  schemaVersion: 1;
  projectId: string;
  /** Monotonic revision counter bumped on each update. */
  version: number;
  updatedAt: string;
  updatedBy?: string;
  groups: TagGroupDefinition[];
};

/** Identifies the owning agent span for a run (e.g. a sub-agent or LangGraph graph). */
export type TraceAgentRef = {
  name: string;
  runId: string;
};

export type TraceRun = {
  schemaVersion: 1;
  /** Package and version that wrote this run (e.g. `@m4trix/tracing@0.12.2`); for debugging only. */
  writer?: string;
  traceId: string;
  runId: string;
  parentRunId?: string;
  type: TraceRunType;
  name: string;
  /** Owning agent context resolved from ancestor spans or explicit metadata. */
  agent?: TraceAgentRef;
  status: TraceStatus;
  startTime: string;
  endTime?: string;
  latencyMs?: number;
  /** Time from run start to the first streamed token. */
  timeToFirstTokenMs?: number;
  /** Model that served the call, preferring the model the provider reported back. */
  model?: string;
  provider?: string;
  tokens?: TraceTokens;
  costUsd?: number;
  error?: TraceError;
  tags?: string[];
  inputRef?: string;
  outputRef?: string;
  /** JSON array of {@link TraceEvent}s recorded on the run. */
  eventsRef?: string;
  /** Present when any payload on this run was truncated above `maxPayloadBytes`. */
  truncated?: TruncatedPayloadFlags;
  metadata?: TraceMetadata;
  annotation?: TraceAnnotation;
  extra?: Record<string, unknown>;
};

export type Trace = {
  schemaVersion: 1;
  /** Package and version that wrote this trace (e.g. `@m4trix/tracing@0.12.2`); for debugging only. */
  writer?: string;
  traceId: string;
  rootRunId: string;
  projectId?: string;
  /** Groups the traces of one conversation or thread. */
  sessionId?: string;
  userId?: string;
  name: string;
  status: TraceStatus;
  startTime: string;
  endTime?: string;
  latencyMs?: number;
  tokens?: TraceTokens;
  costUsd?: number;
  runCount: number;
  /** Tags of the root run. */
  tags?: string[];
  /** True when any run in this trace had an input, output, or events payload truncated. */
  hasTruncatedPayloads?: boolean;
  /** True when pinned to outlive retention / DynamoDB TTL / S3 lifecycle rules. */
  keep?: boolean;
  remoteParent?: RemoteParent;
  metadata?: TraceMetadata;
  annotation?: TraceAnnotation;
};

export type PatchTraceAnnotationInput = {
  traceId: string;
  annotation: TraceAnnotation;
  merge?: boolean;
};

export type PatchRunAnnotationInput = {
  traceId: string;
  runId: string;
  annotation: TraceAnnotation;
  merge?: boolean;
};

export type ListTracesQuery = {
  projectId?: string;
  sessionId?: string;
  userId?: string;
  status?: Trace['status'];
  /** Only traces carrying every one of these tags. */
  tags?: string[];
  /** Filter by curation labels in `annotation.labels` (use `null` for "no label in group"). */
  labels?: LabelFilter;
  /** When set, filters to traces with or without truncated payloads. */
  hasTruncatedPayloads?: boolean;
  /** When set, filters to traces pinned/unpinned via the `keep` flag. */
  keep?: boolean;
  /** Only traces at least this slow. */
  minLatencyMs?: number;
  /** Only traces costing at least this much. */
  minCostUsd?: number;
  startAfter?: string;
  startBefore?: string;
  limit?: number;
  cursor?: string;
};

export type StructureStoreAdapter = {
  upsertTrace(trace: Trace): Promise<void>;
  upsertRun(run: TraceRun): Promise<void>;
  upsertRunBatch?(runs: TraceRun[]): Promise<void>;
  getTrace(traceId: string): Promise<TraceRecord | null>;
  listTraces(query?: ListTracesQuery): Promise<ListTracesResult>;
  patchTraceAnnotation(input: PatchTraceAnnotationInput): Promise<Trace | null>;
  patchRunAnnotation(input: PatchRunAnnotationInput): Promise<TraceRun | null>;
  getProjectTagGroups?(projectId: string): Promise<ProjectTagGroupsConfig | null>;
  putProjectTagGroups?(config: ProjectTagGroupsConfig): Promise<ProjectTagGroupsConfig>;
  setTraceKeep?(input: { traceId: string; keep: boolean }): Promise<Trace | null>;
};

export type PayloadStoreAdapter = {
  putJson(path: string, value: unknown): Promise<string>;
  getJson<T = unknown>(ref: string): Promise<T>;
  putStream?(path: string, body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<string>;
  getStream?(ref: string): Promise<ReadableStream<Uint8Array>>;
  /** Marks or clears a lifecycle-exemption keep tag on a stored payload (e.g. S3 object tag). */
  setKeepTag?(ref: string, keep: boolean): Promise<void>;
};

export type TraceRunNode = TraceRun & {
  children: TraceRunNode[];
};

export type ListTracesResult = {
  traces: Trace[];
  nextCursor?: string;
  /** Traces skipped because they were written with a newer schemaVersion than this reader supports. */
  skippedIncompatibleCount?: number;
};

export type TraceRecord = {
  trace: Trace;
  runs: TraceRun[];
};
