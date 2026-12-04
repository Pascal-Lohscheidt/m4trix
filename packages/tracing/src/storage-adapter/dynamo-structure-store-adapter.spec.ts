import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readAnnotationHistory } from '../audit-history.js';
import { BUILTIN_PII_TAG_GROUP, readLabels } from '../labels.js';
import { buildRecordTimeAnnotation, tracerLabelHistoryId } from '../record-labels.js';
import { UnsupportedSchemaVersionError } from '../schema.js';
import { RecordingPayloadStoreAdapter } from '../testing/recording-stores.js';
import { TraceStore } from '../trace-store.js';
import { Tracer } from '../tracer.js';
import type { ListTracesQuery, ProjectTagGroupsConfig, Trace, TraceRun } from '../types.js';
import {
  DynamoStructureStoreAdapter,
  resolveDynamoStructureStoreOptionsFromEnv,
} from './dynamo-structure-store-adapter.js';

describe('resolveDynamoStructureStoreOptionsFromEnv', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads list sharding and the project index from the environment', () => {
    vi.stubEnv('TRACE_DYNAMO_TABLE', 'traces');
    vi.stubEnv('TRACE_DYNAMO_LIST_SHARDS', '8');
    vi.stubEnv('TRACE_DYNAMO_PROJECT_INDEX', 'byProject');

    expect(resolveDynamoStructureStoreOptionsFromEnv()).toMatchObject({
      tableName: 'traces',
      listShards: 8,
      projectIndexName: 'byProject',
    });
  });

  it('prefers explicit overrides and keeps options the environment does not cover', () => {
    vi.stubEnv('TRACE_DYNAMO_TABLE', 'traces');
    vi.stubEnv('TRACE_DYNAMO_LIST_SHARDS', '8');

    expect(
      resolveDynamoStructureStoreOptionsFromEnv({ listShards: 2, maxConcurrentWrites: 4 }),
    ).toMatchObject({ listShards: 2, maxConcurrentWrites: 4 });
  });

  it('reads the item TTL from the environment', () => {
    process.env.TRACE_DYNAMO_TTL_SECONDS = '2592000';
    process.env.TRACE_DYNAMO_TTL_ATTRIBUTE = 'ttl';
    try {
      expect(resolveDynamoStructureStoreOptionsFromEnv({ tableName: 'traces' })).toMatchObject({
        ttlSeconds: 2592000,
        ttlAttribute: 'ttl',
      });
      process.env.TRACE_DYNAMO_TTL_SECONDS = '-1';
      expect(() => resolveDynamoStructureStoreOptionsFromEnv({ tableName: 'traces' })).toThrow(
        'TRACE_DYNAMO_TTL_SECONDS must be a positive integer',
      );
    } finally {
      delete process.env.TRACE_DYNAMO_TTL_SECONDS;
      delete process.env.TRACE_DYNAMO_TTL_ATTRIBUTE;
    }
  });

  it('rejects a list shard count that is not a positive integer', () => {
    vi.stubEnv('TRACE_DYNAMO_TABLE', 'traces');
    vi.stubEnv('TRACE_DYNAMO_LIST_SHARDS', '0');

    expect(() => resolveDynamoStructureStoreOptionsFromEnv()).toThrow('TRACE_DYNAMO_LIST_SHARDS');
  });
});

