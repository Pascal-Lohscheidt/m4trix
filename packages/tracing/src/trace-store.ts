import { randomUUID } from 'node:crypto';
import { createHistoryEntry, historyAnnotationPatch } from './audit-history.js';
import {
  type AddCorrectionInput,
  correctionAnnotationPatch,
  correctionPayloadPath,
  readCorrection,
  type TraceCorrection,
} from './corrections.js';
import {
  DEFAULT_PROJECT_ID,
  ensureBuiltInTagGroups,
  type LabelInput,
  labelAnnotationPatch,
  readLabels,
  validateTagGroupsConfig,
} from './labels.js';
import {
  extractTraceIdFromPayloadRef,
  isEscapedPayloadObject,
  isPayloadBlobRef,
  isValidTraceBlobRef,
  resolvePayloadBlobs,
} from './payload-blobs.js';
import { readScores, type ScoreInput, scoreAnnotationPatch, type TraceScore } from './scores.js';
import type {
  LabelValue,
  ListTracesQuery,
  ListTracesResult,
  PatchRunAnnotationInput,
  PatchTraceAnnotationInput,
  PayloadStoreAdapter,
  ProjectTagGroupsConfig,
  StructureStoreAdapter,
  TagGroupDefinition,
  Trace,
  TraceAnnotation,
  TraceLabels,
  TraceRecord,
  TraceRun,
} from './types.js';

export const RESERVED_CURATION_ANNOTATION_KEYS = [
  'labels',
  'history',
  'correction',
  'keep',
] as const;

const KEEP_TAG_CONCURRENCY = 16;
const BULK_KEEP_CONCURRENCY = 8;

export type TraceStoreOptions = {
  structureStoreAdapter: StructureStoreAdapter;
  payloadStoreAdapter: PayloadStoreAdapter;
};

export type GetPayloadOptions = {
  /** Resolve `kind: 'part'` content-addressed payload blobs transparently. Defaults to `true`. */
  resolveBlobs?: boolean;
  /** When `resolveBlobs` is enabled, also inline `kind: 'media'` blobs. Defaults to `false`. */
  inlineMedia?: boolean;
};

export type BulkLabelInput = {
  traceIds: string[];
  group: string;
  value: LabelValue | null;
  author?: string;
  note?: string;
  tagGroups?: readonly TagGroupDefinition[];
};

export type PutProjectTagGroupsInput = {
  projectId?: string;
  groups: readonly TagGroupDefinition[];
  updatedBy?: string;
};

export type SetTraceKeepInput = {
  traceId: string;
  keep: boolean;
  author?: string;
  note?: string;
};

export type BulkSetTraceKeepInput = {
  traceIds: string[];
  keep: boolean;
  author?: string;
  note?: string;
};

export class TraceStore {
  readonly structureStoreAdapter: StructureStoreAdapter;
  readonly payloadStoreAdapter: PayloadStoreAdapter;

  private constructor(options: TraceStoreOptions) {
    this.structureStoreAdapter = options.structureStoreAdapter;
    this.payloadStoreAdapter = options.payloadStoreAdapter;
  }

  static of(options: TraceStoreOptions): TraceStore {
    return new TraceStore(options);
  }

  upsertTrace(trace: Trace): Promise<void> {
    return this.structureStoreAdapter.upsertTrace(trace);
  }

  upsertRun(run: TraceRun): Promise<void> {
    return this.structureStoreAdapter.upsertRun(run);
  }

  async upsertRunBatch(runs: TraceRun[]): Promise<void> {
    if (runs.length === 0) return;

    if (this.structureStoreAdapter.upsertRunBatch) {
      await this.structureStoreAdapter.upsertRunBatch(runs);
      return;
    }

    for (const run of runs) {
      await this.upsertRun(run);
    }
  }

  getTrace(traceId: string): Promise<TraceRecord | null> {
    return this.structureStoreAdapter.getTrace(traceId);
  }

  listTraces(query?: ListTracesQuery): Promise<ListTracesResult> {
    return this.structureStoreAdapter.listTraces(query);
  }

