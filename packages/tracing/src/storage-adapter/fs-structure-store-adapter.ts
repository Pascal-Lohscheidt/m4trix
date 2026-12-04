import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { mergeTraceAnnotation } from '../annotation-merge.js';
import {
  ensureBuiltInTagGroups,
  matchesLabelFilter,
  readLabels,
  validateTagGroupsConfig,
} from '../labels.js';
import { extractRecordTimeAnnotation, mergeRecordTimeLabelsIfAbsent } from '../record-labels.js';
import {
  tryUpcastTrace,
  type UnsupportedSchemaVersionError,
  upcastRun,
  upcastTrace,
} from '../schema.js';
import type {
  ListTracesQuery,
  ListTracesResult,
  PatchRunAnnotationInput,
  PatchTraceAnnotationInput,
  ProjectTagGroupsConfig,
  StructureStoreAdapter,
  Trace,
  TraceRecord,
  TraceRun,
} from '../types.js';
import { writeFileAtomic } from './atomic-write.js';
import { KeyedMutex } from './keyed-mutex.js';

export type FsStructureStoreAdapterOptions = {
  path: string;
  /** Called when `listTraces` skips a trace written with an unsupported schemaVersion. */
  onIncompatibleItem?: (error: UnsupportedSchemaVersionError) => void;
};

/**
 * Every read-modify-write of a trace's files runs under a per-trace lock, so concurrent flushes and
 * annotation edits within one process cannot drop each other's changes. Upserts that omit
 * `annotation` keep the stored one; only an explicit `annotation` or a patch changes it.
 */
export class FsStructureStoreAdapter implements StructureStoreAdapter {
  private readonly rootPath: string;
  private readonly onIncompatibleItem: ((error: UnsupportedSchemaVersionError) => void) | undefined;
  private readonly traceLocks = new KeyedMutex();
  private readonly projectLocks = new KeyedMutex();

  constructor(options: FsStructureStoreAdapterOptions) {
    this.rootPath = resolve(options.path);
    this.onIncompatibleItem = options.onIncompatibleItem;
  }

  async upsertTrace(trace: Trace): Promise<void> {
    await this.traceLocks.run(trace.traceId, async () => {
      const existing = await this.readTrace(trace.traceId);
      await this.writeTrace(keepStoredTraceFields(trace, existing));
    });
  }

  async upsertRun(run: TraceRun): Promise<void> {
    await this.upsertRunBatch([run]);
  }

  async upsertRunBatch(runs: TraceRun[]): Promise<void> {
    const runsByTraceId = new Map<string, TraceRun[]>();
    for (const run of runs) {
      const traceRuns = runsByTraceId.get(run.traceId) ?? [];
      traceRuns.push(run);
      runsByTraceId.set(run.traceId, traceRuns);
    }

    for (const [traceId, traceRuns] of runsByTraceId) {
      await this.traceLocks.run(traceId, async () => {
        const byRunId = new Map((await this.readRuns(traceId)).map((run) => [run.runId, run]));
        for (const run of traceRuns) {
          byRunId.set(run.runId, keepStoredAnnotation(run, byRunId.get(run.runId)));
        }
        await this.writeRuns(traceId, [...byRunId.values()]);
      });
    }
  }

  async getTrace(traceId: string): Promise<TraceRecord | null> {
    const trace = await this.readTrace(traceId);
    if (!trace) return null;
    return { trace, runs: await this.readRuns(traceId) };
  }

