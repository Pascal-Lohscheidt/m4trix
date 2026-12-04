import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PII_TAG_GROUP,
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  type ListTracesQuery,
  type ProjectTagGroupsConfig,
  readAnnotationHistory,
  readLabels,
  type Trace,
  type TraceRun,
  TraceStore,
  UnsupportedSchemaVersionError,
} from '../index.js';
import { buildRecordTimeAnnotation, tracerLabelHistoryId } from '../record-labels.js';

describe('FsStructureStoreAdapter', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'm4trix-tracing-structure-'));
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it('upserts traces and runs, replacing existing records by id', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    const trace = makeTrace({ status: 'running' });
    const firstRun = makeRun({ status: 'running' });
    const completedRun = makeRun({ status: 'success', endTime: '2026-01-01T00:00:01.000Z' });

    await adapter.upsertTrace(trace);
    await adapter.upsertRun(firstRun);
    await adapter.upsertRun(completedRun);
    await adapter.upsertTrace({ ...trace, status: 'success', endTime: '2026-01-01T00:00:01.000Z' });

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: { ...trace, status: 'success', endTime: '2026-01-01T00:00:01.000Z' },
      runs: [completedRun],
    });
  });

  it('lists traces with filters, cursor pagination, and newest-first ordering', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });

    await adapter.upsertTrace(
      makeTrace({ traceId: 'older', projectId: 'demo', startTime: '2026-01-01T00:00:00.000Z' }),
    );
    await adapter.upsertTrace(
      makeTrace({
        traceId: 'newer-success',
        projectId: 'demo',
        status: 'success',
        startTime: '2026-01-03T00:00:00.000Z',
      }),
    );
    await adapter.upsertTrace(
      makeTrace({
        traceId: 'newer-error',
        projectId: 'demo',
        status: 'error',
        startTime: '2026-01-02T00:00:00.000Z',
      }),
    );

    await expect(adapter.listTraces({ projectId: 'demo', limit: 2 })).resolves.toEqual({
      traces: [
        expect.objectContaining({ traceId: 'newer-success' }),
        expect.objectContaining({ traceId: 'newer-error' }),
      ],
      nextCursor: '2',
    });

    await expect(adapter.listTraces({ projectId: 'demo', cursor: '2', limit: 2 })).resolves.toEqual(
      {
        traces: [expect.objectContaining({ traceId: 'older' })],
      },
    );

    await expect(adapter.listTraces({ projectId: 'demo', status: 'success' })).resolves.toEqual({
      traces: [expect.objectContaining({ traceId: 'newer-success' })],
    });
  });

  it('filters lists by session, user, tags, latency, and cost', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(
      makeTrace({
        traceId: 'match',
        sessionId: 'session-1',
        userId: 'user-1',
        tags: ['prod', 'checkout'],
        latencyMs: 5000,
        costUsd: 0.2,
        startTime: '2026-01-01T00:00:00.000Z',
      }),
    );
    await adapter.upsertTrace(
      makeTrace({
        traceId: 'other',
        sessionId: 'session-2',
        startTime: '2026-01-02T00:00:00.000Z',
      }),
    );
    await adapter.upsertTrace(
      makeTrace({
        traceId: 'cheap',
        sessionId: 'session-1',
        costUsd: 0.01,
        startTime: '2026-01-03T00:00:00.000Z',
      }),
    );
    const ids = async (query: ListTracesQuery) =>
      (await adapter.listTraces(query)).traces.map((trace) => trace.traceId);

    expect(await ids({ sessionId: 'session-1' })).toEqual(['cheap', 'match']);
    expect(await ids({ userId: 'user-1' })).toEqual(['match']);
    expect(await ids({ tags: ['prod', 'checkout'] })).toEqual(['match']);
    expect(await ids({ tags: ['prod', 'missing'] })).toEqual([]);
    expect(await ids({ minLatencyMs: 1000 })).toEqual(['match']);
    expect(await ids({ minCostUsd: 0.1 })).toEqual(['match']);
    expect(await ids({ minCostUsd: 0 })).toEqual(['cheap', 'match']);
  });

  it('returns null for missing traces', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });

    await expect(adapter.getTrace('missing')).resolves.toBeNull();
  });

  it('patches trace and run annotations with deep merge by default', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    const trace = makeTrace({ annotation: { review: { status: 'open' } } });
    const run = makeRun({ annotation: { note: 'first' } });

    await adapter.upsertTrace(trace);
    await adapter.upsertRun(run);

    await expect(
      adapter.patchTraceAnnotation({
        traceId: 'trace-1',
        annotation: { review: { author: 'pascal' }, label: 'bug' },
      }),
    ).resolves.toEqual({
      ...trace,
      annotation: { review: { status: 'open', author: 'pascal' }, label: 'bug' },
    });

    await expect(
      adapter.patchRunAnnotation({
        traceId: 'trace-1',
        runId: 'run-1',
        annotation: { note: 'updated', severity: 'high' },
      }),
    ).resolves.toEqual({
      ...run,
      annotation: { note: 'updated', severity: 'high' },
    });
  });

  it('replaces or clears annotations when merge is false', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(makeTrace({ annotation: { a: 1, b: 2 } }));
    await adapter.upsertRun(makeRun({ annotation: { x: 1 } }));

    await expect(
      adapter.patchTraceAnnotation({
        traceId: 'trace-1',
        annotation: { c: 3 },
        merge: false,
      }),
    ).resolves.toEqual(expect.objectContaining({ annotation: { c: 3 } }));

    await expect(
      adapter.patchRunAnnotation({
        traceId: 'trace-1',
        runId: 'run-1',
        annotation: {},
        merge: false,
      }),
    ).resolves.toEqual(expect.not.objectContaining({ annotation: expect.anything() }));
  });

  it('returns null when patching missing trace or run', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(makeTrace());

    await expect(
      adapter.patchTraceAnnotation({ traceId: 'missing', annotation: { a: 1 } }),
    ).resolves.toBeNull();
    await expect(
      adapter.patchRunAnnotation({ traceId: 'trace-1', runId: 'missing', annotation: { a: 1 } }),
    ).resolves.toBeNull();
  });

  it('keeps stored annotations when an upsert omits them', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(makeTrace());
    await adapter.upsertRun(makeRun());
    await adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: { verdict: 'bad' } });
    await adapter.patchRunAnnotation({
      traceId: 'trace-1',
      runId: 'run-1',
      annotation: { note: 'slow' },
    });

    await adapter.upsertTrace(makeTrace({ status: 'success' }));
    await adapter.upsertRunBatch([
      makeRun({ status: 'success' }),
      makeRun({ runId: 'run-2', parentRunId: 'run-1' }),
    ]);

    const record = await adapter.getTrace('trace-1');
    expect(record?.trace).toEqual(makeTrace({ status: 'success', annotation: { verdict: 'bad' } }));
    expect(record?.runs).toEqual([
      makeRun({ status: 'success', annotation: { note: 'slow' } }),
      makeRun({ runId: 'run-2', parentRunId: 'run-1' }),
    ]);
  });

  it('replaces stored annotations when an upsert carries one explicitly', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(makeTrace({ annotation: { verdict: 'bad' } }));
    await adapter.upsertRun(makeRun({ annotation: { note: 'slow' } }));

    await adapter.upsertTrace(makeTrace({ annotation: { verdict: 'good' } }));
    await adapter.upsertRun(makeRun({ annotation: { note: 'fine' } }));

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace({ annotation: { verdict: 'good' } }),
      runs: [makeRun({ annotation: { note: 'fine' } })],
    });
  });

  it('does not lose runs when batches for one trace are written concurrently', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(makeTrace());

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        adapter.upsertRunBatch([makeRun({ runId: `run-${i}` })]),
      ),
    );

    const record = await adapter.getTrace('trace-1');
    expect(record?.runs.map((run) => run.runId).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `run-${i}`).sort(),
    );
  });

  it('does not lose annotation edits applied concurrently', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(makeTrace());
    await adapter.upsertRun(makeRun());

    await Promise.all([
      adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: { reviewer1: 'bad' } }),
      adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: { reviewer2: 'ok' } }),
      adapter.patchRunAnnotation({ traceId: 'trace-1', runId: 'run-1', annotation: { a: 1 } }),
      adapter.patchRunAnnotation({ traceId: 'trace-1', runId: 'run-1', annotation: { b: 2 } }),
      adapter.upsertRunBatch([makeRun({ status: 'success' })]),
    ]);

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace({ annotation: { reviewer1: 'bad', reviewer2: 'ok' } }),
      runs: [makeRun({ status: 'success', annotation: { a: 1, b: 2 } })],
    });
  });

  it('refuses newer-version traces and runs on read and write, and skips them when listing', async () => {
    const onIncompatibleItem = vi.fn();
    const adapter = new FsStructureStoreAdapter({ path: root, onIncompatibleItem });
    await adapter.upsertTrace(makeTrace({ traceId: 'compatible' }));
    await adapter.upsertRun(makeRun({ traceId: 'compatible' }));

    const futureDir = join(root, 'traces', 'future');
    await mkdir(futureDir, { recursive: true });
    const futureTraceRaw = JSON.stringify({
      ...makeTrace({ traceId: 'future', startTime: '2026-01-02T00:00:00.000Z' }),
      schemaVersion: 2,
      futureField: 'keep-me',
    });
    const futureRunRaw = `${JSON.stringify({
      ...makeRun({ traceId: 'future', runId: 'run-future' }),
      schemaVersion: 2,
    })}\n`;
    await writeFile(join(futureDir, 'trace.json'), futureTraceRaw);
    await writeFile(join(futureDir, 'runs.ndjson'), futureRunRaw);

    await expect(adapter.getTrace('future')).rejects.toThrow(UnsupportedSchemaVersionError);
    await expect(adapter.upsertTrace(makeTrace({ traceId: 'future' }))).rejects.toThrow(
      UnsupportedSchemaVersionError,
    );
    await expect(
      adapter.upsertRunBatch([makeRun({ traceId: 'future', runId: 'run-future' })]),
    ).rejects.toThrow(UnsupportedSchemaVersionError);
    await expect(
      adapter.patchTraceAnnotation({ traceId: 'future', annotation: { ok: true } }),
    ).rejects.toThrow(UnsupportedSchemaVersionError);

    // Files written by the newer version remain untouched.
    expect(await readFile(join(futureDir, 'trace.json'), 'utf-8')).toBe(futureTraceRaw);
    expect(await readFile(join(futureDir, 'runs.ndjson'), 'utf-8')).toBe(futureRunRaw);

    const listed = await adapter.listTraces();
    expect(listed).toEqual({
      traces: [makeTrace({ traceId: 'compatible' })],
      skippedIncompatibleCount: 1,
    });
    expect(onIncompatibleItem).toHaveBeenCalledTimes(1);
    expect(onIncompatibleItem.mock.calls[0]?.[0]).toBeInstanceOf(UnsupportedSchemaVersionError);
  });

  it('filters lists by labels, hasTruncatedPayloads, and keep', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });

    await adapter.upsertTrace(
      makeTrace({
        traceId: 'unlabeled',
        startTime: '2026-01-01T00:00:00.000Z',
      }),
    );
    await adapter.upsertTrace(
      makeTrace({
        traceId: 'curated',
        startTime: '2026-01-02T00:00:00.000Z',
        hasTruncatedPayloads: true,
        annotation: {
          labels: {
            pii: 'freeOfPII',
            quality: 'good',
            issues: ['hallucination', 'tone'],
          },
        },
      }),
    );
    await adapter.setTraceKeep({ traceId: 'curated', keep: true });

    await adapter.upsertTrace(
      makeTrace({
        traceId: 'annotation-kept',
        startTime: '2026-01-03T00:00:00.000Z',
        annotation: {
          keep: true,
          labels: { pii: 'redacted', quality: 'bad' },
        },
      }),
    );

    const ids = async (query: ListTracesQuery) =>
      (await adapter.listTraces(query)).traces.map((trace) => trace.traceId);

    // Implicit default `pii: 'unreviewed'` matches traces without an explicit `pii` label.
    expect(await ids({ labels: { pii: 'unreviewed' } })).toEqual(['unlabeled']);
    expect(await ids({ labels: { pii: 'freeOfPII' } })).toEqual(['curated']);
    expect(await ids({ labels: { quality: null } })).toEqual(['unlabeled']);
    expect(await ids({ labels: { issues: ['hallucination', 'tone'] } })).toEqual(['curated']);
    expect(await ids({ labels: { issues: ['hallucination', 'other'] } })).toEqual([]);
    expect(await ids({ hasTruncatedPayloads: true })).toEqual(['curated']);
    expect(await ids({ hasTruncatedPayloads: false })).toEqual(['annotation-kept', 'unlabeled']);
    expect(await ids({ keep: true })).toEqual(['annotation-kept', 'curated']);
    expect(await ids({ keep: false })).toEqual(['unlabeled']);
  });

  it('sets, clears, and preserves keep across ingest upserts', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await adapter.upsertTrace(makeTrace());

    await expect(adapter.setTraceKeep({ traceId: 'missing', keep: true })).resolves.toBeNull();

    const kept = await adapter.setTraceKeep({ traceId: 'trace-1', keep: true });
    expect(kept?.keep).toBe(true);

    // Re-shipping without `keep` must preserve the stored `keep: true`.
    await adapter.upsertTrace(makeTrace({ status: 'success' }));
    const reloaded = await adapter.getTrace('trace-1');
    expect(reloaded?.trace.keep).toBe(true);
    expect(reloaded?.trace.status).toBe('success');

    // Clearing keep removes the flag.
    const unkept = await adapter.setTraceKeep({ traceId: 'trace-1', keep: false });
    expect(unkept?.keep).toBeUndefined();
    expect((await adapter.getTrace('trace-1'))?.trace.keep).toBeUndefined();
  });

  it('stores and reads per-project tag groups with built-in pii enforcement', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    await expect(adapter.getProjectTagGroups('demo')).resolves.toBeNull();

    const config: ProjectTagGroupsConfig = {
      schemaVersion: 1,
      projectId: 'demo',
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedBy: 'alice',
      groups: [{ name: 'quality', values: ['good', 'bad'] }],
    };

    const saved = await adapter.putProjectTagGroups(config);
    expect(saved.version).toBe(1);
    expect(saved.groups[0]).toEqual(BUILTIN_PII_TAG_GROUP);
    expect(saved.groups[1]).toEqual({ name: 'quality', values: ['good', 'bad'] });

    const loaded = await adapter.getProjectTagGroups('demo');
    expect(loaded).toEqual(saved);

    // Rejects altering built-in pii.
    await expect(
      adapter.putProjectTagGroups({
        ...config,
        groups: [{ name: 'pii', values: ['only-one'] }],
      }),
    ).rejects.toThrow(/pii/);

    // Rejects unsafe projectId segments.
    await expect(adapter.getProjectTagGroups('../escape')).rejects.toThrow(/Invalid projectId/);

    // Rejects optimistic-concurrency version conflicts.
    await expect(adapter.putProjectTagGroups(config)).rejects.toThrow(/conflict/i);
    await expect(adapter.putProjectTagGroups({ ...config, version: 3 })).rejects.toThrow(
      /conflict/i,
    );

    // Succeeds when advancing from version 1 to version 2.
    const v2 = await adapter.putProjectTagGroups({
      ...config,
      version: 2,
      groups: [{ name: 'quality', values: ['good', 'ok', 'bad'] }],
    });
    expect(v2.version).toBe(2);
    expect((await adapter.getProjectTagGroups('demo'))?.version).toBe(2);
  });

  it('merges record-time tracer labels set-if-absent without overwriting human edits or addCorrection pii reset', async () => {
    const adapter = new FsStructureStoreAdapter({ path: root });
    const store = TraceStore.of({
      structureStoreAdapter: adapter,
      payloadStoreAdapter: new FsPayloadStoreAdapter({ path: root }),
    });
    const ts = '2026-01-01T00:00:00.000Z';
    const initialSeed = buildRecordTimeAnnotation({ pii: 'freeOfPII' }, ts);
    if (!initialSeed) throw new Error('expected seed');

    // Initial upsert stores tracer-seeded labels.
    await adapter.upsertTrace(makeTrace({ annotation: initialSeed }));
    await adapter.upsertRun(makeRun({ annotation: initialSeed }));

    // Human edits trace `pii` and adds a correction on the run (which resets run `pii` to `unreviewed`).
    await store.label({
      traceId: 'trace-1',
      group: 'pii',
      value: 'containsPII',
      author: 'alice',
    });
    await store.addCorrection({
      traceId: 'trace-1',
      runId: 'run-1',
      output: { text: 'fixed output' },
      author: 'bob',
    });

    // Re-upserting with tracer labels (including an already-set `pii` and a new absent group `env`)
    // must keep human `pii` / correction `pii: 'unreviewed'` and only seed absent `env`.
    const laterSeed = buildRecordTimeAnnotation({ pii: 'freeOfPII', env: 'prod' }, ts);
    if (!laterSeed) throw new Error('expected later seed');

    await adapter.upsertTrace(makeTrace({ status: 'success', annotation: laterSeed }));
    await adapter.upsertRunBatch([makeRun({ status: 'success', annotation: laterSeed })]);

    const record = await adapter.getTrace('trace-1');
    expect(readLabels(record?.trace.annotation)).toEqual({
      pii: 'containsPII',
      env: 'prod',
    });
    expect(readLabels(record?.runs[0]?.annotation)).toEqual({
      pii: 'unreviewed',
      env: 'prod',
    });

    const traceHistoryBefore = readAnnotationHistory(record?.trace.annotation);
    const runHistoryBefore = readAnnotationHistory(record?.runs[0]?.annotation);
    expect(traceHistoryBefore.some((e) => e.id === tracerLabelHistoryId('env'))).toBe(true);
    expect(runHistoryBefore.some((e) => e.id === tracerLabelHistoryId('env'))).toBe(true);

    // Repeating the same upsert is idempotent (no duplicate history entries).
    await adapter.upsertTrace(makeTrace({ status: 'success', annotation: laterSeed }));
    await adapter.upsertRunBatch([makeRun({ status: 'success', annotation: laterSeed })]);

    const reloaded = await adapter.getTrace('trace-1');
    expect(readAnnotationHistory(reloaded?.trace.annotation)).toEqual(traceHistoryBefore);
    expect(readAnnotationHistory(reloaded?.runs[0]?.annotation)).toEqual(runHistoryBefore);

    // Pre-existing annotation without `labels` (e.g. only `scores`) receives seeded labels cleanly.
    await adapter.upsertTrace(
      makeTrace({ traceId: 'trace-scores', annotation: { scores: { helpful: { value: 1 } } } }),
    );
    await adapter.upsertTrace(
      makeTrace({ traceId: 'trace-scores', status: 'success', annotation: laterSeed }),
    );
    const scored = await adapter.getTrace('trace-scores');
    expect(scored?.trace.annotation).toMatchObject({
      scores: { helpful: { value: 1 } },
      labels: { pii: 'freeOfPII', env: 'prod' },
    });
  });
});

function makeTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    rootRunId: 'run-1',
    projectId: 'demo',
    name: 'Trace 1',
    status: 'running',
    startTime: '2026-01-01T00:00:00.000Z',
    runCount: 1,
    ...overrides,
  };
}

function makeRun(overrides: Partial<TraceRun> = {}): TraceRun {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    runId: 'run-1',
    type: 'chain',
    name: 'Run 1',
    status: 'running',
    startTime: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}