  async patchTraceAnnotation(input: PatchTraceAnnotationInput): Promise<Trace | null> {
    assertNoReservedAnnotationKeys(input.annotation);
    if (input.merge === false) {
      const record = await this.getTrace(input.traceId);
      if (!record) return null;
      return this.patchTraceAnnotationInternal({
        ...input,
        annotation: preserveReservedAnnotationKeys(record.trace.annotation, input.annotation),
      });
    }
    return this.patchTraceAnnotationInternal(input);
  }

  async patchRunAnnotation(input: PatchRunAnnotationInput): Promise<TraceRun | null> {
    assertNoReservedAnnotationKeys(input.annotation);
    if (input.merge === false) {
      const record = await this.getTrace(input.traceId);
      if (!record) return null;
      const run = record.runs.find((candidate) => candidate.runId === input.runId);
      if (!run) return null;
      return this.patchRunAnnotationInternal({
        ...input,
        annotation: preserveReservedAnnotationKeys(run.annotation, input.annotation),
      });
    }
    return this.patchRunAnnotationInternal(input);
  }

  private patchTraceAnnotationInternal(input: PatchTraceAnnotationInput): Promise<Trace | null> {
    return this.structureStoreAdapter.patchTraceAnnotation(input);
  }

  private patchRunAnnotationInternal(input: PatchRunAnnotationInput): Promise<TraceRun | null> {
    return this.structureStoreAdapter.patchRunAnnotation(input);
  }

  /**
   * Adds or replaces a named score on a trace, or on one of its runs, and records the change in
   * `annotation.history`. Returns `null` if not found.
   */
  async score(input: ScoreInput): Promise<TraceScore | null> {
    const now = new Date();
    const scorePatch = scoreAnnotationPatch(input, now);
    const name = input.name.trim();

    const record = await this.getTrace(input.traceId);
    if (!record) return null;

    let existingAnnotation: TraceAnnotation | undefined;
    if (input.runId) {
      const run = record.runs.find((candidate) => candidate.runId === input.runId);
      if (!run) return null;
      existingAnnotation = run.annotation;
    } else {
      existingAnnotation = record.trace.annotation;
    }

    const oldScore = readScores(existingAnnotation)[name] ?? null;
    const newScore = readScores(scorePatch)[name] ?? null;
    const historyEntry = createHistoryEntry(
      {
        kind: 'score',
        target: name,
        oldValue: oldScore,
        newValue: newScore,
        author: input.author,
        note: input.comment,
      },
      now,
    );
    const annotation: TraceAnnotation = {
      ...scorePatch,
      ...historyAnnotationPatch(historyEntry),
    };

    const updated = input.runId
      ? await this.patchRunAnnotationInternal({
          traceId: input.traceId,
          runId: input.runId,
          annotation,
        })
      : await this.patchTraceAnnotationInternal({ traceId: input.traceId, annotation });
    return updated ? (readScores(updated.annotation)[name] ?? null) : null;
  }

  /**
   * Sets or clears a structured label on a trace or one of its runs, validating against the
   * project's configured tag groups (and always enforcing built-in `pii`). Returns `null` if not
   * found.
   */
  async label(input: LabelInput): Promise<TraceLabels | null> {
    if (!input.group.trim()) {
      throw new Error('Label group name must not be empty');
    }

    const record = await this.getTrace(input.traceId);
    if (!record) return null;

    let existingAnnotation: TraceAnnotation | undefined;
    if (input.runId) {
      const run = record.runs.find((candidate) => candidate.runId === input.runId);
      if (!run) return null;
      existingAnnotation = run.annotation;
    } else {
      existingAnnotation = record.trace.annotation;
    }

    let tagGroups = input.tagGroups;
    if (tagGroups === undefined && this.structureStoreAdapter.getProjectTagGroups) {
      const projectId = record.trace.projectId ?? DEFAULT_PROJECT_ID;
      const config = await this.structureStoreAdapter.getProjectTagGroups(projectId);
      tagGroups = config?.groups;
    }

    const { patch } = labelAnnotationPatch({ ...input, tagGroups }, existingAnnotation);
    const updated = input.runId
      ? await this.patchRunAnnotationInternal({
          traceId: input.traceId,
          runId: input.runId,
          annotation: patch,
        })
      : await this.patchTraceAnnotationInternal({ traceId: input.traceId, annotation: patch });
    return updated ? readLabels(updated.annotation) : null;
  }