  async listTraces(query: ListTracesQuery = {}): Promise<ListTracesResult> {
    const traceDirs = await this.readTraceDirs();
    let skippedIncompatibleCount = 0;
    const traces = (
      await Promise.all(
        traceDirs.map(async (traceId) => {
          let raw: unknown;
          try {
            raw = JSON.parse(await readFile(this.tracePath(traceId), 'utf-8')) as unknown;
          } catch (error) {
            if (isNodeError(error) && error.code === 'ENOENT') return null;
            throw error;
          }
          const result = tryUpcastTrace(raw, traceId);
          if (!result.ok) {
            skippedIncompatibleCount += 1;
            this.onIncompatibleItem?.(result.error);
            return null;
          }
          return result.value;
        }),
      )
    )
      .filter((trace): trace is Trace => trace !== null)
      .filter((trace) => matchesTraceQuery(trace, query))
      .sort((left, right) => right.startTime.localeCompare(left.startTime));

    const startIndex = query.cursor ? Number.parseInt(query.cursor, 10) : 0;
    const safeStartIndex = Number.isFinite(startIndex) && startIndex > 0 ? startIndex : 0;
    const limit = query.limit && query.limit > 0 ? query.limit : traces.length;
    const pagedTraces = traces.slice(safeStartIndex, safeStartIndex + limit);
    const nextIndex = safeStartIndex + pagedTraces.length;

    return {
      traces: pagedTraces,
      ...(nextIndex < traces.length ? { nextCursor: String(nextIndex) } : {}),
      ...(safeStartIndex === 0 && skippedIncompatibleCount > 0 ? { skippedIncompatibleCount } : {}),
    };
  }

  async patchTraceAnnotation(input: PatchTraceAnnotationInput): Promise<Trace | null> {
    return this.traceLocks.run(input.traceId, async () => {
      const existing = await this.readTrace(input.traceId);
      if (!existing) return null;

      const annotation = mergeTraceAnnotation(
        existing.annotation,
        input.annotation,
        input.merge ?? true,
      );
      const trace: Trace = { ...existing, annotation };
      if (annotation === undefined) delete trace.annotation;

      await this.writeTrace(trace);
      return trace;
    });
  }

  async patchRunAnnotation(input: PatchRunAnnotationInput): Promise<TraceRun | null> {
    return this.traceLocks.run(input.traceId, async () => {
      if (!(await this.readTrace(input.traceId))) return null;

      const runs = await this.readRuns(input.traceId);
      const run = runs.find((candidate) => candidate.runId === input.runId);
      if (!run) return null;

      const annotation = mergeTraceAnnotation(
        run.annotation,
        input.annotation,
        input.merge ?? true,
      );
      const updatedRun: TraceRun = { ...run, annotation };
      if (annotation === undefined) delete updatedRun.annotation;

      await this.writeRuns(
        input.traceId,
        runs.map((candidate) => (candidate.runId === run.runId ? updatedRun : candidate)),
      );
      return updatedRun;
    });
  }