describe('DynamoStructureStoreAdapter', () => {
  it('upserts and reads traces with runs', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });

    const trace = makeTrace();
    const run = makeRun();
    await adapter.upsertTrace(trace);
    await adapter.upsertRun(run);

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({ trace, runs: [run] });
  });

  it('lists traces from the start-time index', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });

    await adapter.upsertTrace(
      makeTrace({ traceId: 'older', startTime: '2026-01-01T00:00:00.000Z' }),
    );
    await adapter.upsertTrace(
      makeTrace({ traceId: 'newer', startTime: '2026-01-02T00:00:00.000Z', status: 'success' }),
    );

    await expect(adapter.listTraces({ status: 'success', limit: 10 })).resolves.toEqual({
      traces: [expect.objectContaining({ traceId: 'newer' })],
    });
  });

  it('pages through traces newest first with a cursor', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    const traceIds = await upsertTracesAtDays(adapter, 5);

    const pages = await collectPages(adapter, { limit: 2 });

    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(pages.flat()).toEqual(traceIds.toReversed());
  });

  it('fills a page even when the filter skips most evaluated items', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    for (let day = 1; day <= 9; day++) {
      await adapter.upsertTrace(
        makeTrace({
          traceId: `t${day}`,
          startTime: dayIso(day),
          status: day % 3 === 0 ? 'error' : 'success',
        }),
      );
    }

    const page = await adapter.listTraces({ status: 'error', limit: 2 });

    expect(page.traces.map((trace) => trace.traceId)).toEqual(['t9', 't6']);
    const rest = await adapter.listTraces({ status: 'error', limit: 2, cursor: page.nextCursor });
    expect(rest.traces.map((trace) => trace.traceId)).toEqual(['t3']);
  });

  it('narrows time ranges with a key condition on the start time', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await upsertTracesAtDays(adapter, 6);

    const between = await adapter.listTraces({ startAfter: dayIso(2), startBefore: dayIso(5) });
    const after = await adapter.listTraces({ startAfter: dayIso(4) });
    const before = await adapter.listTraces({ startBefore: dayIso(3) });

    expect(between.traces.map((trace) => trace.traceId)).toEqual(['t4', 't3']);
    expect(after.traces.map((trace) => trace.traceId)).toEqual(['t6', 't5']);
    expect(before.traces.map((trace) => trace.traceId)).toEqual(['t2', 't1']);
    for (const input of table.sent('QueryCommand').filter((query) => query.IndexName)) {
      expect(input.KeyConditionExpression).toMatch(/#listSk (>|<|BETWEEN)/);
    }
  });

  it('spreads traces over list shards and merges them newest first', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      listShards: 4,
    });
    // Written before sharding was enabled, under the original list key.
    table.put({
      pk: 'legacy',
      sk: 'TRACE',
      listPk: 'PROJECT#_all',
      listSk: dayIso(5, 30),
      trace: makeTrace({ traceId: 'legacy', startTime: dayIso(5, 30) }),
    });
    const traceIds = await upsertTracesAtDays(adapter, 12);

    const pages = await collectPages(adapter, { limit: 5 });

    const expected = [...traceIds, 'legacy'].sort((left, right) =>
      startOf(table, right).localeCompare(startOf(table, left)),
    );
    expect(pages.flat()).toEqual(expected);
    expect(pages.map((page) => page.length)).toEqual([5, 5, 3]);
    const listKeys = new Set(table.items().map((item) => item.listPk));
    expect(listKeys.size).toBeGreaterThan(2);
    expect([...listKeys].every((key) => /^PROJECT#_all(#\d)?$/.test(String(key)))).toBe(true);
  });

  it('queries the project index when one is configured', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      projectIndexName: 'byProject',
    });
    await adapter.upsertTrace(makeTrace({ traceId: 'a1', projectId: 'a', startTime: dayIso(1) }));
    await adapter.upsertTrace(makeTrace({ traceId: 'b1', projectId: 'b', startTime: dayIso(2) }));
    await adapter.upsertTrace(makeTrace({ traceId: 'a2', projectId: 'a', startTime: dayIso(3) }));

    const result = await adapter.listTraces({ projectId: 'a' });

    expect(result.traces.map((trace) => trace.traceId)).toEqual(['a2', 'a1']);
    expect(table.sent('QueryCommand').at(-1)).toMatchObject({ IndexName: 'byProject' });
    expect(table.sent('QueryCommand').at(-1)?.FilterExpression).toBeUndefined();
  });

  it('filters the global list by project when no project index is configured', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await adapter.upsertTrace(makeTrace({ traceId: 'a1', projectId: 'a', startTime: dayIso(1) }));
    await adapter.upsertTrace(makeTrace({ traceId: 'b1', projectId: 'b', startTime: dayIso(2) }));

    const result = await adapter.listTraces({ projectId: 'a' });

    expect(result.traces.map((trace) => trace.traceId)).toEqual(['a1']);
    expect(table.sent('QueryCommand').every((query) => query.IndexName === 'byStartTime')).toBe(
      true,
    );
  });

  it('continues from a cursor issued before list shards existed', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await upsertTracesAtDays(adapter, 4);
    const legacyCursor = Buffer.from(
      JSON.stringify({ pk: 't3', sk: 'TRACE', listPk: 'PROJECT#_all', listSk: dayIso(3) }),
    ).toString('base64url');

    const result = await adapter.listTraces({ cursor: legacyCursor });

    expect(result.traces.map((trace) => trace.traceId)).toEqual(['t2', 't1']);
  });

  it('filters lists by session, user, tags, latency, and cost', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await adapter.upsertTrace(
      makeTrace({
        traceId: 'match',
        sessionId: 'session-1',
        userId: 'user-1',
        tags: ['prod', 'checkout'],
        latencyMs: 5000,
        costUsd: 0.2,
        startTime: dayIso(1),
      }),
    );
    await adapter.upsertTrace(
      makeTrace({ traceId: 'other-session', sessionId: 'session-2', startTime: dayIso(2) }),
    );
    await adapter.upsertTrace(
      makeTrace({ traceId: 'cheap', sessionId: 'session-1', costUsd: 0.01, startTime: dayIso(3) }),
    );
    const ids = async (query: ListTracesQuery) =>
      (await adapter.listTraces(query)).traces.map((trace) => trace.traceId);

    expect(await ids({ sessionId: 'session-1' })).toEqual(['cheap', 'match']);
    expect(await ids({ userId: 'user-1' })).toEqual(['match']);
    expect(await ids({ tags: ['prod', 'checkout'] })).toEqual(['match']);
    expect(await ids({ tags: ['prod', 'missing'] })).toEqual([]);
    expect(await ids({ minLatencyMs: 1000 })).toEqual(['match']);
    expect(await ids({ minCostUsd: 0.1 })).toEqual(['match']);
    expect(await ids({ sessionId: 'session-1', minCostUsd: 0.001, limit: 1 })).toEqual(['cheap']);
  });

  it('writes an expiry counted from the start time when a TTL is configured', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      ttlSeconds: 3600,
    });
    const startTime = '2026-01-01T00:00:00.000Z';
    const expiresAt = Date.parse(startTime) / 1000 + 3600;

    await adapter.upsertTrace(makeTrace({ startTime }));
    await adapter.upsertRunBatch([makeRun({ startTime })]);
    await adapter.upsertTrace(makeTrace({ startTime, status: 'success' }));

    expect(table.items().map((item) => item.expiresAt)).toEqual([expiresAt, expiresAt]);
  });

  it('writes no expiry without a TTL', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });

    await adapter.upsertTrace(makeTrace());

    expect(table.items()[0]).not.toHaveProperty('expiresAt');
  });

  it('patches trace and run annotations', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await adapter.upsertTrace(makeTrace({ annotation: { review: { status: 'open' } } }));
    await adapter.upsertRun(makeRun());

    await expect(
      adapter.patchTraceAnnotation({
        traceId: 'trace-1',
        annotation: { review: { author: 'pascal' } },
      }),
    ).resolves.toEqual(makeTrace({ annotation: { review: { status: 'open', author: 'pascal' } } }));

    await expect(
      adapter.patchRunAnnotation({
        traceId: 'trace-1',
        runId: 'run-1',
        annotation: { note: 'check' },
      }),
    ).resolves.toEqual(makeRun({ annotation: { note: 'check' } }));
  });

  it('reads every page of a trace whose runs exceed one query page', async () => {
    const table = createFakeTable({ pageSize: 2 });
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    const runs = Array.from({ length: 5 }, (_, i) => makeRun({ runId: `run-${i}` }));
    await adapter.upsertTrace(makeTrace({ runCount: runs.length }));
    await adapter.upsertRunBatch(runs);

    const record = await adapter.getTrace('trace-1');

    expect(record?.trace).toEqual(makeTrace({ runCount: runs.length }));
    expect(record?.runs).toEqual(runs);
  });

  it('keeps annotations when ingest upserts rewrite traces and runs', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await adapter.upsertTrace(makeTrace());
    await adapter.upsertRun(makeRun());
    await adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: { verdict: 'bad' } });
    await adapter.patchRunAnnotation({
      traceId: 'trace-1',
      runId: 'run-1',
      annotation: { note: 'slow' },
    });

    await adapter.upsertTrace(makeTrace({ status: 'success' }));
    await adapter.upsertRunBatch([makeRun({ status: 'success' })]);

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace({ status: 'success', annotation: { verdict: 'bad' } }),
      runs: [makeRun({ status: 'success', annotation: { note: 'slow' } })],
    });
    await expect(adapter.listTraces()).resolves.toEqual({
      traces: [makeTrace({ status: 'success', annotation: { verdict: 'bad' } })],
    });
  });

  it('does not lose annotation edits applied concurrently', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await adapter.upsertTrace(makeTrace());
    await adapter.upsertRun(makeRun());

    await Promise.all([
      adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: { reviewer1: 'bad' } }),
      adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: { reviewer2: 'ok' } }),
      adapter.patchRunAnnotation({ traceId: 'trace-1', runId: 'run-1', annotation: { a: 1 } }),
      adapter.patchRunAnnotation({ traceId: 'trace-1', runId: 'run-1', annotation: { b: 2 } }),
    ]);

    expect(table.conflicts).toBeGreaterThan(0);
    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace({ annotation: { reviewer1: 'bad', reviewer2: 'ok' } }),
      runs: [makeRun({ annotation: { a: 1, b: 2 } })],
    });
  });

  it('gives up with an error when annotation writes keep conflicting', async () => {
    const table = createFakeTable({
      beforeUpdate: (item) => {
        item.annotationVersion = Number(item.annotationVersion ?? 0) + 1;
      },
    });
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await adapter.upsertTrace(makeTrace());

    await expect(
      adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: { verdict: 'bad' } }),
    ).rejects.toThrow('conflicting');
  });

  it('reads legacy annotations stored inside the record and clears them for good', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    table.put({
      pk: 'trace-1',
      sk: 'TRACE',
      listPk: 'PROJECT#_all',
      listSk: '2026-01-01T00:00:00.000Z',
      trace: makeTrace({ annotation: { legacy: true } }),
    });
    table.put({ pk: 'trace-1', sk: 'RUN#run-1', run: makeRun({ annotation: { legacy: 'run' } }) });

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace({ annotation: { legacy: true } }),
      runs: [makeRun({ annotation: { legacy: 'run' } })],
    });

    await adapter.patchTraceAnnotation({ traceId: 'trace-1', annotation: {}, merge: false });
    await adapter.patchRunAnnotation({
      traceId: 'trace-1',
      runId: 'run-1',
      annotation: { fresh: 1 },
      merge: false,
    });

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace(),
      runs: [makeRun({ annotation: { fresh: 1 } })],
    });
  });

  it('returns null when patching a missing trace or run', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    await adapter.upsertTrace(makeTrace());

    await expect(
      adapter.patchTraceAnnotation({ traceId: 'missing', annotation: { a: 1 } }),
    ).resolves.toBeNull();
    await expect(
      adapter.patchRunAnnotation({ traceId: 'trace-1', runId: 'missing', annotation: { a: 1 } }),
    ).resolves.toBeNull();
    expect(table.size()).toBe(1);
  });

  it('bounds the number of concurrent run writes', async () => {
    const table = createFakeTable({ latencyMs: 2 });
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      maxConcurrentWrites: 4,
    });
    const runs = Array.from({ length: 20 }, (_, i) => makeRun({ runId: `run-${i}` }));

    await adapter.upsertRunBatch(runs);

    expect(table.maxInFlight).toBe(4);
    expect(table.size()).toBe(20);
  });

  it('refuses newer-version items on read, skips them in listTraces without stalling pages', async () => {
    const table = createFakeTable();
    const onIncompatibleItem = vi.fn();
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      onIncompatibleItem,
    });

    await adapter.upsertTrace(makeTrace({ traceId: 't1', startTime: dayIso(1) }));
    table.put({
      pk: 't2-future',
      sk: 'TRACE',
      listPk: 'PROJECT#_all',
      listSk: dayIso(2),
      schemaVersion: 2,
      trace: { ...makeTrace({ traceId: 't2-future', startTime: dayIso(2) }), schemaVersion: 2 },
    });
    await adapter.upsertTrace(makeTrace({ traceId: 't3', startTime: dayIso(3) }));

    await expect(adapter.getTrace('t2-future')).rejects.toThrow(UnsupportedSchemaVersionError);

    const firstPage = await adapter.listTraces({ limit: 2 });
    expect(firstPage.traces.map((trace) => trace.traceId)).toEqual(['t3', 't1']);
    expect(firstPage.skippedIncompatibleCount).toBe(1);
    expect(firstPage.nextCursor).toBeUndefined();
    expect(onIncompatibleItem).toHaveBeenCalledTimes(1);
  });

  it('refuses to overwrite DynamoDB items stored at a newer schemaVersion and reports through Tracer onError', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    const futureTraceItem = {
      pk: 'trace-future',
      sk: 'TRACE',
      listPk: 'PROJECT#_all',
      listSk: dayIso(1),
      schemaVersion: 2,
      trace: {
        ...makeTrace({ traceId: 'trace-future', startTime: dayIso(1) }),
        schemaVersion: 2,
        futureField: 'preserved',
      },
    };
    const futureRunItem = {
      pk: 'trace-future',
      sk: 'RUN#run-future',
      schemaVersion: 2,
      run: {
        ...makeRun({ traceId: 'trace-future', runId: 'run-future' }),
        schemaVersion: 2,
        futureField: 'preserved',
      },
    };
    table.put(futureTraceItem);
    table.put(futureRunItem);

    await expect(
      adapter.upsertTrace(makeTrace({ traceId: 'trace-future', status: 'success' })),
    ).rejects.toThrow(UnsupportedSchemaVersionError);
    await expect(
      adapter.upsertRun(
        makeRun({ traceId: 'trace-future', runId: 'run-future', status: 'success' }),
      ),
    ).rejects.toThrow(UnsupportedSchemaVersionError);
    await expect(
      adapter.patchTraceAnnotation({ traceId: 'trace-future', annotation: { ok: true } }),
    ).rejects.toThrow(UnsupportedSchemaVersionError);

    expect(table.items()).toEqual([futureTraceItem, futureRunItem]);

    const onError = vi.fn();
    const tracer = Tracer.from(
      TraceStore.of({
        structureStoreAdapter: adapter,
        payloadStoreAdapter: new RecordingPayloadStoreAdapter(),
      }),
      { autoFlush: false, onError },
    );
    await tracer.handleChainStart({ name: 'StaleWriter' }, {}, 'run-future', 'trace-future');
    await tracer.handleChainEnd({}, 'run-future');
    await tracer.flush();

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'flush',
        error: expect.any(UnsupportedSchemaVersionError),
      }),
    );
    expect(table.items()).toEqual([futureTraceItem, futureRunItem]);
  });

  it('filters lists by labels (including pii default, null, and legacy annotations), hasTruncatedPayloads, and keep with pagination', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });

    await adapter.upsertTrace(makeTrace({ traceId: 't1', startTime: dayIso(1) }));
    await adapter.upsertTrace(
      makeTrace({
        traceId: 't2',
        startTime: dayIso(2),
        hasTruncatedPayloads: true,
        annotation: { labels: { pii: 'freeOfPII', quality: 'good', issues: ['a', 'b'] } },
      }),
    );
    await adapter.setTraceKeep({ traceId: 't2', keep: true });

    // Legacy item where annotation lives inside `trace.annotation`
    table.put({
      pk: 't3',
      sk: 'TRACE',
      listPk: 'PROJECT#_all',
      listSk: dayIso(3),
      trace: makeTrace({
        traceId: 't3',
        startTime: dayIso(3),
        annotation: { labels: { pii: 'redacted', quality: 'good' } },
      }),
    });
    await adapter.upsertTrace(
      makeTrace({
        traceId: 't4',
        startTime: dayIso(4),
        annotation: { labels: { pii: 'freeOfPII', quality: 'bad' } },
      }),
    );

    const ids = async (query: ListTracesQuery) =>
      (await adapter.listTraces(query)).traces.map((trace) => trace.traceId);

    expect(await ids({ labels: { pii: 'unreviewed' } })).toEqual(['t1']);
    expect(await ids({ labels: { pii: 'freeOfPII' } })).toEqual(['t4', 't2']);
    expect(await ids({ labels: { pii: 'redacted' } })).toEqual(['t3']);
    expect(await ids({ labels: { quality: null } })).toEqual(['t1']);
    expect(await ids({ labels: { issues: ['a', 'b'] } })).toEqual(['t2']);
    expect(await ids({ hasTruncatedPayloads: true })).toEqual(['t2']);
    expect(await ids({ hasTruncatedPayloads: false })).toEqual(['t4', 't3', 't1']);
    expect(await ids({ keep: true })).toEqual(['t2']);
    expect(await ids({ keep: false })).toEqual(['t4', 't3', 't1']);

    // Paginating when post-read filter skips items still fills each page accurately.
    const page1 = await adapter.listTraces({ labels: { quality: 'good' }, limit: 1 });
    expect(page1.traces.map((t) => t.traceId)).toEqual(['t3']);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await adapter.listTraces({
      labels: { quality: 'good' },
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(page2.traces.map((t) => t.traceId)).toEqual(['t2']);
  });

  it('sets and clears keep across trace and run items, removing and restoring TTL', async () => {
    const table = createFakeTable();
    const ttlSeconds = 3600;
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      ttlSeconds,
      ttlAttribute: 'ttl',
    });

    const traceStart = '2026-01-01T00:00:00.000Z';
    const runStart = '2026-01-01T00:01:00.000Z';
    await adapter.upsertTrace(makeTrace({ startTime: traceStart }));
    await adapter.upsertRunBatch([
      makeRun({ runId: 'run-1', startTime: traceStart }),
      makeRun({ runId: 'run-2', parentRunId: 'run-1', startTime: runStart }),
    ]);

    await expect(adapter.setTraceKeep({ traceId: 'missing', keep: true })).resolves.toBeNull();

    const kept = await adapter.setTraceKeep({ traceId: 'trace-1', keep: true });
    expect(kept?.keep).toBe(true);

    // Every item (TRACE and every RUN#) has keep=true and no TTL attribute.
    for (const item of table.items()) {
      expect(item.keep).toBe(true);
      expect(item).not.toHaveProperty('ttl');
    }

    // Re-upserting trace and patching annotation preserve top-level keep.
    await adapter.upsertTrace(makeTrace({ startTime: traceStart, status: 'success' }));
    const patched = await adapter.patchTraceAnnotation({
      traceId: 'trace-1',
      annotation: { reviewer: 'alice' },
    });
    expect(patched?.keep).toBe(true);
    expect((await adapter.getTrace('trace-1'))?.trace.keep).toBe(true);

    // Unkeeping removes keep and restores TTL from each item's startTime.
    const unkept = await adapter.setTraceKeep({ traceId: 'trace-1', keep: false });
    expect(unkept?.keep).toBeUndefined();

    const bySk = new Map(table.items().map((item) => [String(item.sk), item]));
    expect(bySk.get('TRACE')?.keep).toBeUndefined();
    expect(bySk.get('TRACE')?.ttl).toBe(Date.parse(traceStart) / 1000 + ttlSeconds);
    expect(bySk.get('RUN#run-1')?.keep).toBeUndefined();
    expect(bySk.get('RUN#run-1')?.ttl).toBe(Date.parse(traceStart) / 1000 + ttlSeconds);
    expect(bySk.get('RUN#run-2')?.keep).toBeUndefined();
    expect(bySk.get('RUN#run-2')?.ttl).toBe(Date.parse(runStart) / 1000 + ttlSeconds);
  });

  it('stores project tag groups without appearing in listTraces or getTrace', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      projectIndexName: 'byProject',
    });

    await expect(adapter.getProjectTagGroups('demo')).resolves.toBeNull();

    const config: ProjectTagGroupsConfig = {
      schemaVersion: 1,
      projectId: 'demo',
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedBy: 'bob',
      groups: [{ name: 'split', values: ['train', 'eval'] }],
    };

    const saved = await adapter.putProjectTagGroups(config);
    expect(saved.groups[0]).toEqual(BUILTIN_PII_TAG_GROUP);
    expect(saved.groups[1]).toEqual({ name: 'split', values: ['train', 'eval'] });
    await expect(adapter.getProjectTagGroups('demo')).resolves.toEqual(saved);

    // Verify single-table key and complete invisibility to listTraces / getTrace.
    const rawItem = table.items().find((item) => item.sk === 'CONFIG#TAG_GROUPS');
    expect(rawItem).toMatchObject({ pk: 'PROJECT#demo', sk: 'CONFIG#TAG_GROUPS' });
    expect(rawItem).not.toHaveProperty('listPk');
    expect(rawItem).not.toHaveProperty('projectPk');

    await adapter.upsertTrace(makeTrace({ traceId: 't1', projectId: 'demo' }));
    await expect(adapter.listTraces()).resolves.toEqual({
      traces: [expect.objectContaining({ traceId: 't1' })],
    });
    await expect(adapter.listTraces({ projectId: 'demo' })).resolves.toEqual({
      traces: [expect.objectContaining({ traceId: 't1' })],
    });
    await expect(adapter.getTrace('PROJECT#demo')).resolves.toBeNull();

    // Rejects optimistic-concurrency version conflicts.
    await expect(adapter.putProjectTagGroups(config)).rejects.toThrow(/conflict/i);
    await expect(adapter.putProjectTagGroups({ ...config, version: 3 })).rejects.toThrow(
      /conflict/i,
    );

    // Succeeds when advancing from version 1 to version 2, then rejects re-writing version 2.
    const v2 = await adapter.putProjectTagGroups({
      ...config,
      version: 2,
      groups: [{ name: 'split', values: ['train', 'val', 'eval'] }],
    });
    expect(v2.version).toBe(2);
    await expect(adapter.putProjectTagGroups({ ...config, version: 2 })).rejects.toThrow(
      /conflict/i,
    );
  });

  it('does not re-add TTL on pinned traces or runs and removes TTL when upsertTrace sets keep=true', async () => {
    const table = createFakeTable();
    const ttlSeconds = 3600;
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      ttlSeconds,
    });

    const startTime = '2026-01-01T00:00:00.000Z';
    const expectedExpiry = Date.parse(startTime) / 1000 + ttlSeconds;

    // 1. Initial unpinned trace + run get expiresAt in 1 request each.
    await adapter.upsertTrace(makeTrace({ traceId: 't-keep', startTime }));
    await adapter.upsertRunBatch([
      makeRun({ traceId: 't-keep', runId: 'run-1', startTime }),
      makeRun({ traceId: 't-unpinned', runId: 'run-2', startTime }),
    ]);

    const itemByKey = (pk: string, sk: string) =>
      table.items().find((item) => item.pk === pk && item.sk === sk);
    expect(itemByKey('t-keep', 'TRACE')?.expiresAt).toBe(expectedExpiry);
    expect(itemByKey('t-keep', 'RUN#run-1')?.expiresAt).toBe(expectedExpiry);
    expect(itemByKey('t-unpinned', 'RUN#run-2')?.expiresAt).toBe(expectedExpiry);

    // 2. upsertTrace with keep: true sets keep=true and removes existing expiresAt.
    await adapter.upsertTrace(makeTrace({ traceId: 't-keep', startTime, keep: true }));
    expect(itemByKey('t-keep', 'TRACE')?.keep).toBe(true);
    expect(itemByKey('t-keep', 'TRACE')).not.toHaveProperty('expiresAt');

    // Pin the run as well via setTraceKeep.
    await adapter.setTraceKeep({ traceId: 't-keep', keep: true });
    expect(itemByKey('t-keep', 'RUN#run-1')?.keep).toBe(true);
    expect(itemByKey('t-keep', 'RUN#run-1')).not.toHaveProperty('expiresAt');

    // 3. Re-upserting trace without keep must NOT re-add expiresAt and must preserve keep=true.
    await adapter.upsertTrace(makeTrace({ traceId: 't-keep', startTime, status: 'success' }));
    const traceAfter = itemByKey('t-keep', 'TRACE');
    expect(traceAfter?.keep).toBe(true);
    expect(traceAfter).not.toHaveProperty('expiresAt');
    expect((traceAfter?.trace as Trace).status).toBe('success');

    // 4. Re-upserting runs via upsertRunBatch must NOT re-add expiresAt on pinned run,
    //    while still writing expiresAt on unpinned runs.
    await adapter.upsertRunBatch([
      makeRun({ traceId: 't-keep', runId: 'run-1', startTime, status: 'success' }),
      makeRun({ traceId: 't-unpinned', runId: 'run-2', startTime, status: 'success' }),
    ]);
    const pinnedRunAfter = itemByKey('t-keep', 'RUN#run-1');
    expect(pinnedRunAfter?.keep).toBe(true);
    expect(pinnedRunAfter).not.toHaveProperty('expiresAt');
    expect((pinnedRunAfter?.run as TraceRun).status).toBe('success');
    expect(itemByKey('t-unpinned', 'RUN#run-2')?.expiresAt).toBe(expectedExpiry);

    // 5. Higher schemaVersion items still fail both conditions and throw UnsupportedSchemaVersionError.
    table.put({
      pk: 't-future',
      sk: 'TRACE',
      listPk: 'PROJECT#_all',
      listSk: startTime,
      schemaVersion: 2,
      keep: true,
      trace: { ...makeTrace({ traceId: 't-future', startTime }), schemaVersion: 2 },
    });
    await expect(
      adapter.upsertTrace(makeTrace({ traceId: 't-future', startTime, status: 'success' })),
    ).rejects.toThrow(UnsupportedSchemaVersionError);
  });

  it('bounds DynamoDB query pages for post-read filters and returns nextCursor to resume', async () => {
    const table = createFakeTable({ pageSize: 1 });
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });

    // Create 25 traces; only the oldest (t1) is pinned (keep=true).
    for (let day = 1; day <= 25; day++) {
      await adapter.upsertTrace(makeTrace({ traceId: `t${day}`, startTime: dayIso(day) }));
    }
    await adapter.setTraceKeep({ traceId: 't1', keep: true });

    const beforeQueries = table.sent('QueryCommand').length;
    const first = await adapter.listTraces({ keep: true, limit: 5 });
    const firstQueries = table.sent('QueryCommand').length - beforeQueries;

    expect(firstQueries).toBe(20);
    expect(first.traces).toEqual([]);
    expect(first.nextCursor).toBeDefined();

    const second = await adapter.listTraces({ keep: true, limit: 5, cursor: first.nextCursor });
    expect(second.traces.map((t) => t.traceId)).toEqual(['t1']);
    expect(second.nextCursor).toBeUndefined();
  });

  it('seeds record-time tracer labels on brand-new traces and runs in 1 UpdateCommand', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    const ts = '2026-01-01T00:00:00.000Z';
    const traceSeed = buildRecordTimeAnnotation({ pii: 'freeOfPII', env: 'prod' }, ts);
    const runSeed = buildRecordTimeAnnotation({ issues: ['tone'] }, ts);

    await adapter.upsertTrace(makeTrace({ annotation: traceSeed }));
    expect(table.sent('UpdateCommand')).toHaveLength(1);
    expect(table.sent('GetCommand')).toHaveLength(0);

    await adapter.upsertRunBatch([makeRun({ annotation: runSeed })]);
    expect(table.sent('UpdateCommand')).toHaveLength(2);
    expect(table.sent('GetCommand')).toHaveLength(0);

    // Nested trace / run documents must still have `annotation` stripped.
    const rawTraceItem = table.items().find((item) => item.sk === 'TRACE');
    const rawRunItem = table.items().find((item) => item.sk === 'RUN#run-1');
    expect(rawTraceItem?.trace).not.toHaveProperty('annotation');
    expect(rawRunItem?.run).not.toHaveProperty('annotation');

    await expect(adapter.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace({ annotation: traceSeed }),
      runs: [makeRun({ annotation: runSeed })],
    });
  });

  it('never overwrites human label or addCorrection pii reset when re-shipping tracer labels', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client: table.client });
    const store = TraceStore.of({
      structureStoreAdapter: adapter,
      payloadStoreAdapter: new RecordingPayloadStoreAdapter(),
    });
    const ts = '2026-01-01T00:00:00.000Z';
    const seed = buildRecordTimeAnnotation({ pii: 'containsPII' }, ts);

    await adapter.upsertTrace(makeTrace());
    await adapter.upsertRun(makeRun());

    // Human sets trace `pii` to `freeOfPII`, and `addCorrection` sets run `pii` to `unreviewed`.
    await store.label({
      traceId: 'trace-1',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });
    await store.addCorrection({
      traceId: 'trace-1',
      runId: 'run-1',
      output: { text: 'fixed' },
      author: 'bob',
    });

    const traceHistoryBefore = readAnnotationHistory(
      (await adapter.getTrace('trace-1'))?.trace.annotation,
    );
    const runHistoryBefore = readAnnotationHistory(
      (await adapter.getTrace('trace-1'))?.runs[0]?.annotation,
    );
    const updatesBefore = table.sent('UpdateCommand').length;
    const getsBefore = table.sent('GetCommand').length;

    // Re-shipping with tracer `pii` must NOT overwrite either value and takes 0 extra round-trips.
    await adapter.upsertTrace(makeTrace({ status: 'success', annotation: seed }));
    await adapter.upsertRunBatch([makeRun({ status: 'success', annotation: seed })]);

    expect(table.sent('UpdateCommand').length - updatesBefore).toBe(2);
    expect(table.sent('GetCommand').length - getsBefore).toBe(0);

    const record = await adapter.getTrace('trace-1');
    expect(readLabels(record?.trace.annotation)).toEqual({ pii: 'freeOfPII' });
    expect(readLabels(record?.runs[0]?.annotation)).toEqual({ pii: 'unreviewed' });
    expect(readAnnotationHistory(record?.trace.annotation)).toEqual(traceHistoryBefore);
    expect(readAnnotationHistory(record?.runs[0]?.annotation)).toEqual(runHistoryBefore);
  });

  it('seeds pii and hyphenated/colon keys via CAS fallback on pre-existing scores-only annotations and sanitizes special attribute names', async () => {
    const table = createFakeTable();
    const adapter = new DynamoStructureStoreAdapter({
      tableName: 'traces',
      client: table.client,
      ttlSeconds: 3600,
      ttlAttribute: 'meta:expires-at.v1',
    });
    const ts = '2026-01-01T00:00:00.000Z';

    // Pre-existing item with `annotation: { scores: ... }` and NO `annotation.labels`.
    await adapter.upsertTrace(makeTrace());
    await adapter.patchTraceAnnotation({
      traceId: 'trace-1',
      annotation: { scores: { helpful: { value: 0.9, source: 'human' } } },
    });

    // Verify ExpressionBuilder mapped `meta:expires-at.v1` to a safe `#n_*` placeholder.
    const firstUpdate = table.sent('UpdateCommand')[0];
    expect(firstUpdate?.ExpressionAttributeNames).toMatchObject({
      '#n_0': 'meta:expires-at.v1',
    });

    const seed = buildRecordTimeAnnotation(
      {
        pii: 'freeOfPII',
        'user-tier': 'enterprise',
        'org:env.tier': ['prod', 'eu'],
      },
      ts,
    );

    // Upserting triggers CAS fallback and merges labels without ValidationException or losing scores.
    await adapter.upsertTrace(makeTrace({ status: 'success', annotation: seed }));

    const record = await adapter.getTrace('trace-1');
    expect(record?.trace.annotation).toMatchObject({
      scores: { helpful: { value: 0.9, source: 'human' } },
      labels: {
        pii: 'freeOfPII',
        'user-tier': 'enterprise',
        'org:env.tier': ['prod', 'eu'],
      },
    });
    const historyIds = readAnnotationHistory(record?.trace.annotation).map((entry) => entry.id);
    expect(historyIds).toEqual(
      expect.arrayContaining([
        tracerLabelHistoryId('pii'),
        tracerLabelHistoryId('user-tier'),
        tracerLabelHistoryId('org:env.tier'),
      ]),
    );
  });
});