  /** Applies one label change across multiple traces, preserving input order. */
  async bulkLabel(
    input: BulkLabelInput,
  ): Promise<Array<{ traceId: string; labels: TraceLabels | null }>> {
    if (!input.group.trim()) {
      throw new Error('Label group name must not be empty');
    }

    const tagGroupsCache = new Map<string, readonly TagGroupDefinition[] | undefined>();
    const results: Array<{ traceId: string; labels: TraceLabels | null }> = [];

    for (const traceId of input.traceIds) {
      const record = await this.getTrace(traceId);
      if (!record) {
        results.push({ traceId, labels: null });
        continue;
      }

      let tagGroups = input.tagGroups;
      if (tagGroups === undefined && this.structureStoreAdapter.getProjectTagGroups) {
        const projectId = record.trace.projectId ?? DEFAULT_PROJECT_ID;
        if (!tagGroupsCache.has(projectId)) {
          const config = await this.structureStoreAdapter.getProjectTagGroups(projectId);
          tagGroupsCache.set(projectId, config?.groups);
        }
        tagGroups = tagGroupsCache.get(projectId);
      }

      const { patch } = labelAnnotationPatch(
        {
          traceId,
          group: input.group,
          value: input.value,
          author: input.author,
          note: input.note,
          tagGroups,
        },
        record.trace.annotation,
      );
      const updated = await this.patchTraceAnnotationInternal({ traceId, annotation: patch });
      results.push({ traceId, labels: updated ? readLabels(updated.annotation) : null });
    }

    return results;
  }

  /**
   * Stores a human-corrected output payload for a run, attaches `annotation.correction`, resets
   * `pii` to `'unreviewed'`, and appends audit history entries. Returns `null` if trace or run is
   * not found.
   */
  async addCorrection(input: AddCorrectionInput): Promise<TraceCorrection | null> {
    const author = input.author.trim();
    if (!author) {
      throw new Error('Correction author must not be empty');
    }
    const payloadPath = correctionPayloadPath(input.traceId, input.runId, randomUUID());

    const record = await this.getTrace(input.traceId);
    if (!record) return null;

    const run = record.runs.find((candidate) => candidate.runId === input.runId);
    if (!run) return null;

    const outputRef = await this.payloadStoreAdapter.putJson(payloadPath, input.output);
    const isKept = Boolean(record.trace.keep || record.trace.annotation?.keep === true);
    if (isKept && this.payloadStoreAdapter.setKeepTag) {
      await this.payloadStoreAdapter.setKeepTag(outputRef, true);
    }
    const patch = correctionAnnotationPatch(
      { outputRef, author, note: input.note },
      run.annotation,
    );
    const updated = await this.patchRunAnnotationInternal({
      traceId: input.traceId,
      runId: input.runId,
      annotation: patch,
    });
    return updated ? (readCorrection(updated.annotation) ?? null) : null;
  }

  /** Returns the project's tag group configuration, or a default v0 config with built-in `pii`. */
  async getProjectTagGroups(projectId?: string): Promise<ProjectTagGroupsConfig> {
    const resolvedProjectId = projectId?.trim() || DEFAULT_PROJECT_ID;
    if (this.structureStoreAdapter.getProjectTagGroups) {
      const stored = await this.structureStoreAdapter.getProjectTagGroups(resolvedProjectId);
      if (stored) {
        return {
          ...stored,
          groups: ensureBuiltInTagGroups(stored.groups),
        };
      }
    }

    return {
      schemaVersion: 1,
      projectId: resolvedProjectId,
      version: 0,
      updatedAt: new Date(0).toISOString(),
      groups: ensureBuiltInTagGroups(),
    };
  }

