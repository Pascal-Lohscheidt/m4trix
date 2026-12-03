import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import v109DynamoFixture from './__fixtures__/schema/v1-0.9-dynamo.json' with { type: 'json' };
import v109FsFixture from './__fixtures__/schema/v1-0.9-fs.json' with { type: 'json' };
import v1011DynamoFixture from './__fixtures__/schema/v1-0.11-dynamo.json' with { type: 'json' };
import {
  CURRENT_SCHEMA_VERSION,
  isUnsupportedSchemaVersionError,
  runUpcastChain,
  TRACING_WRITER,
  tryUpcastRun,
  tryUpcastTrace,
  UnsupportedSchemaVersionError,
  upcastRun,
  upcastTrace,
} from './schema.js';
import { DynamoStructureStoreAdapter } from './storage-adapter/dynamo-structure-store-adapter.js';
import { FsPayloadStoreAdapter } from './storage-adapter/fs-payload-store-adapter.js';
import { FsStructureStoreAdapter } from './storage-adapter/fs-structure-store-adapter.js';
import { TraceStore } from './trace-store.js';
import { TraceViewerApi } from './trace-viewer-api.js';
import { Tracer } from './tracer.js';
import type { Trace, TraceRun } from './types.js';

describe('schema versioning & upcasting', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('passes current v1 traces and runs through unchanged', () => {
    const trace = v109FsFixture.trace;
    const run = v109FsFixture.runs[0];

    expect(upcastTrace(trace)).toEqual(trace);
    expect(upcastRun(run)).toEqual(run);
  });

  it('applies sequential upcasters without mutating the stored input', () => {
    const stored = Object.freeze({
      schemaVersion: 1,
      traceId: 't1',
      legacyName: 'old-name',
    });

    const result = runUpcastChain<{ schemaVersion: 3; traceId: string; title: string }>(stored, {
      kind: 'trace',
      currentVersion: 3,
      upcasters: {
        1: ({ legacyName, ...rest }) => ({
          ...rest,
          schemaVersion: 2,
          name: legacyName,
        }),
        2: ({ name, ...rest }) => ({
          ...rest,
          schemaVersion: 3,
          title: `v3:${String(name)}`,
        }),
      },
    });

    expect(result).toEqual({
      ok: true,
      value: { schemaVersion: 3, traceId: 't1', title: 'v3:old-name' },
    });
    expect(stored).toEqual({ schemaVersion: 1, traceId: 't1', legacyName: 'old-name' });
  });

  it('rejects records written with a newer schemaVersion', () => {
    const newerTrace = { ...v109FsFixture.trace, schemaVersion: CURRENT_SCHEMA_VERSION + 1 };
    const result = tryUpcastTrace(newerTrace);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(UnsupportedSchemaVersionError);
      expect(isUnsupportedSchemaVersionError(result.error)).toBe(true);
      expect(result.error.kind).toBe('trace');
      expect(result.error.foundVersion).toBe(CURRENT_SCHEMA_VERSION + 1);
      expect(result.error.maxSupportedVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(result.error.recordId).toBe(v109FsFixture.trace.traceId);
    }

    expect(() => upcastTrace(newerTrace)).toThrow(UnsupportedSchemaVersionError);
    expect(() =>
      upcastRun({ ...v109FsFixture.runs[0], schemaVersion: CURRENT_SCHEMA_VERSION + 1 }),
    ).toThrow(UnsupportedSchemaVersionError);
  });

  it('rejects missing, non-integer, or non-positive schemaVersion values unless defaulted', () => {
    for (const invalid of [undefined, null, 0, -1, 1.5, '1', Number.NaN]) {
      expect(tryUpcastTrace({ ...v109FsFixture.trace, schemaVersion: invalid }).ok).toBe(false);
    }
    expect(tryUpcastTrace(null).ok).toBe(false);
    expect(tryUpcastRun([]).ok).toBe(false);

    const defaulted = runUpcastChain<{ structure: Record<string, number> }>(
      { structure: {} },
      { kind: 'shipper-state', currentVersion: 1, upcasters: {}, defaultVersion: 1 },
    );
    expect(defaulted).toEqual({ ok: true, value: { structure: {} } });
  });

  it('fails cleanly when an upcaster step is missing from the chain', () => {
    const result = runUpcastChain(
      { schemaVersion: 1, traceId: 't1' },
      { kind: 'trace', currentVersion: 3, upcasters: { 1: (v) => ({ ...v, schemaVersion: 2 }) } },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('Missing upcaster for trace schemaVersion 2 -> 3');
    }
  });

  it('reads historical v1 filesystem fixtures through FsStructureStoreAdapter and TraceViewerApi', async () => {
    const root = await mkdtemp(join(tmpdir(), 'm4trix-schema-fixture-'));
    tempDirs.push(root);

    const traceDir = join(root, 'traces', v109FsFixture.trace.traceId);
    await mkdir(traceDir, { recursive: true });
    await writeFile(join(traceDir, 'trace.json'), JSON.stringify(v109FsFixture.trace, null, 2));
    await writeFile(
      join(traceDir, 'runs.ndjson'),
      `${v109FsFixture.runs.map((run) => JSON.stringify(run)).join('\n')}\n`,
    );
    for (const [ref, payload] of Object.entries(v109FsFixture.payloads)) {
      const fullPath = join(root, ref);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, JSON.stringify(payload));
    }

    const store = TraceStore.of({
      structureStoreAdapter: new FsStructureStoreAdapter({ path: root }),
      payloadStoreAdapter: new FsPayloadStoreAdapter({ path: root }),
    });
    const api = TraceViewerApi.from(store);

    const listed = await api.listTraces();
    expect(listed.traces).toEqual([v109FsFixture.trace]);

    const tree = await api.getTraceTree(v109FsFixture.trace.traceId);
    expect(tree?.trace).toEqual(v109FsFixture.trace);
    expect(tree?.root.runId).toBe('run-root');
    expect(tree?.root.children.map((child) => child.runId)).toEqual(['run-llm']);

    const example = await api.getTraceExample(v109FsFixture.trace.traceId);
    expect(example).toMatchObject({
      traceId: v109FsFixture.trace.traceId,
      input: { question: 'Where is my order?' },
      output: { answer: 'On the way.' },
    });
  });

  it('reads historical 0.9 and 0.11 DynamoDB item fixtures into the current Trace and TraceRun shape', async () => {
    for (const fixture of [v109DynamoFixture, v1011DynamoFixture]) {
      const items = fixture.items as Array<Record<string, unknown>>;
      const traceId = String(items[0].pk);
      const client = {
        send: vi.fn(async () => ({ Items: items })),
      } as unknown as DynamoDBDocumentClient;
      const adapter = new DynamoStructureStoreAdapter({ tableName: 'traces', client });

      const record = await adapter.getTrace(traceId);
      expect(record).not.toBeNull();
      expect(record?.trace.schemaVersion).toBe(1);
      expect(record?.trace.traceId).toBe(traceId);
      expect(record?.trace.annotation).toBeDefined();
      expect(record?.runs).toHaveLength(1);
      expect(record?.runs[0].schemaVersion).toBe(1);
      expect(record?.runs[0].annotation).toBeDefined();
    }
  });

  it('stamps schemaVersion and writer on newly recorded traces and runs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'm4trix-schema-writer-'));
    tempDirs.push(root);

    const store = TraceStore.of({
      structureStoreAdapter: new FsStructureStoreAdapter({ path: root }),
      payloadStoreAdapter: new FsPayloadStoreAdapter({ path: root }),
    });
    const tracer = Tracer.from(store);
    await tracer.handleChainStart({ name: 'Root' }, { q: 'hi' }, 'root-1');
    await tracer.handleChainEnd({ a: 'ok' }, 'root-1');
    await tracer.flush();

    const record = await store.getTrace('root-1');
    expect(record?.trace).toMatchObject<Partial<Trace>>({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      writer: TRACING_WRITER,
    });
    expect(record?.runs[0]).toMatchObject<Partial<TraceRun>>({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      writer: TRACING_WRITER,
    });
    expect(TRACING_WRITER).toMatch(/^@m4trix\/tracing@/);
  });
});