type Item = Record<string, unknown>;

function dayIso(day: number, minute = 0): string {
  return new Date(Date.UTC(2026, 0, day, 0, minute)).toISOString();
}

/** Upserts traces `t1..tN` starting on consecutive days and returns their ids, oldest first. */
async function upsertTracesAtDays(
  adapter: DynamoStructureStoreAdapter,
  count: number,
): Promise<string[]> {
  const traceIds = Array.from({ length: count }, (_, i) => `t${i + 1}`);
  for (const [i, traceId] of traceIds.entries()) {
    await adapter.upsertTrace(makeTrace({ traceId, startTime: dayIso(i + 1) }));
  }
  return traceIds;
}

async function collectPages(
  adapter: DynamoStructureStoreAdapter,
  query: { limit: number },
): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await adapter.listTraces({ ...query, cursor });
    pages.push(page.traces.map((trace) => trace.traceId));
    cursor = page.nextCursor;
    if (pages.length > 20) throw new Error('cursor never ended');
  } while (cursor);
  return pages;
}

function startOf(table: { items: () => Item[] }, traceId: string): string {
  const item = table
    .items()
    .find((candidate) => candidate.pk === traceId && candidate.sk === 'TRACE');
  return String(item?.listSk);
}

type FakeTableOptions = {
  /** Max items per Query page, standing in for DynamoDB's 1 MB page limit. */
  pageSize?: number;
  latencyMs?: number;
  /** Runs against the stored item right before each conditional update is evaluated. */
  beforeUpdate?: (item: Item) => void;
};