  /** Validates and persists a project's tag group configuration, bumping its monotonic version. */
  async putProjectTagGroups(input: PutProjectTagGroupsInput): Promise<ProjectTagGroupsConfig> {
    if (!this.structureStoreAdapter.putProjectTagGroups) {
      throw new Error('Structure store adapter does not support project tag groups.');
    }

    const projectId = input.projectId?.trim() || DEFAULT_PROJECT_ID;
    const existing = this.structureStoreAdapter.getProjectTagGroups
      ? await this.structureStoreAdapter.getProjectTagGroups(projectId)
      : null;

    const config = validateTagGroupsConfig({
      projectId,
      groups: input.groups,
      previousVersion: existing?.version ?? 0,
      updatedBy: input.updatedBy,
    });

    return this.structureStoreAdapter.putProjectTagGroups(config);
  }

  /**
   * Pins or unpins a trace to outlive retention/TTL/lifecycle policies, records the change in
   * `annotation.history`, and propagates keep tags to all stored payloads and referenced blobs.
   */
  async setTraceKeep(input: SetTraceKeepInput): Promise<Trace | null> {
    const record = await this.getTrace(input.traceId);
    if (!record) return null;

    const oldKeep = Boolean(record.trace.keep || record.trace.annotation?.keep === true);
    const historyEntry = createHistoryEntry({
      kind: 'keep',
      target: 'keep',
      oldValue: oldKeep,
      newValue: input.keep,
      author: input.author,
      note: input.note,
    });

    const setKeepTag = this.payloadStoreAdapter.setKeepTag?.bind(this.payloadStoreAdapter);
    const refs = setKeepTag
      ? await collectTracePayloadRefs(input.traceId, record.runs, this.payloadStoreAdapter)
      : [];

    // When pinning, protect payloads BEFORE marking the trace kept in the structure store.
    if (input.keep && setKeepTag && refs.length > 0) {
      await forEachConcurrently(refs, KEEP_TAG_CONCURRENCY, (ref) => setKeepTag(ref, true));
    }

    let updated: Trace | null;
    if (this.structureStoreAdapter.setTraceKeep) {
      const kept = await this.structureStoreAdapter.setTraceKeep({
        traceId: input.traceId,
        keep: input.keep,
      });
      if (!kept) return null;
      updated =
        (await this.patchTraceAnnotationInternal({
          traceId: input.traceId,
          annotation: historyAnnotationPatch(historyEntry),
        })) ?? kept;
    } else {
      const patched = await this.patchTraceAnnotationInternal({
        traceId: input.traceId,
        annotation: {
          keep: input.keep ? true : null,
          ...historyAnnotationPatch(historyEntry),
        },
      });
      if (!patched) return null;
      updated = input.keep ? { ...patched, keep: true } : withoutKeep(patched);
    }

    // When unpinning, unprotect payloads AFTER the structure store clears keep.
    if (!input.keep && setKeepTag && refs.length > 0) {
      await forEachConcurrently(refs, KEEP_TAG_CONCURRENCY, (ref) => setKeepTag(ref, false));
    }

    return updated;
  }

  /**
   * Pins or unpins multiple traces with bounded concurrency, deduplicating trimmed non-empty
   * trace IDs while preserving input order.
   */
  async bulkSetTraceKeep(
    input: BulkSetTraceKeepInput,
  ): Promise<Array<{ traceId: string; keep: boolean | null }>> {
    const seen = new Set<string>();
    const traceIds: string[] = [];
    for (const rawTraceId of input.traceIds) {
      const traceId = rawTraceId.trim();
      if (!traceId || seen.has(traceId)) continue;
      seen.add(traceId);
      traceIds.push(traceId);
    }

    if (traceIds.length === 0) return [];

    const results = new Array<{ traceId: string; keep: boolean | null }>(traceIds.length);
    await forEachConcurrently(
      traceIds.map((traceId, index) => ({ traceId, index })),
      BULK_KEEP_CONCURRENCY,
      async ({ traceId, index }) => {
        const updated = await this.setTraceKeep({
          traceId,
          keep: input.keep,
          author: input.author,
          note: input.note,
        });
        results[index] = {
          traceId,
          keep: updated ? Boolean(updated.keep) : null,
        };
      },
    );

    return results;
  }

  putJsonPayload(path: string, value: unknown): Promise<string> {
    return this.payloadStoreAdapter.putJson(path, value);
  }

