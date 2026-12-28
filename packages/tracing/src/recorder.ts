import { randomUUID } from 'node:crypto';
import {
  type AgentCandidateRun,
  isLangGraphGraphSerialized,
  resolveAgentFromAncestors,
} from './agent-context.js';
import { answerInTime, LONGEST_TIMER } from './answer-in-time.js';
import { addTokens, type CostCalculator } from './cost.js';
import { toTraceError } from './error-info.js';
import { DEFAULT_PROJECT_ID } from './labels.js';
import { DEFAULT_MIN_PART_BYTES, extractPayloadBlobs } from './payload-blobs.js';
import {
  DEFAULT_MAX_PAYLOAD_BYTES,
  isTruncatedPayload,
  type PayloadKind,
  type PayloadPolicy,
  type PayloadRedactor,
  preparePayload,
} from './payload-policy.js';
import { buildRecordTimeAnnotation, sanitizeRecordTimeLabels } from './record-labels.js';
import { alwaysSample, type Sampler } from './sampling.js';
import { CURRENT_SCHEMA_VERSION, TRACING_WRITER } from './schema.js';
import { formatTraceparent, otelSpanId, otelTraceId, parseTraceparent } from './trace-context.js';
import type { TraceStore } from './trace-store.js';
import type {
  LabelValue,
  RemoteParent,
  TagGroupDefinition,
  Trace,
  TraceAgentRef,
  TraceAnnotation,
  TraceEvent,
  TraceLabels,
  TraceMetadata,
  TraceRun,
  TraceRunType,
  TraceTokens,
  TruncatedPayloadFlags,
} from './types.js';

export type RunNameContext = {
  type: TraceRunType;
  name: string;
  metadata?: TraceMetadata;
  tags?: string[];
  model?: string;
  provider?: string;
  parent?: {
    type: TraceRunType;
    name: string;
    metadata?: TraceMetadata;
  };
  agent?: TraceAgentRef;
};

/** Returns a custom display name for a run, or `undefined` to keep the default name. */
export type RunNamer = (run: RunNameContext) => string | undefined;

export type TracerOptions = {
  /**
   * Called when tracing work fails or data is dropped. Tracing never throws into the traced
   * application; this is where its failures surface. Defaults to `console.warn`, at most once a
   * minute per kind of failure.
   */
  onError?: (failure: TracerFailure) => void;
  /** Decides at each root run whether to record its trace. Defaults to recording every trace. */
  sampler?: Sampler;
  /** Rewrites payloads before they are stored, e.g. to remove PII. */
  redact?: PayloadRedactor;
  /** Payloads larger than this (as JSON) are stored as a truncated preview. Defaults to 4 MiB. */
  maxPayloadBytes?: number;
  /**
   * Extract base64 images (`image/*`) and PDFs (`application/pdf`) into content-addressed blobs
   * under `traces/<traceId>/payloads/_blobs/` before size-checking payloads. Defaults to `true`.
   */
  extractMediaBlobs?: boolean;
  /**
   * Deduplicate repeated large payload parts (tool definitions, system prompts, individual
   * message objects) into content-addressed blobs per trace. Defaults to `true`.
   */
  dedupePayloadParts?: boolean;
  /** Minimum canonical JSON byte size for a payload part to be deduplicated. Defaults to 1024. */
  minPartBytes?: number;
  /**
   * Upper bound on runs held in memory. When the store cannot keep up, the oldest traces are
   * dropped (and reported) instead of growing without limit: finished traces waiting to be written
   * first, running ones only if that is not enough. Defaults to 10 000.
   */
  maxBufferedRuns?: number;
  /** Events kept per run; later ones are counted and dropped. Defaults to 1 000. */
  maxEventsPerRun?: number;
  /** Prices model calls that report tokens but no cost. */
  cost?: CostCalculator;
  /**
   * Customizes recorded run names (for example naming chat-model runs from `metadata.modelRole` or
   * `tags`). Returning `undefined` or an empty string keeps the default name.
   */
  nameRun?: RunNamer;
  /**
   * Flush on its own: once a trace has finished, every {@link TracerOptions.flushIntervalMs} while
   * traces go on, and again after a flush that failed, with backoff (1 s up to 30 s). Defaults to
   * `true`.
   */
  autoFlush?: boolean;
  /**
   * How long a run may wait to be written while its trace goes on, in milliseconds. This much is
   * lost when the process dies. Defaults to 5 000; `Infinity` waits until the trace has finished.
   */
  flushIntervalMs?: number;
  /**
   * How long to wait for one answer of the store, in milliseconds. After that the write counts as
   * failed: runs and traces are written again later, a payload is dropped. Defaults to 60 000;
   * `Infinity` waits for as long as it takes.
   */
  storeTimeoutMs?: number;
  /**
   * Record-time curation labels applied to every root trace recorded by this tracer.
   * Individual root runs can override or suppress a key (with `null`, `''`, or `[]`).
   */
  defaultLabels?: TraceLabels;
};

export type TracerFailureKind =
  | 'payload'
  | 'redact'
  | 'flush'
  | 'dropped'
  | 'hook'
  | 'label'
  | 'internal';

export type TracerFailure = {
  kind: TracerFailureKind;
  message: string;
  error?: unknown;
  traceId?: string;
  runId?: string;
};

export type TracerStats = {
  /** Traces held in memory: running, or finished but not yet written. */
  activeTraces: number;
  /** Runs held in memory. */
  bufferedRuns: number;
  /** Runs waiting for the next flush. */
  pendingRuns: number;
  droppedTraces: number;
  droppedRuns: number;
  droppedEvents: number;
  sampledOutTraces: number;
  failedFlushes: number;
  failedPayloads: number;
};

export type StartRunInput = {
  /** Defaults to a new UUID. */
  runId?: string;
  parentRunId?: string;
  type: TraceRunType;
  name: string;
  input?: unknown;
  /** Scalar values are kept; `projectId`, `sessionId`, `userId` and `traceparent` are lifted out. */
  metadata?: Record<string, unknown>;
  tags?: string[];
  model?: string;
  provider?: string;
  extra?: Record<string, unknown>;
  /** Root runs only: overrides the matching `metadata` keys. */
  projectId?: string;
  sessionId?: string;
  userId?: string;
  /** Root runs only: W3C `traceparent` of an upstream caller this trace continues. */
  traceparent?: string;
  /**
   * Record-time curation labels. On root runs, merged with `TracerOptions.defaultLabels` (passing
   * `null`, `''`, or `[]` suppresses a default key) and attached to `Trace.annotation`. On child
   * runs, attached to `TraceRun.annotation`.
   */
  labels?: TraceLabels | Record<string, LabelValue | null | undefined>;
  /**
   * The run with this `runId` goes on here: another process had it, which is gone or has handed it
   * over. What that one has stored of the trace is kept, and counts. What it has left open is ended
   * with the trace, as cancelled, with `extra.closeReason = 'process_gone'`.
   */
  resumed?: boolean;
};