type Command = { constructor: { name: string }; input: Record<string, unknown> };

const INDEX_KEYS: Record<string, readonly [string, string]> = {
  byStartTime: ['listPk', 'listSk'],
  byProject: ['projectPk', 'listSk'],
};

/** Like DynamoDB, rejects placeholders that are missing or never referenced. */
function assertPlaceholders(
  expressions: (string | undefined)[],
  names: Record<string, string> = {},
  values: Item = {},
): void {
  const text = expressions.filter(Boolean).join(' ');
  const usedNames = new Set(text.match(/#\w+/g));
  const usedValues = new Set(text.match(/:\w+/g));
  for (const name of usedNames) {
    if (!(name in names)) throw new Error(`ValidationException: unknown name ${name}`);
  }
  for (const value of usedValues) {
    if (!(value in values)) throw new Error(`ValidationException: unknown value ${value}`);
  }
  const unused = [
    ...Object.keys(names).filter((name) => !usedNames.has(name)),
    ...Object.keys(values).filter((value) => !usedValues.has(value)),
  ];
  if (unused.length > 0) {
    throw new Error(`ValidationException: unused expression attributes ${unused.join(', ')}`);
  }
}

/**
 * In-memory stand-in for the DynamoDB document client. It evaluates the SET/REMOVE update and
 * condition expressions the adapter sends and, like DynamoDB, rejects unknown or unused
 * expression names and values.
 */
function createFakeTable(options: FakeTableOptions = {}) {
  const items = new Map<string, Item>();
  const keyOf = (key: Item) => `${String(key.pk)}::${String(key.sk)}`;
  const state = { conflicts: 0, inFlight: 0, maxInFlight: 0 };

  const send = vi.fn(async (command: Command) => {
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      if (options.latencyMs) await new Promise((r) => setTimeout(r, options.latencyMs));
      else await Promise.resolve();
      return execute(command);
    } finally {
      state.inFlight -= 1;
    }
  });

  function execute(command: Command): Item {
    const input = command.input;
    switch (command.constructor.name) {
      case 'GetCommand':
        return { Item: clone(items.get(keyOf(input.Key as Item))) };
      case 'PutCommand':
        return putItem(input);
      case 'UpdateCommand':
        return update(input);
      case 'QueryCommand':
        return query(input);
      default:
        throw new Error(`Unexpected command: ${command.constructor.name}`);
    }
  }

  function putItem(input: Item): Item {
    const item = input.Item as Item;
    const existing = items.get(keyOf(item));
    const condition = input.ConditionExpression as string | undefined;
    if (condition) {
      const expressions = new Expressions(
        input.ExpressionAttributeNames as Record<string, string> | undefined,
        input.ExpressionAttributeValues as Item | undefined,
      );
      const passes = expressions.evaluate(condition, existing ?? {});
      expressions.assertAllUsed();
      if (!passes) {
        state.conflicts += 1;
        throw new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        });
      }
    }
    items.set(keyOf(item), clone(item));
    return {};
  }

  function update(input: Item): Item {
    const key = input.Key as Item;
    const existing = items.get(keyOf(key));
    if (existing && options.beforeUpdate) options.beforeUpdate(existing);

    const expressions = new Expressions(
      input.ExpressionAttributeNames as Record<string, string> | undefined,
      input.ExpressionAttributeValues as Item | undefined,
    );
    const next = clone(existing) ?? { ...key };
    expressions.applyUpdate(String(input.UpdateExpression), next);
    const condition = input.ConditionExpression as string | undefined;
    const passes = condition ? expressions.evaluate(condition, existing ?? {}) : true;
    expressions.assertAllUsed();

    if (!passes) {
      state.conflicts += 1;
      throw new ConditionalCheckFailedException({
        message: 'The conditional request failed',
        $metadata: {},
      });
    }

    items.set(keyOf(key), next);
    return input.ReturnValues === 'ALL_NEW' ? { Attributes: clone(next) } : {};
  }

  /** Mirrors DynamoDB: `Limit` caps evaluated items before the filter; indexes are sparse. */
  function query(input: Item): Item {
    const indexName = input.IndexName as string | undefined;
    const keys = indexName ? INDEX_KEYS[indexName] : (['pk', 'sk'] as const);
    if (!keys) throw new Error(`ResourceNotFoundException: no index ${indexName}`);
    const [partitionAttr, sortAttr] = keys;

    const names = input.ExpressionAttributeNames as Record<string, string> | undefined;
    const values = input.ExpressionAttributeValues as Item | undefined;
    const keyCondition = String(input.KeyConditionExpression);
    const filter = input.FilterExpression as string | undefined;
    assertPlaceholders([keyCondition, filter], names, values);
    const expressions = new Expressions(names, values);

    const matches = [...items.values()]
      .filter(
        (item) => item[partitionAttr] !== undefined && expressions.evaluate(keyCondition, item),
      )
      .sort((left, right) => String(left[sortAttr]).localeCompare(String(right[sortAttr])));
    if (input.ScanIndexForward === false) matches.reverse();

    const startKey = input.ExclusiveStartKey as Item | undefined;
    const start = startKey ? matches.findIndex((item) => keyOf(item) === keyOf(startKey)) + 1 : 0;
    const pageLimit = Math.min(
      (input.Limit as number | undefined) ?? Number.POSITIVE_INFINITY,
      options.pageSize ?? Number.POSITIVE_INFINITY,
    );
    const evaluated = matches.slice(start, start + pageLimit);
    const returned = filter
      ? evaluated.filter((item) => expressions.evaluate(filter, item))
      : evaluated;
    const last = evaluated.at(-1);
    const hasMore = start + evaluated.length < matches.length;

    return {
      Items: returned.map((item) => clone(item)),
      ...(hasMore && last
        ? {
            LastEvaluatedKey: {
              pk: last.pk,
              sk: last.sk,
              ...(indexName
                ? { [partitionAttr]: last[partitionAttr], [sortAttr]: last[sortAttr] }
                : {}),
            },
          }
        : {}),
    };
  }

  return {
    client: { send } as unknown as DynamoDBDocumentClient,
    put: (item: Item) => items.set(keyOf(item), clone(item)),
    items: () => [...items.values()],
    size: () => items.size,
    /** Inputs of every command of the given type sent so far. */
    sent: (commandName: string) =>
      send.mock.calls
        .map(([command]) => command)
        .filter((command) => command.constructor.name === commandName)
        .map((command) => command.input),
    get conflicts() {
      return state.conflicts;
    },
    get maxInFlight() {
      return state.maxInFlight;
    },
  };
}