  async getPayload<T = unknown>(ref: string, options: GetPayloadOptions = {}): Promise<T> {
    const raw = await this.payloadStoreAdapter.getJson<T>(ref);
    if (options.resolveBlobs === false) return raw;
    const traceId = extractTraceIdFromPayloadRef(ref);
    return resolvePayloadBlobs(raw, (blobRef) => this.payloadStoreAdapter.getJson(blobRef), {
      inlineMedia: options.inlineMedia,
      ...(traceId !== undefined ? { traceId } : {}),
    });
  }

  putPayloadStream(
    path: string,
    body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  ): Promise<string> {
    if (!this.payloadStoreAdapter.putStream) {
      throw new Error('Payload store adapter does not support streams.');
    }

    return this.payloadStoreAdapter.putStream(path, body);
  }

  getPayloadStream(ref: string): Promise<ReadableStream<Uint8Array>> {
    if (!this.payloadStoreAdapter.getStream) {
      throw new Error('Payload store adapter does not support streams.');
    }

    return this.payloadStoreAdapter.getStream(ref);
  }
}

function assertNoReservedAnnotationKeys(annotation: TraceAnnotation): void {
  const keys = new Set(Object.keys(annotation));
  const forbidden = RESERVED_CURATION_ANNOTATION_KEYS.filter((key) => keys.has(key));
  if (forbidden.length > 0) {
    throw new Error(
      `Cannot directly patch reserved curation annotation key(s) (${forbidden.join(', ')}); use label(), addCorrection(), or setTraceKeep() instead.`,
    );
  }
}

function preserveReservedAnnotationKeys(
  existing: TraceAnnotation | undefined,
  replacement: TraceAnnotation,
): TraceAnnotation {
  if (!existing) return replacement;
  const keys = new Set(Object.keys(existing));
  const preserved: TraceAnnotation = {};
  let hasPreserved = false;
  for (const key of RESERVED_CURATION_ANNOTATION_KEYS) {
    if (keys.has(key) && existing[key] !== undefined) {
      preserved[key] = existing[key];
      hasPreserved = true;
    }
  }
  return hasPreserved ? { ...preserved, ...replacement } : replacement;
}

async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await task(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function withoutKeep(trace: Trace): Trace {
  if (!('keep' in trace)) return trace;
  const copy = { ...trace };
  delete copy.keep;
  return copy;
}

async function collectTracePayloadRefs(
  traceId: string,
  runs: readonly TraceRun[],
  payloadStore: PayloadStoreAdapter,
): Promise<string[]> {
  const discovered = new Set<string>();
  const queue: string[] = [];

  const enqueue = (ref: string | undefined, inspect: boolean): void => {
    if (!ref || discovered.has(ref)) return;
    discovered.add(ref);
    if (inspect) queue.push(ref);
  };

  const enqueueNestedBlob = (ref: string, inspect: boolean): void => {
    if (!isValidTraceBlobRef(ref, traceId)) return;
    enqueue(ref, inspect);
  };

  for (const run of runs) {
    enqueue(run.inputRef, true);
    enqueue(run.outputRef, true);
    enqueue(run.eventsRef, true);
    enqueue(readCorrection(run.annotation)?.outputRef, true);
  }

  while (queue.length > 0) {
    const ref = queue.shift();
    if (!ref) continue;
    let payload: unknown;
    try {
      payload = await payloadStore.getJson(ref);
    } catch {
      continue;
    }
    collectNestedBlobRefs(payload, enqueueNestedBlob);
  }

  return [...discovered];
}

function collectNestedBlobRefs(
  value: unknown,
  onRef: (ref: string, inspect: boolean) => void,
  seen = new Set<object>(),
): void {
  if (typeof value !== 'object' || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);

  if (isEscapedPayloadObject(value)) {
    for (const child of Object.values(value.$m4trixEscaped)) {
      collectNestedBlobRefs(child, onRef, seen);
    }
    return;
  }

  if (isPayloadBlobRef(value)) {
    onRef(value.$m4trixBlob, value.kind === 'part');
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectNestedBlobRefs(item, onRef, seen);
    }
    return;
  }

  for (const child of Object.values(value as Record<string, unknown>)) {
    collectNestedBlobRefs(child, onRef, seen);
  }
}