/** Options for {@link Tracer.close}. */
export type CloseTracerOptions = {
  /**
   * Milliseconds to wait for currently open runs to finish before cancelling leftovers and
   * flushing. Defaults to `0` (cancel leftovers immediately).
   */
  graceMs?: number;
};

export type EndRunInput = {
  output?: unknown;
  /** Ends the run as failed. */
  error?: unknown;
  /** Ends the run as cancelled (aborted, not failed). Ignored when `error` is set. */
  cancelled?: boolean;
  tokens?: TraceTokens;
  /** The model that served the call, if it differs from the one given at start. */
  model?: string;
  /** Overrides the {@link TracerOptions.cost} calculator. */
  costUsd?: number;
  /**
   * The run is not over: another process has it now, and records how it ends. What was recorded
   * inside of it here is still written. Nothing else in this input counts then.
   */
  goesOnElsewhere?: boolean;
};

/** A started run. Every method is safe to call more than once and never throws. */
export type RunHandle = {
  readonly runId: string;
  /** `false` when the run's trace was sampled out, so nothing about it is stored. */
  readonly recorded: boolean;
  end(result?: EndRunInput): Promise<void>;
  addEvent(name: string, data?: unknown): void;
  /** `traceparent` header for calls this run makes to other services. */
  traceparent(): string | undefined;
};

type RunState = {
  run: TraceRun;
  startedAtMs: number;
  started: Promise<void>;
  events: TraceEvent[];
  ended: boolean;
  firstTokenAtMs?: number;
  isLangGraphGraph: boolean;
  unvalidatedRecordTimeLabels?: TraceLabels;
  /** Another process has begun it. */
  isResumed?: boolean;
  /** Another process has it now: that one writes its record, and that of the trace if it is the root. */
  isElsewhere?: boolean;
};

type RootAttributes = {
  projectId?: string;
  sessionId?: string;
  userId?: string;
  remoteParent?: RemoteParent;
};

type TraceState = {
  runs: Map<string, RunState>;
  running: number;
  rootRunId?: string;
  root?: RootAttributes;
  traceAnnotation?: TraceAnnotation;
  traceLabelTimestamp?: string;
  unvalidatedRecordTimeLabels?: TraceLabels;
  writtenBlobHashes: Set<string>;
  /** When it went on here, for one that another process has begun. */
  resumedAtMs?: number;
  /** All runs that the store had of such a trace when it was read. */
  earlier?: Map<string, TraceRun>;
};

const DEFAULT_MAX_BUFFERED_RUNS = 10_000;
const MIN_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;
const WARN_INTERVAL_MS = 60_000;
const TAG_GROUPS_CACHE_TTL_MS = 60_000;
const DEFAULT_MAX_EVENTS_PER_RUN = 1_000;
const DEFAULT_STORE_TIMEOUT_MS = 60_000;
const DEFAULT_FLUSH_INTERVAL_MS = 5_000;
/** Runs in one write, so that a long backlog is not one that takes longer than the store may. */
const RUNS_PER_WRITE = 200;
const TRACES_AT_ONCE = 20;
const MAX_UNSAMPLED_RUNS = 100_000;
const LIFTED_METADATA_KEYS = new Set(['projectId', 'sessionId', 'userId', 'traceparent']);

/**
 * Framework-neutral core of the tracer: turns run starts and ends into trace records and writes
 * them to a {@link TraceStore}. Nothing here throws or rejects into the caller; failures go to
 * `onError` and are counted in {@link TracerStats}.
 *
 * A trace stays in memory until none of its runs is running and a flush has written it.
 */
export class TraceRecorder {
  private readonly traces = new Map<string, TraceState>();
  private readonly runTraceIds = new Map<string, string>();
  private readonly pendingRuns = new Map<string, TraceRun>();
  private readonly dirtyTraceIds = new Set<string>();
  /** Runs of sampled-out traces, with the OpenTelemetry trace id they would have had. */
  private readonly unsampledRuns = new Map<string, string>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly tagGroupsCache = new Map<
    string,
    { groups: readonly TagGroupDefinition[] | null; expiresAtMs: number }
  >();
  private flushQueue: Promise<void> = Promise.resolve();
  /** The flush that waits for the one going on: it writes all that is recorded until it begins. */
  private nextFlush: Promise<void> | undefined;
  private isAutoFlushWaiting = false;
  private bufferedRuns = 0;
  private retryDelayMs = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private readonly idleWaiters = new Set<() => void>();

  private readonly onError: (failure: TracerFailure) => void;
  private readonly sampler: Sampler;
  private readonly payloadPolicy: PayloadPolicy;
  private readonly extractMediaBlobs: boolean;
  private readonly dedupePayloadParts: boolean;
  private readonly minPartBytes: number;
  private readonly maxBufferedRuns: number;
  private readonly maxEventsPerRun: number;
  private readonly cost: CostCalculator | undefined;
  private readonly nameRun: RunNamer | undefined;
  private readonly autoFlush: boolean;
  private readonly storeTimeoutMs: number;
  private readonly flushIntervalMs: number;
  private readonly defaultLabels: TraceLabels | undefined;
  private readonly counters = {
    droppedTraces: 0,
    droppedRuns: 0,
    droppedEvents: 0,
    sampledOutTraces: 0,
    failedFlushes: 0,
    failedPayloads: 0,
  };

  constructor(
    private readonly traceStore: TraceStore,
    options: TracerOptions = {},
  ) {
    this.onError = options.onError ?? throttledWarn();
    this.sampler = options.sampler ?? alwaysSample;
    this.payloadPolicy = {
      redact: options.redact,
      maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
    };
    this.extractMediaBlobs = options.extractMediaBlobs ?? true;
    this.dedupePayloadParts = options.dedupePayloadParts ?? true;
    this.minPartBytes = Math.max(0, options.minPartBytes ?? DEFAULT_MIN_PART_BYTES);
    this.maxBufferedRuns = Math.max(1, options.maxBufferedRuns ?? DEFAULT_MAX_BUFFERED_RUNS);
    this.maxEventsPerRun = Math.max(0, options.maxEventsPerRun ?? DEFAULT_MAX_EVENTS_PER_RUN);
    this.cost = options.cost;
    this.nameRun = options.nameRun;
    this.autoFlush = options.autoFlush ?? true;
    this.storeTimeoutMs = positive(options.storeTimeoutMs, DEFAULT_STORE_TIMEOUT_MS);
    this.flushIntervalMs = positive(options.flushIntervalMs, DEFAULT_FLUSH_INTERVAL_MS);

    const sanitizedDefaults = sanitizeRecordTimeLabels(options.defaultLabels);
    for (const err of sanitizedDefaults.errors) {
      this.report({
        kind: 'label',
        message: `Dropped invalid default label "${err.group}": ${err.message}`,
        error: err.error,
      });
    }
    this.defaultLabels =
      Object.keys(sanitizedDefaults.valid).length > 0 ? sanitizedDefaults.valid : undefined;
  }