class Expressions {
  private readonly usedNames = new Set<string>();
  private readonly usedValues = new Set<string>();
  private readonly names: Record<string, string>;
  private readonly values: Item;

  constructor(names: Record<string, string> | undefined, values: Item | undefined) {
    if (values !== undefined && Object.keys(values).length === 0) {
      throw new Error('ValidationException: ExpressionAttributeValues must not be empty');
    }
    if (names) {
      for (const placeholder of Object.keys(names)) {
        if (!/^#[A-Za-z0-9_]+$/.test(placeholder)) {
          throw new Error(`ValidationException: invalid expression attribute name ${placeholder}`);
        }
      }
    }
    this.names = names ?? {};
    this.values = values ?? {};
  }

  applyUpdate(expression: string, item: Item): void {
    const clauses = expression.matchAll(/(SET|REMOVE)\s+(.*?)(?=\s+(?:SET|REMOVE)\s+|$)/g);
    for (const [, action, body] of clauses) {
      for (const part of splitTopLevelComma(body)) {
        if (action === 'SET') {
          const ifNotExistsMatch = /^(\S+)\s*=\s*if_not_exists\(\s*(\S+)\s*,\s*(:\w+)\s*\)$/.exec(
            part,
          );
          if (ifNotExistsMatch) {
            const targetPath = this.path(ifNotExistsMatch[1]);
            const existingPath = this.path(ifNotExistsMatch[2]);
            const fallbackValue = this.value(ifNotExistsMatch[3]);
            const existingValue = this.readPath(item, existingPath);
            this.setPath(
              item,
              targetPath,
              existingValue !== undefined ? existingValue : clone(fallbackValue),
            );
            continue;
          }
          const match = /^(\S+)\s*=\s*(:\w+)$/.exec(part);
          if (!match) throw new Error(`Unsupported SET clause: ${part}`);
          this.setPath(item, this.path(match[1]), clone(this.value(match[2])));
        } else {
          this.removePath(item, this.path(part));
        }
      }
    }
  }