  async getProjectTagGroups(projectId: string): Promise<ProjectTagGroupsConfig | null> {
    const filePath = this.tagGroupsPath(projectId);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(filePath, 'utf-8')) as unknown;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return null;
      throw error;
    }
    const parsed = raw as ProjectTagGroupsConfig;
    return {
      ...parsed,
      schemaVersion: 1,
      projectId: parsed.projectId || projectId,
      groups: ensureBuiltInTagGroups(parsed.groups),
    };
  }

  async putProjectTagGroups(config: ProjectTagGroupsConfig): Promise<ProjectTagGroupsConfig> {
    const validated = validateStoredTagGroupsConfig(config);
    const filePath = this.tagGroupsPath(validated.projectId);
    return this.projectLocks.run(validated.projectId, async () => {
      const existing = await this.getProjectTagGroups(validated.projectId);
      const currentVersion = existing?.version ?? 0;
      const expectedVersion = validated.version - 1;
      if (currentVersion !== expectedVersion) {
        throw new Error(
          `Project tag groups update conflict for "${validated.projectId}": expected version ${expectedVersion} before writing version ${validated.version}, found version ${currentVersion}`,
        );
      }
      await mkdir(dirname(filePath), { recursive: true });
      await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`);
      return validated;
    });
  }

  async setTraceKeep(input: { traceId: string; keep: boolean }): Promise<Trace | null> {
    return this.traceLocks.run(input.traceId, async () => {
      const existing = await this.readTrace(input.traceId);
      if (!existing) return null;

      const trace: Trace = { ...existing };
      if (input.keep) {
        trace.keep = true;
      } else {
        delete trace.keep;
      }

      await this.writeTrace(trace);
      return trace;
    });
  }

  private async readTrace(traceId: string): Promise<Trace | null> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.tracePath(traceId), 'utf-8')) as unknown;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return null;
      throw error;
    }
    return upcastTrace(raw, traceId);
  }

  private async writeTrace(trace: Trace): Promise<void> {
    const tracePath = this.tracePath(trace.traceId);
    await mkdir(dirname(tracePath), { recursive: true });
    await writeFileAtomic(tracePath, `${JSON.stringify(trace, null, 2)}\n`);
  }

  private async writeRuns(traceId: string, runs: TraceRun[]): Promise<void> {
    const runsPath = this.runsPath(traceId);
    await mkdir(dirname(runsPath), { recursive: true });
    await writeFileAtomic(runsPath, `${runs.map((run) => JSON.stringify(run)).join('\n')}\n`);
  }

  private async readTraceDirs(): Promise<string[]> {
    try {
      const entries = await readdir(join(this.rootPath, 'traces'), { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  private async readRuns(traceId: string): Promise<TraceRun[]> {
    try {
      const content = await readFile(this.runsPath(traceId), 'utf-8');
      return content
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => upcastRun(JSON.parse(line) as unknown));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  private tracePath(traceId: string): string {
    return join(this.rootPath, 'traces', assertSafeSegment(traceId, 'traceId'), 'trace.json');
  }

  private runsPath(traceId: string): string {
    return join(this.rootPath, 'traces', assertSafeSegment(traceId, 'traceId'), 'runs.ndjson');
  }

  private tagGroupsPath(projectId: string): string {
    return join(
      this.rootPath,
      'projects',
      assertSafeSegment(projectId, 'projectId'),
      'tag-groups.json',
    );
  }
}

function keepStoredAnnotation<T extends Trace | TraceRun>(
  incoming: T,
  stored: T | null | undefined,
): T {
  if (incoming.annotation === undefined) {
    return stored?.annotation === undefined
      ? incoming
      : { ...incoming, annotation: stored.annotation };
  }

  const seed = extractRecordTimeAnnotation(incoming.annotation);
  if (seed && stored?.annotation !== undefined) {
    const { annotation } = mergeRecordTimeLabelsIfAbsent(stored.annotation, seed);
    return { ...incoming, annotation };
  }

  return incoming;
}

function keepStoredTraceFields(incoming: Trace, stored: Trace | null | undefined): Trace {
  const withAnnotation = keepStoredAnnotation(incoming, stored);
  if (withAnnotation.keep !== undefined || stored?.keep !== true) return withAnnotation;
  return { ...withAnnotation, keep: true };
}

function validateStoredTagGroupsConfig(config: ProjectTagGroupsConfig): ProjectTagGroupsConfig {
  const previousVersion =
    Number.isInteger(config.version) && config.version >= 1 ? config.version - 1 : 0;
  const parsedDate = config.updatedAt ? new Date(config.updatedAt) : new Date();
  const now = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  return validateTagGroupsConfig(
    {
      projectId: config.projectId,
      groups: config.groups,
      previousVersion,
      updatedBy: config.updatedBy,
    },
    now,
  );
}

function matchesTraceQuery(trace: Trace, query: ListTracesQuery): boolean {
  if (query.projectId && trace.projectId !== query.projectId) return false;
  if (query.sessionId && trace.sessionId !== query.sessionId) return false;
  if (query.userId && trace.userId !== query.userId) return false;
  if (query.status && trace.status !== query.status) return false;
  if (query.tags?.some((tag) => !trace.tags?.includes(tag))) return false;
  if (query.labels && !matchesLabelFilter(readLabels(trace.annotation), query.labels)) {
    return false;
  }
  if (
    query.hasTruncatedPayloads !== undefined &&
    Boolean(trace.hasTruncatedPayloads) !== query.hasTruncatedPayloads
  ) {
    return false;
  }
  if (
    query.keep !== undefined &&
    Boolean(trace.keep || trace.annotation?.keep === true) !== query.keep
  ) {
    return false;
  }
  if (query.minLatencyMs !== undefined && !((trace.latencyMs ?? -1) >= query.minLatencyMs)) {
    return false;
  }
  if (query.minCostUsd !== undefined && !((trace.costUsd ?? -1) >= query.minCostUsd)) {
    return false;
  }
  if (query.startAfter && trace.startTime <= query.startAfter) return false;
  if (query.startBefore && trace.startTime >= query.startBefore) return false;
  return true;
}

function assertSafeSegment(value: string, label: string): string {
  if (!value || value.includes('/') || value.includes('\\') || value === '.' || value === '..') {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