  stats(): TracerStats {
    return {
      activeTraces: this.traces.size,
      bufferedRuns: this.bufferedRuns,
      pendingRuns: this.pendingRuns.size,
      ...this.counters,
    };
  }

  /** Starts a run; `done` settles once its input is stored. */
  start(input: StartRunInput): { handle: RunHandle; done: Promise<void> } {
    const runId = input.runId ?? randomUUID();
    try {
      const recorded = this.startRun(runId, input);
      return {
        handle: this.handle(runId, recorded),
        done: recorded ? this.readiness(runId) : done,
      };
    } catch (error) {
      this.report({ kind: 'internal', message: 'Failed to start a run', error, runId });
      return { handle: this.handle(runId, false), done };
    }
  }

  end(runId: string, result: EndRunInput = {}): Promise<void> {
    return this.track(
      this.endRun(runId, result).catch((error: unknown) => {
        this.report({ kind: 'internal', message: 'Failed to end a run', error, runId });
      }),
    );
  }

  addEvent(runId: string, name: string, data?: unknown): void {
    const runState = this.locate(runId)?.runState;
    if (!runState || runState.ended) return;
    if (runState.events.length >= this.maxEventsPerRun) {
      this.counters.droppedEvents += 1;
      return;
    }
    runState.events.push({ name, time: new Date().toISOString(), data });
  }

  markFirstToken(runId: string): void {
    const runState = this.locate(runId)?.runState;
    if (runState && runState.firstTokenAtMs === undefined) runState.firstTokenAtMs = Date.now();
  }

  traceparent(runId: string): string | undefined {
    // Sampled-out runs still propagate, so services downstream can follow the decision.
    const unsampledTraceId = this.unsampledRuns.get(runId);
    if (unsampledTraceId) {
      return formatTraceparent({
        traceId: unsampledTraceId,
        spanId: otelSpanId(runId),
        sampled: false,
      });
    }
    const located = this.locate(runId);
    if (!located) return undefined;
    const { state, traceId } = located;
    return formatTraceparent({
      traceId: otelTraceId({ traceId, remoteParent: state.root?.remoteParent }),
      spanId: otelSpanId(runId),
      sampled: true,
    });
  }

  /**
   * Writes pending runs and traces. Flushes run one at a time so an older snapshot can never land
   * after a newer one; records from a failed flush are queued again for the next one. (Only a write
   * that was given up, as the store did not answer in time, may still land later.)
   */
  flush(): Promise<void> {
    this.nextFlush ??= this.flushQueue
      .then(() => {
        this.nextFlush = undefined;
        return this.flushPending();
      })
      .catch((error: unknown) => {
        this.report({ kind: 'internal', message: 'Flush failed unexpectedly', error });
      });
    this.flushQueue = this.nextFlush;
    return this.nextFlush;
  }

  /** Flushes after the one going on. If that fails, its retry takes along what is new. */
  private flushNext(): void {
    if (this.isAutoFlushWaiting) return;
    this.isAutoFlushWaiting = true;
    void this.flushQueue.then(() => {
      this.isAutoFlushWaiting = false;
      if (!this.closed && !this.retryTimer) void this.flush();
    });
  }