  evaluate(expression: string, item: Item): boolean {
    const tokens = expression
      .replace(/(<=|>=|<>|[()=<>])/g, ' $1 ')
      .split(/\s+/)
      .filter(Boolean);
    let index = 0;
    const next = (): string => tokens[index++];
    const expect = (token: string): void => {
      if (next() !== token) throw new Error(`Malformed condition: ${expression}`);
    };

    const primary = (): boolean => {
      const token = next();
      if (token === '(') {
        const result = or();
        expect(')');
        return result;
      }
      if (token === 'contains') {
        expect('(');
        const container = this.readPath(item, this.path(next().replace(/,$/, '')));
        const operand = this.value(next());
        expect(')');
        if (Array.isArray(container)) return container.includes(operand);
        return typeof container === 'string' && container.includes(String(operand));
      }
      if (token === 'attribute_exists' || token === 'attribute_not_exists') {
        expect('(');
        const exists = this.readPath(item, this.path(next())) !== undefined;
        expect(')');
        return token === 'attribute_exists' ? exists : !exists;
      }
      const actual = this.readPath(item, this.path(token));
      const operator = next();
      if (operator === 'BETWEEN') {
        const low = this.value(next()) as string;
        expect('AND');
        const high = this.value(next()) as string;
        return actual !== undefined && (actual as string) >= low && (actual as string) <= high;
      }
      return compare(actual, operator, this.value(next()));
    };
    const and = (): boolean => {
      let result = primary();
      while (tokens[index] === 'AND') {
        index += 1;
        result = primary() && result;
      }
      return result;
    };
    const or = (): boolean => {
      let result = and();
      while (tokens[index] === 'OR') {
        index += 1;
        result = and() || result;
      }
      return result;
    };

    const result = or();
    if (index !== tokens.length) throw new Error(`Malformed condition: ${expression}`);
    return result;
  }