  /**
   * Waits up to `graceMs` for open runs to finish, ends any still-open runs as `cancelled`
   * (with `extra.closeReason = 'open_at_close'`), clears retry timers, and performs a final flush.
   * Safe to call multiple times; runs started after closing are ignored.
   */
  close(options: CloseTracerOptions = {}): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.closeInternal(options);
    }
    return this.closePromise;
  }

  private async closeInternal(options: CloseTracerOptions): Promise<void> {
    const graceMs = Math.max(0, options.graceMs ?? 0);
    if (graceMs > 0 && this.hasOpenRuns()) {
      await this.waitForOpenRuns(graceMs);
    }

    this.closed = true;
    this.clearRetry();

    const leftoverEnds: Promise<void>[] = [];
    for (const state of this.traces.values()) {
      for (const [runId, runState] of state.runs) {
        if (!runState.ended) {
          leftoverEnds.push(
            this.track(
              this.endRun(runId, { cancelled: true }, 'open_at_close').catch((error: unknown) => {
                this.report({
                  kind: 'internal',
                  message: 'Failed to close open run',
                  error,
                  runId,
                });
              }),
            ),
          );
        }
      }
    }
    if (leftoverEnds.length > 0) {
      await Promise.all(leftoverEnds);
    }

    await this.flush();
  }

  private hasOpenRuns(): boolean {
    for (const state of this.traces.values()) {
      if (state.running > 0) return true;
    }
    return false;
  }

  private waitForOpenRuns(graceMs: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.idleWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, graceMs);
      timer.unref?.();
      this.idleWaiters.add(finish);
      if (!this.hasOpenRuns()) finish();
    });
  }

  private notifyIfIdle(): void {
    if (this.idleWaiters.size === 0 || this.hasOpenRuns()) return;
    for (const waiter of [...this.idleWaiters]) waiter();
  }

  private startRun(runId: string, input: StartRunInput): boolean {
    if (this.closed) return false;
    if (this.runTraceIds.has(runId)) {
      if (input.resumed) this.takeBack(runId);
      return true;
    }
    const unsampledParent = input.parentRunId && this.unsampledRuns.get(input.parentRunId);
    if (unsampledParent) {
      this.markUnsampled(runId, unsampledParent);
      return false;
    }

    const parentTraceId = input.parentRunId ? this.runTraceIds.get(input.parentRunId) : undefined;
    // A parent we never saw is usually a root already released from memory, and a root's run id
    // is its trace id; anything else still lands in the store under that id.
    const traceId = parentTraceId ?? input.parentRunId ?? runId;
    const metadata = toTraceMetadata(input.metadata);
    const root = input.parentRunId ? undefined : readRootAttributes(input);

    if (root && !this.sample({ traceId, input, metadata, remoteParent: root.remoteParent })) {
      this.counters.sampledOutTraces += 1;
      this.markUnsampled(runId, otelTraceId({ traceId, remoteParent: root.remoteParent }));
      return false;
    }

    let state = this.traces.get(traceId);
    if (!state) {
      state = { runs: new Map(), running: 0, writtenBlobHashes: new Set() };
      this.traces.set(traceId, state);
    }

    const startedAtMs = Date.now();
    const startTime = new Date(startedAtMs).toISOString();
    if (input.resumed) markResumed(state, startedAtMs);

    let runAnnotation: TraceAnnotation | undefined;
    let runUnvalidatedLabels: TraceLabels | undefined;

    if (root) {
      state.rootRunId = runId;
      state.root = root;
      const mergedRootLabels = mergeRawLabels(this.defaultLabels, input.labels);
      if (mergedRootLabels) {
        const { valid, errors } = sanitizeRecordTimeLabels(mergedRootLabels);
        for (const err of errors) {
          this.report({
            kind: 'label',
            message: `Dropped invalid trace label "${err.group}": ${err.message}`,
            error: err.error,
            traceId,
            runId,
          });
        }
        const traceAnnotation = buildRecordTimeAnnotation(valid, startTime);
        state.traceAnnotation = traceAnnotation;
        state.traceLabelTimestamp = traceAnnotation ? startTime : undefined;
        state.unvalidatedRecordTimeLabels = traceAnnotation ? valid : undefined;
      }
    } else if (input.labels !== undefined) {
      const { valid, errors } = sanitizeRecordTimeLabels(input.labels);
      for (const err of errors) {
        this.report({
          kind: 'label',
          message: `Dropped invalid run label "${err.group}": ${err.message}`,
          error: err.error,
          traceId,
          runId,
        });
      }
      runAnnotation = buildRecordTimeAnnotation(valid, startTime);
      runUnvalidatedLabels = runAnnotation ? valid : undefined;
    }

    const isLangGraphGraph = isLangGraphGraphSerialized(input.extra);
    const { parentSummary, ancestors } = this.collectLiveAncestors(runId, input.parentRunId);
    const tags = input.tags && input.tags.length > 0 ? [...input.tags] : undefined;
    const defaultName = input.name || input.type;
    const agent = resolveAgentFromAncestors(
      {
        runId,
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        type: input.type,
        name: defaultName,
        ...(metadata ? { metadata } : {}),
        ...(input.extra ? { extra: input.extra } : {}),
        isLangGraphGraph,
      },
      ancestors,
    );

    const name = this.resolveRunName(traceId, runId, {
      type: input.type,
      name: defaultName,
      ...(metadata ? { metadata } : {}),
      ...(tags ? { tags: [...tags] } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(parentSummary ? { parent: parentSummary } : {}),
      ...(agent ? { agent: { ...agent } } : {}),
    });

    const extra = this.redactExtra(traceId, runId, input.type, name, input.extra);

    const run: TraceRun = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      writer: TRACING_WRITER,
      traceId,
      runId,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      type: input.type,
      name,
      ...(agent ? { agent } : {}),
      status: 'running',
      startTime,
      ...(input.model ? { model: input.model } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(tags ? { tags } : {}),
      ...(metadata ? { metadata } : {}),
      ...(runAnnotation ? { annotation: runAnnotation } : {}),
      ...(extra ? { extra } : {}),
    };
    const runState: RunState = {
      run,
      startedAtMs,
      started: done,
      events: [],
      ended: false,
      isLangGraphGraph,
      ...(runUnvalidatedLabels ? { unvalidatedRecordTimeLabels: runUnvalidatedLabels } : {}),
      ...(input.resumed ? { isResumed: true } : {}),
    };
    state.runs.set(runId, runState);
    state.running += 1;
    this.runTraceIds.set(runId, traceId);
    this.bufferedRuns += 1;
    this.markPending(traceId, run);

    if (input.input !== undefined) {
      runState.started = this.track(
        this.storePayload(run, 'input', input.input).then(({ ref, truncated }) => {
          if (!ref) return;
          const nextTruncated = truncated
            ? { ...runState.run.truncated, input: true }
            : runState.run.truncated;
          this.update(traceId, runState, {
            ...runState.run,
            inputRef: ref,
            ...(nextTruncated ? { truncated: nextTruncated } : {}),
          });
        }),
      );
    }

    this.enforceBufferLimit(traceId);
    return true;
  }

  /** A run that went on elsewhere is here again, and still known. */
  private takeBack(runId: string): void {
    const located = this.locate(runId);
    if (!located?.runState.isElsewhere) return;
    const { traceId, state, runState } = located;
    Object.assign(runState, { isElsewhere: false, isResumed: true, ended: false });
    state.running += 1;
    markResumed(state, Date.now());
    this.markPending(traceId, runState.run);
  }

  private async endRun(runId: string, result: EndRunInput, closeReason?: string): Promise<void> {
    if (this.unsampledRuns.delete(runId)) return;
    const located = this.locate(runId);
    if (!located || located.runState.ended) return;
    const { runState, state, traceId } = located;
    runState.ended = true;
    state.running -= 1;
    if (result.goesOnElsewhere) {
      runState.isElsewhere = true;
      this.markPending(traceId, runState.run);
      this.settle(state);
      return;
    }
    const endedAtMs = Date.now();

    await runState.started;
    const failed = result.error !== undefined;
    const [outputResult, eventsResult] = await Promise.all([
      result.output === undefined
        ? undefined
        : this.storePayload(runState.run, 'output', result.output),
      runState.events.length === 0
        ? undefined
        : this.storePayload(runState.run, 'events', runState.events),
    ]);

    const current = runState.run;
    const model = result.model ?? current.model;
    const costUsd = result.costUsd ?? this.price(current, model, result.tokens);
    const extra = closeReason ? { ...current.extra, closeReason } : current.extra;
    const truncated: TruncatedPayloadFlags | undefined =
      current.truncated || outputResult?.truncated || eventsResult?.truncated
        ? {
            ...current.truncated,
            ...(outputResult?.truncated ? { output: true } : {}),
            ...(eventsResult?.truncated ? { events: true } : {}),
          }
        : undefined;
    this.update(traceId, runState, {
      ...current,
      status: failed ? 'error' : result.cancelled ? 'cancelled' : 'success',
      endTime: new Date(endedAtMs).toISOString(),
      latencyMs: endedAtMs - runState.startedAtMs,
      ...(runState.firstTokenAtMs !== undefined
        ? { timeToFirstTokenMs: runState.firstTokenAtMs - runState.startedAtMs }
        : {}),
      ...(model ? { model } : {}),
      ...(result.tokens ? { tokens: result.tokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(outputResult?.ref ? { outputRef: outputResult.ref } : {}),
      ...(eventsResult?.ref ? { eventsRef: eventsResult.ref } : {}),
      ...(truncated ? { truncated } : {}),
      ...(failed ? { error: toTraceError(result.error) } : {}),
      ...(extra ? { extra } : {}),
    });
    this.settle(state);
  }

  /** After the end of a run: writes the trace when that was the last one. */
  private settle(state: TraceState): void {
    this.notifyIfIdle();
    if (this.autoFlush && state.running === 0 && state.rootRunId !== undefined) this.flushNext();
  }

  private async flushPending(): Promise<void> {
    await Promise.all([...this.inFlight]);
    await this.validatePendingLabels();
    const { runs, traceIds, traces } = await this.takePending();

    let written = 0;
    try {
      for (; written < runs.length; written += RUNS_PER_WRITE) {
        const part = runs.slice(written, written + RUNS_PER_WRITE);
        await this.inTime('upsertRunBatch', this.traceStore.upsertRunBatch(part));
      }
      for (let index = 0; index < traces.length; index += TRACES_AT_ONCE) {
        const part = traces.slice(index, index + TRACES_AT_ONCE);
        // All have to answer, also when one fails: none may land after a newer version of it.
        const answers = await Promise.allSettled(
          part.map(async (trace) => {
            await this.inTime('upsertTrace', this.traceStore.upsertTrace(trace));
          }),
        );
        for (const answer of answers) if (answer.status === 'rejected') throw answer.reason;
      }
    } catch (error) {
      this.requeue(runs.slice(written), traceIds);
      this.counters.failedFlushes += 1;
      this.report({ kind: 'flush', message: 'Failed to write traces; will retry', error });
      this.scheduleRetry();
      return;
    }

    // Writing works again: stop backing off, and let finished traces flush right away.
    this.retryDelayMs = 0;
    this.clearRetry();
    this.releaseFinished(traceIds);
  }

  /** What a flush has to write. What comes later is for the next one. */
  private async takePending(): Promise<{ runs: TraceRun[]; traceIds: string[]; traces: Trace[] }> {
    const read = new Set<string>();
    for (let next = this.tracesToRead(read); next.length > 0; next = this.tracesToRead(read)) {
      for (const traceId of next) read.add(traceId);
      await Promise.all(next.map((traceId) => this.readEarlier(traceId)));
    }
    for (const traceId of read) this.joinEarlier(traceId);

    const runs = [...this.pendingRuns.values()].filter(
      ({ runId }) => !this.locate(runId)?.runState.isElsewhere,
    );
    const traceIds = [...this.dirtyTraceIds];
    this.pendingRuns.clear();
    this.dirtyTraceIds.clear();
    this.clearFlushTimer();
    return {
      runs,
      traceIds,
      traces: traceIds.flatMap((traceId) => this.buildTrace(traceId) ?? []),
    };
  }

  /**
   * Traces that other processes have begun. What the store has of them is read before anything of it
   * is overwritten, and once more when they are over: the process before may write a little longer.
   */
  private tracesToRead(read: ReadonlySet<string>): string[] {
    return [...this.dirtyTraceIds].filter((traceId) => {
      const state = this.traces.get(traceId);
      if (state?.resumedAtMs === undefined || isElsewhere(state)) return false;
      return !state.earlier || (state.running === 0 && !read.has(traceId));
    });
  }

  private async readEarlier(traceId: string): Promise<void> {
    let runs: readonly TraceRun[] | undefined;
    try {
      const record = await this.inTime('getTrace', this.traceStore.getTrace(traceId));
      runs = record?.runs ?? [];
    } catch (error) {
      const message = 'Could not read what another process has recorded of a trace';
      this.report({ kind: 'flush', message, error, traceId });
    }
    const state = this.traces.get(traceId);
    if (state && (runs || !state.earlier)) {
      state.earlier = new Map(runs?.map((run) => [run.runId, run]));
    }
  }

  /** Completes a trace that goes on here with what other processes have recorded of it. */
  private joinEarlier(traceId: string): void {
    const state = this.traces.get(traceId);
    if (!state?.earlier) return;
    const { earlier, runs, resumedAtMs = 0 } = state;
    for (const [runId, runState] of runs) {
      if (!runState.isResumed) continue;
      const stored = earlier.get(runId);
      // The process before may not have come to write the root, but only what it did in it.
      const begun = runId === state.rootRunId ? earlier.values() : stored ? [stored] : [];
      for (const { startTime } of begun) {
        runState.startedAtMs = Math.min(runState.startedAtMs, Date.parse(startTime));
      }
      this.update(traceId, runState, takeUp(runState.run, runState.startedAtMs, stored));
    }
    if (state.running > 0) return;
    for (const [runId, run] of earlier) {
      if (run.status !== 'running' || runs.has(runId)) continue;
      const closed = closeLeftOpen(run, resumedAtMs);
      earlier.set(runId, closed);
      this.pendingRuns.set(runId, closed);
    }
  }

  /** Has what is pending written soon, though its trace goes on: a process may die at any time. */
  private scheduleFlush(): void {
    if (this.closed || !this.autoFlush || this.flushTimer) return;
    if (this.flushIntervalMs > LONGEST_TIMER) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flushNext();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private clearRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  /** Retries a failed flush with exponential backoff, without keeping the process alive. */
  private scheduleRetry(): void {
    if (this.closed || !this.autoFlush || this.retryTimer) return;
    this.retryDelayMs = Math.min(
      MAX_RETRY_DELAY_MS,
      Math.max(MIN_RETRY_DELAY_MS, this.retryDelayMs * 2),
    );
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.flush();
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
  }

  /** Puts records back unless a newer version was queued while the failed write was in flight. */
  private requeue(runs: TraceRun[], traceIds: string[]): void {
    for (const run of runs) {
      if (!this.traces.has(run.traceId) || this.pendingRuns.has(run.runId)) continue;
      this.pendingRuns.set(run.runId, run);
    }
    for (const traceId of traceIds) {
      if (this.traces.has(traceId)) this.dirtyTraceIds.add(traceId);
    }
  }

  /** Drops written traces that have no running runs and no changes since they were written. */
  private releaseFinished(traceIds: string[]): void {
    for (const traceId of traceIds) {
      const state = this.traces.get(traceId);
      if (!state || state.running > 0 || this.dirtyTraceIds.has(traceId)) continue;
      this.forget(traceId, state);
    }
  }

  /**
   * Drops the oldest traces once more runs are buffered than allowed. Finished traces waiting to
   * be written go first: they are what piles up while the store is down. Running traces are only
   * dropped when that is not enough, and the trace being recorded never is.
   */
  private enforceBufferLimit(currentTraceId: string): void {
    for (const finished of [true, false]) {
      for (const [traceId, state] of this.traces) {
        if (this.bufferedRuns <= this.maxBufferedRuns) return;
        if (traceId === currentTraceId || (state.running === 0) !== finished) continue;
        this.drop(traceId, state);
      }
    }
  }

  private drop(traceId: string, state: TraceState): void {
    this.forget(traceId, state);
    this.notifyIfIdle();
    for (const runId of state.runs.keys()) this.pendingRuns.delete(runId);
    this.dirtyTraceIds.delete(traceId);
    this.counters.droppedTraces += 1;
    this.counters.droppedRuns += state.runs.size;
    this.report({
      kind: 'dropped',
      message: `Dropped ${state.running > 0 ? 'running' : 'finished'} trace with ${state.runs.size} runs: more than ${this.maxBufferedRuns} runs buffered`,
      traceId,
    });
  }

  private forget(traceId: string, state: TraceState): void {
    this.traces.delete(traceId);
    this.bufferedRuns -= state.runs.size;
    for (const runId of state.runs.keys()) this.runTraceIds.delete(runId);
  }

  /** Records a newer snapshot of a run, unless its trace was dropped in the meantime. */
  private update(traceId: string, runState: RunState, run: TraceRun): void {
    if (this.traces.get(traceId)?.runs.get(run.runId) !== runState) return;
    runState.run = run;
    this.markPending(traceId, run);
  }

  private markPending(traceId: string, run: TraceRun): void {
    this.pendingRuns.set(run.runId, run);
    this.dirtyTraceIds.add(traceId);
    this.scheduleFlush();
  }

  /** Summarizes a trace from its root run, adding up usage and cost across all runs. */
  private buildTrace(traceId: string): Trace | undefined {
    const state = this.traces.get(traceId);
    const root = state?.rootRunId ? state.runs.get(state.rootRunId)?.run : undefined;
    if (!state || !root || isElsewhere(state)) return undefined;
    const runs = [...state.runs.values()].map(({ run }) => run);
    for (const [runId, run] of state.earlier ?? []) if (!state.runs.has(runId)) runs.push(run);

    let tokens: TraceTokens | undefined;
    let costUsd: number | undefined;
    let failed = false;
    let hasTruncatedPayloads = false;
    for (const run of runs) {
      if (run.tokens) tokens = addTokens(tokens, run.tokens);
      if (run.costUsd !== undefined) costUsd = (costUsd ?? 0) + run.costUsd;
      if (run.status === 'error') failed = true;
      if (run.truncated && (run.truncated.input || run.truncated.output || run.truncated.events)) {
        hasTruncatedPayloads = true;
      }
    }
    const attributes = state.root ?? {};

    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      writer: TRACING_WRITER,
      traceId,
      rootRunId: root.runId,
      ...(attributes.projectId ? { projectId: attributes.projectId } : {}),
      ...(attributes.sessionId ? { sessionId: attributes.sessionId } : {}),
      ...(attributes.userId ? { userId: attributes.userId } : {}),
      name: root.name,
      status: failed ? 'error' : root.status,
      startTime: root.startTime,
      ...(root.endTime ? { endTime: root.endTime } : {}),
      ...(root.latencyMs !== undefined ? { latencyMs: root.latencyMs } : {}),
      ...(tokens ? { tokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      runCount: runs.length,
      ...(root.tags ? { tags: root.tags } : {}),
      ...(hasTruncatedPayloads ? { hasTruncatedPayloads: true } : {}),
      ...(attributes.remoteParent ? { remoteParent: attributes.remoteParent } : {}),
      ...(root.metadata ? { metadata: root.metadata } : {}),
      ...(state.traceAnnotation ? { annotation: state.traceAnnotation } : {}),
    };
  }

  /** Walks the in-memory `parentRunId` chain (`[parent, grandparent, ..., root]`, cycle-safe). */
  private collectLiveAncestors(
    runId: string,
    parentRunId: string | undefined,
  ): {
    parentSummary: RunNameContext['parent'];
    ancestors: AgentCandidateRun[];
  } {
    const ancestors: AgentCandidateRun[] = [];
    let parentSummary: RunNameContext['parent'];
    if (!parentRunId) return { parentSummary, ancestors };

    const visited = new Set<string>([runId]);
    let currentParentId: string | undefined = parentRunId;

    while (currentParentId && !visited.has(currentParentId)) {
      const parentRunState: RunState | undefined = this.locate(currentParentId)?.runState;
      if (!parentRunState) break;
      visited.add(currentParentId);
      const parentRun: TraceRun = parentRunState.run;
      if (!parentSummary) {
        parentSummary = {
          type: parentRun.type,
          name: parentRun.name,
          ...(parentRun.metadata ? { metadata: { ...parentRun.metadata } } : {}),
        };
      }
      ancestors.push({
        runId: parentRun.runId,
        ...(parentRun.parentRunId ? { parentRunId: parentRun.parentRunId } : {}),
        type: parentRun.type,
        name: parentRun.name,
        ...(parentRun.metadata ? { metadata: parentRun.metadata } : {}),
        ...(parentRun.extra ? { extra: parentRun.extra } : {}),
        isLangGraphGraph: parentRunState.isLangGraphGraph,
        ...(parentRun.agent ? { agent: parentRun.agent } : {}),
      });
      currentParentId = parentRun.parentRunId;
    }

    return { parentSummary, ancestors };
  }

  /**
   * Lazily validates pending record-time labels against store-configured project tag groups
   * (coercing `multiple: true` strings into arrays and dropping disallowed custom values).
   */
  private async validatePendingLabels(): Promise<void> {
    if (!this.traceStore.structureStoreAdapter.getProjectTagGroups) return;

    const checkedProjects = new Set<string>();
    const projectGroups = new Map<string, readonly TagGroupDefinition[] | null>();

    for (;;) {
      const projectsToFetch = new Set<string>();

      for (const traceId of this.dirtyTraceIds) {
        const state = this.traces.get(traceId);
        if (!state?.unvalidatedRecordTimeLabels) continue;
        const projectId = state.root?.projectId?.trim() || DEFAULT_PROJECT_ID;
        if (!checkedProjects.has(projectId)) projectsToFetch.add(projectId);
      }

      for (const run of this.pendingRuns.values()) {
        const located = this.locate(run.runId);
        if (!located?.runState.unvalidatedRecordTimeLabels) continue;
        const projectId = located.state.root?.projectId?.trim() || DEFAULT_PROJECT_ID;
        if (!checkedProjects.has(projectId)) projectsToFetch.add(projectId);
      }

      if (projectsToFetch.size === 0) break;

      await Promise.all(
        [...projectsToFetch].map(async (projectId) => {
          checkedProjects.add(projectId);
          projectGroups.set(projectId, await this.resolveProjectTagGroups(projectId));
        }),
      );
    }

    if (projectGroups.size === 0) return;

    for (const traceId of this.dirtyTraceIds) {
      const state = this.traces.get(traceId);
      if (!state?.unvalidatedRecordTimeLabels) continue;
      const projectId = state.root?.projectId?.trim() || DEFAULT_PROJECT_ID;
      const groups = projectGroups.get(projectId);
      if (!groups) continue;

      const { valid, errors } = sanitizeRecordTimeLabels(state.unvalidatedRecordTimeLabels, groups);
      for (const err of errors) {
        this.report({
          kind: 'label',
          message: `Dropped invalid trace label "${err.group}": ${err.message}`,
          error: err.error,
          traceId,
          ...(state.rootRunId ? { runId: state.rootRunId } : {}),
        });
      }
      state.traceAnnotation = state.traceLabelTimestamp
        ? buildRecordTimeAnnotation(valid, state.traceLabelTimestamp)
        : undefined;
      state.unvalidatedRecordTimeLabels = undefined;
    }

    for (const runId of [...this.pendingRuns.keys()]) {
      const located = this.locate(runId);
      if (!located?.runState.unvalidatedRecordTimeLabels) continue;
      const { state, runState } = located;
      const projectId = state.root?.projectId?.trim() || DEFAULT_PROJECT_ID;
      const groups = projectGroups.get(projectId);
      if (!groups) continue;

      const { valid, errors } = sanitizeRecordTimeLabels(
        runState.unvalidatedRecordTimeLabels,
        groups,
      );
      for (const err of errors) {
        this.report({
          kind: 'label',
          message: `Dropped invalid run label "${err.group}": ${err.message}`,
          error: err.error,
          traceId: runState.run.traceId,
          runId,
        });
      }
      const nextAnnotation = buildRecordTimeAnnotation(valid, runState.run.startTime);
      runState.unvalidatedRecordTimeLabels = undefined;

      const { annotation: _previous, ...runWithoutAnnotation } = runState.run;
      const updatedRun: TraceRun = nextAnnotation
        ? { ...runWithoutAnnotation, annotation: nextAnnotation }
        : runWithoutAnnotation;
      runState.run = updatedRun;
      this.pendingRuns.set(runId, updatedRun);
    }
  }

  private async resolveProjectTagGroups(
    projectId: string,
  ): Promise<readonly TagGroupDefinition[] | null> {
    const getter = this.traceStore.structureStoreAdapter.getProjectTagGroups;
    if (!getter) return null;

    const now = Date.now();
    const cached = this.tagGroupsCache.get(projectId);
    if (cached && now < cached.expiresAtMs) {
      return cached.groups;
    }

    try {
      const config = await this.inTime(
        'getProjectTagGroups',
        getter.call(this.traceStore.structureStoreAdapter, projectId),
      );
      const groups = config ? config.groups : null;
      this.tagGroupsCache.set(projectId, {
        groups,
        expiresAtMs: Date.now() + TAG_GROUPS_CACHE_TTL_MS,
      });
      return groups;
    } catch {
      return null;
    }
  }

  /** Redacts `run.extra` before persisting to the structure store; drops it on error. */
  private redactExtra(
    traceId: string,
    runId: string,
    runType: TraceRunType,
    runName: string,
    extra: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (!extra || Object.keys(extra).length === 0) return undefined;
    if (!this.payloadPolicy.redact) return extra;
    try {
      const redacted = this.payloadPolicy.redact(extra, {
        kind: 'extra',
        traceId,
        runId,
        runType,
        runName,
      });
      if (typeof redacted === 'object' && redacted !== null && !Array.isArray(redacted)) {
        const record = redacted as Record<string, unknown>;
        return Object.keys(record).length > 0 ? record : undefined;
      }
      return undefined;
    } catch (error) {
      this.counters.failedPayloads += 1;
      this.report({
        kind: 'redact',
        message: 'Dropped extra payload: redaction failed',
        error,
        traceId,
        runId,
      });
      return undefined;
    }
  }

  /** Stores a payload under the policy; returns its ref and whether it was truncated. */
  private async storePayload(
    run: TraceRun,
    kind: Exclude<PayloadKind, 'extra'>,
    payload: unknown,
  ): Promise<{ ref?: string; truncated: boolean }> {
    const ids = { traceId: run.traceId, runId: run.runId };
    const context = { kind, ...ids, runType: run.type, runName: run.name };

    // Redact before blob extraction so content-addressed blobs are never stored unredacted.
    let redacted = payload;
    if (this.payloadPolicy.redact) {
      try {
        redacted = this.payloadPolicy.redact(payload, context);
      } catch (error) {
        this.counters.failedPayloads += 1;
        this.report({
          kind: 'redact',
          message: `Dropped ${kind} payload: redaction failed`,
          error,
          ...ids,
        });
        return { truncated: false };
      }
    }

    let extracted = redacted;
    const writtenHashes = this.traces.get(run.traceId)?.writtenBlobHashes;
    try {
      extracted = await extractPayloadBlobs(redacted, {
        traceId: run.traceId,
        extractMedia: this.extractMediaBlobs,
        dedupeParts: this.dedupePayloadParts,
        minPartBytes: this.minPartBytes,
        putBlob: (path, blob) => this.putPayload(path, blob),
        writtenHashes,
      });
    } catch (error) {
      this.counters.failedPayloads += 1;
      this.report({
        kind: 'payload',
        message: `Failed to store ${kind} payload blobs`,
        error,
        ...ids,
      });
      return { truncated: false };
    }

    let value: unknown;
    try {
      value = preparePayload(extracted, context, {
        maxPayloadBytes: this.payloadPolicy.maxPayloadBytes,
      });
    } catch (error) {
      this.counters.failedPayloads += 1;
      this.report({
        kind: 'payload',
        message: `Could not serialize ${kind} payload`,
        error,
        ...ids,
      });
      return { truncated: false };
    }

    const truncated = isTruncatedPayload(value);
    try {
      const ref = await this.putPayload(payloadPath(run, kind), value);
      return { ref, truncated };
    } catch (error) {
      this.counters.failedPayloads += 1;
      this.report({ kind: 'payload', message: `Failed to store ${kind} payload`, error, ...ids });
      return { truncated: false };
    }
  }

  private putPayload(path: string, value: unknown): Promise<string> {
    return this.inTime('putJsonPayload', this.traceStore.putJsonPayload(path, value));
  }

  /** One call that never comes back would otherwise end all writing for good. */
  private inTime<T>(call: string, answer: Promise<T>): Promise<T> {
    return answerInTime(call, answer, this.storeTimeoutMs);
  }

  private sample(context: {
    traceId: string;
    input: StartRunInput;
    metadata: TraceMetadata | undefined;
    remoteParent: RemoteParent | undefined;
  }): boolean {
    try {
      return this.sampler({
        traceId: context.traceId,
        type: context.input.type,
        name: context.input.name,
        ...(context.metadata ? { metadata: context.metadata } : {}),
        ...(context.remoteParent ? { remoteParent: context.remoteParent } : {}),
      });
    } catch (error) {
      this.report({ kind: 'hook', message: 'Sampler threw; recording the trace', error });
      return true;
    }
  }

  private resolveRunName(traceId: string, runId: string, context: RunNameContext): string {
    if (!this.nameRun) return context.name;
    try {
      const custom = this.nameRun(context);
      return typeof custom === 'string' && custom.trim().length > 0 ? custom.trim() : context.name;
    } catch (error) {
      this.report({
        kind: 'hook',
        message: 'Run namer threw; keeping default name',
        error,
        traceId,
        runId,
      });
      return context.name;
    }
  }

  private price(run: TraceRun, model: string | undefined, tokens: TraceTokens | undefined) {
    if (!this.cost || !tokens) return undefined;
    try {
      const usd = this.cost({ model, provider: run.provider, tokens });
      return typeof usd === 'number' && Number.isFinite(usd) ? usd : undefined;
    } catch (error) {
      this.report({
        kind: 'hook',
        message: 'Cost calculator threw',
        error,
        traceId: run.traceId,
        runId: run.runId,
      });
      return undefined;
    }
  }

  private markUnsampled(runId: string, otelTraceIdOfRun: string): void {
    this.unsampledRuns.set(runId, otelTraceIdOfRun);
    if (this.unsampledRuns.size > MAX_UNSAMPLED_RUNS) {
      const oldest = this.unsampledRuns.keys().next().value;
      if (oldest !== undefined) this.unsampledRuns.delete(oldest);
    }
  }

  private locate(
    runId: string,
  ): { traceId: string; state: TraceState; runState: RunState } | undefined {
    const traceId = this.runTraceIds.get(runId);
    const state = traceId === undefined ? undefined : this.traces.get(traceId);
    const runState = state?.runs.get(runId);
    return traceId !== undefined && state && runState ? { traceId, state, runState } : undefined;
  }

  private readiness(runId: string): Promise<void> {
    return this.locate(runId)?.runState.started ?? done;
  }

  private handle(runId: string, recorded: boolean): RunHandle {
    return {
      runId,
      recorded,
      end: (result) => this.end(runId, result),
      addEvent: (name, data) => this.addEvent(runId, name, data),
      traceparent: () => this.traceparent(runId),
    };
  }

  private track(promise: Promise<void>): Promise<void> {
    this.inFlight.add(promise);
    return promise.finally(() => {
      this.inFlight.delete(promise);
    });
  }

  private report(failure: TracerFailure): void {
    try {
      this.onError(failure);
    } catch {
      // A failing error handler must not break tracing either.
    }
  }
}

const done = Promise.resolve();

const isElsewhere = ({ rootRunId, runs }: TraceState): boolean =>
  rootRunId !== undefined && runs.get(rootRunId)?.isElsewhere === true;

/** `state` is that of a trace of which another process has recorded more by now. */
function markResumed(state: TraceState, nowMs: number): void {
  state.resumedAtMs ??= nowMs;
  state.earlier = undefined;
}

/** `run` with what only the process that has begun it can say, which is in the `stored` one. */
function takeUp(run: TraceRun, startedAtMs: number, stored: TraceRun | undefined): TraceRun {
  const { parentRunId, agent, inputRef, truncated } = stored ?? {};
  return {
    ...run,
    startTime: new Date(startedAtMs).toISOString(),
    ...(run.endTime ? { latencyMs: Date.parse(run.endTime) - startedAtMs } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(agent ? { agent } : {}),
    ...(inputRef && !run.inputRef ? { inputRef } : {}),
    ...(truncated ? { truncated: { ...truncated, ...run.truncated } } : {}),
  };
}

/** Ends a run whose process is gone: all that is known is that this was so at `nowMs`. */
function closeLeftOpen(run: TraceRun, nowMs: number): TraceRun {
  const startedAtMs = Date.parse(run.startTime);
  const endedAtMs = Math.max(startedAtMs, nowMs);
  return {
    ...run,
    status: 'cancelled',
    endTime: new Date(endedAtMs).toISOString(),
    latencyMs: endedAtMs - startedAtMs,
    extra: { ...run.extra, closeReason: 'process_gone' },
  };
}

const positive = (value: number | undefined, fallback: number): number =>
  value !== undefined && value > 0 ? value : fallback;

function readRootAttributes(input: StartRunInput): RootAttributes {
  const metadata = input.metadata ?? {};
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value ? value : undefined;
  const projectId = text(input.projectId) ?? text(metadata.projectId);
  // LangGraph puts `configurable.thread_id` into metadata; a thread is a session.
  const sessionId = text(input.sessionId) ?? text(metadata.sessionId) ?? text(metadata.thread_id);
  const userId = text(input.userId) ?? text(metadata.userId);
  const remoteParent = parseTraceparent(text(input.traceparent) ?? text(metadata.traceparent));
  return {
    ...(projectId ? { projectId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(userId ? { userId } : {}),
    ...(remoteParent ? { remoteParent } : {}),
  };
}

function toTraceMetadata(metadata: Record<string, unknown> | undefined): TraceMetadata | undefined {
  if (!metadata) return undefined;

  const entries = Object.entries(metadata).filter(
    (entry): entry is [string, string | number | boolean] =>
      !LIFTED_METADATA_KEYS.has(entry[0]) &&
      (typeof entry[1] === 'string' ||
        typeof entry[1] === 'number' ||
        typeof entry[1] === 'boolean'),
  );

  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

function mergeRawLabels(
  defaults: TraceLabels | undefined,
  overrides: TraceLabels | Record<string, LabelValue | null | undefined> | undefined,
): Record<string, LabelValue | null | undefined> | undefined {
  if (!defaults && !overrides) return undefined;
  const merged: Record<string, LabelValue | null | undefined> = {};
  if (defaults) {
    for (const [key, value] of Object.entries(defaults)) {
      merged[key] = value;
    }
  }
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
    for (const [rawKey, value] of Object.entries(overrides)) {
      if (value === undefined) continue;
      const key = rawKey.trim() || rawKey;
      merged[key] = value;
    }
  }
  return merged;
}

function payloadPath(run: TraceRun, kind: PayloadKind): string {
  return `traces/${run.traceId}/payloads/${run.runId}/${kind}.json`;
}

/** `console.warn`, at most once a minute per failure kind, counting what it held back. */
function throttledWarn(): (failure: TracerFailure) => void {
  const last = new Map<TracerFailureKind, { at: number; suppressed: number }>();
  return (failure) => {
    const now = Date.now();
    const previous = last.get(failure.kind);
    if (previous && now - previous.at < WARN_INTERVAL_MS) {
      previous.suppressed += 1;
      return;
    }
    last.set(failure.kind, { at: now, suppressed: 0 });
    const held = previous?.suppressed ? ` (${previous.suppressed} similar failures not shown)` : '';
    console.warn(`[m4trix/tracing] ${failure.message}${held}`, failure.error ?? '');
  };
}