  assertAllUsed(): void {
    const unusedNames = Object.keys(this.names).filter((name) => !this.usedNames.has(name));
    const unusedValues = Object.keys(this.values).filter((value) => !this.usedValues.has(value));
    if (unusedNames.length > 0 || unusedValues.length > 0) {
      throw new Error(
        `ValidationException: unused expression attributes ${[...unusedNames, ...unusedValues].join(', ')}`,
      );
    }
  }

  private path(raw: string): string[] {
    return raw.split('.').map((segment) => {
      if (!segment.startsWith('#')) return segment;
      if (!(segment in this.names)) throw new Error(`ValidationException: unknown name ${segment}`);
      this.usedNames.add(segment);
      return this.names[segment];
    });
  }

  private value(placeholder: string): unknown {
    if (!(placeholder in this.values)) {
      throw new Error(`ValidationException: unknown value ${placeholder}`);
    }
    this.usedValues.add(placeholder);
    return this.values[placeholder];
  }

  private readPath(item: Item, path: string[]): unknown {
    let current: unknown = item;
    for (const segment of path) {
      if (!current || typeof current !== 'object') return undefined;
      current = (current as Item)[segment];
    }
    return current;
  }

  private parent(item: Item, path: string[]): Item {
    const parent = this.readPath(item, path.slice(0, -1));
    if (!parent || typeof parent !== 'object') {
      throw new Error(`ValidationException: invalid document path ${path.join('.')}`);
    }
    return parent as Item;
  }

  private setPath(item: Item, path: string[], value: unknown): void {
    this.parent(item, path)[path.at(-1) as string] = value;
  }

  private removePath(item: Item, path: string[]): void {
    delete this.parent(item, path)[path.at(-1) as string];
  }
}

function splitTopLevelComma(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(input.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function compare(actual: unknown, operator: string, expected: unknown): boolean {
  if (actual === undefined) return operator === '<>';
  const [left, right] = [actual as string, expected as string];
  switch (operator) {
    case '=':
      return left === right;
    case '<>':
      return left !== right;
    case '<':
      return left < right;
    case '<=':
      return left <= right;
    case '>':
      return left > right;
    case '>=':
      return left >= right;
    default:
      throw new Error(`Unsupported operator ${operator}`);
  }
}

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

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
