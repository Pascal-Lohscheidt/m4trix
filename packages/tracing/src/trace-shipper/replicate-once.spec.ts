import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readAnnotationHistory } from '../audit-history.js';
import { buildRecordTimeAnnotation } from '../record-labels.js';
import { UnsupportedSchemaVersionError } from '../schema.js';
import { FsStructureStoreAdapter } from '../storage-adapter/fs-structure-store-adapter.js';
import type { PayloadStoreAdapter, StructureStoreAdapter, Trace, TraceRun } from '../types.js';
import { blobsDirReplicated } from './collect-refs.js';
import { listPending } from './list-pending.js';
import { replicateOnce } from './replicate-once.js';
import { emptyShipperState, shipperStatePath } from './shipper-state.js';
import type { RetentionOptions, ShippedRuns } from './types.js';

describe('trace-shipper', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'm4trix-trace-shipper-'));
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it('lists pending payloads and skips tmp files', async () => {
    await writePayload(root, 'trace-1', 'run-1', 'input.json', '{"a":1}');
    await mkdir(join(root, 'traces', 'trace-1', 'payloads', 'run-1'), { recursive: true });
    await writeFile(join(root, 'traces', 'trace-1', 'payloads', 'run-1', 'output.json.tmp'), '{}');

    const pending = await listPending(root, emptyShipperState());
    expect(pending.payloads).toHaveLength(1);
    expect(pending.payloads[0]).toMatchObject({
      kind: 'payload',
      ref: 'traces/trace-1/payloads/run-1/input.json',
    });
  });

  it('uploads payloads before structure and deletes local payload files', async () => {
    const inputRef = 'traces/trace-1/payloads/run-1/input.json';
    const inputPath = await writePayload(root, 'trace-1', 'run-1', 'input.json', '{"q":"hi"}');
    await writeStructure(root, 'trace-1', makeTrace(), [
      makeRun({ inputRef, outputRef: undefined }),
    ]);

    const uploadedPayloadRefs: string[] = [];
    const upsertedTraces: Trace[] = [];
    const upsertedRuns: TraceRun[][] = [];

    const payloadDest: PayloadStoreAdapter = {
      putJson: vi.fn(),
      getJson: vi.fn(),
      putStream: vi.fn(async (ref, body) => {
        uploadedPayloadRefs.push(ref);
        for await (const _chunk of body) {
          // drain
        }
        return ref;
      }),
    };

    const structureDest: StructureStoreAdapter = {
      upsertTrace: vi.fn(async (trace) => {
        upsertedTraces.push(trace);
      }),
      upsertRun: vi.fn(),
      upsertRunBatch: vi.fn(async (runs) => {
        upsertedRuns.push(runs);
      }),
      getTrace: vi.fn(),
      listTraces: vi.fn(),
      patchTraceAnnotation: vi.fn(),
      patchRunAnnotation: vi.fn(),
    };

    const first = await replicateOnce({ root, payloadDest, structureDest });
    expect(first.uploadedPayloads).toBe(1);
    expect(first.uploadedStructure).toBe(2);
    expect(uploadedPayloadRefs).toEqual([inputRef]);
    expect(upsertedTraces).toHaveLength(1);
    expect(upsertedRuns).toHaveLength(1);

    await expect(access(inputPath)).rejects.toMatchObject({ code: 'ENOENT' });

    const second = await replicateOnce({ root, payloadDest, structureDest });
    expect(second.uploadedPayloads).toBe(0);
    expect(second.uploadedStructure).toBe(0);
  });

  it('defers structure upload while a referenced payload is still waiting on local disk', async () => {
    const inputRef = 'traces/trace-1/payloads/run-1/input.json';
    await writePayload(root, 'trace-1', 'run-1', 'input.json', '{"q":"hi"}');
    await writeStructure(root, 'trace-1', makeTrace(), [makeRun({ inputRef })]);
    const destinations = createDestinations({ failPayloadsOnce: [inputRef] });

    const result = await replicateOnce({ root, ...destinations });

    expect(result).toMatchObject({ uploadedPayloads: 0, uploadedStructure: 0 });
    expect(destinations.traces.size).toBe(0);
    expect(destinations.runs.size).toBe(0);
  });

  it('defers runs.ndjson and trace.json until _blobs files finish uploading', async () => {
    const inputRef = 'traces/trace-1/payloads/run-1/input.json';
    const blobRef = 'traces/trace-1/payloads/_blobs/deadbeef.json';
    await writePayload(
      root,
      'trace-1',
      'run-1',
      'input.json',
      '{"blob":{"$m4trixBlob":"deadbeef"}}',
    );
    await writePayload(root, 'trace-1', '_blobs', 'deadbeef.json', '{"$m4trixBlobData":true}');
    await writeStructure(root, 'trace-1', makeTrace(), [makeRun({ inputRef })]);

    expect(await blobsDirReplicated(root, 'trace-1')).toBe(false);
    expect(await blobsDirReplicated(root, 'missing-trace')).toBe(true);

    const destinations = createDestinations({ failPayloadsOnce: [blobRef] });

    // First tick: input.json uploads, _blobs/deadbeef.json fails -> structure must stay deferred.
    const first = await replicateOnce({ root, ...destinations });
    expect(first).toMatchObject({
      uploadedPayloads: 1,
      uploadedStructure: 0,
      failures: [{ ref: blobRef, message: 'S3 503' }],
    });
    expect(destinations.runs.size).toBe(0);
    expect(destinations.traces.size).toBe(0);
    expect(await blobsDirReplicated(root, 'trace-1')).toBe(false);

    // Second tick: _blobs/deadbeef.json uploads and is unlinked -> structure ships.
    const second = await replicateOnce({ root, ...destinations });
    expect(second).toMatchObject({
      uploadedPayloads: 1,
      uploadedStructure: 2,
      failures: [],
    });
    expect(await blobsDirReplicated(root, 'trace-1')).toBe(true);
    expect(destinations.payloadRefs.sort()).toEqual([blobRef, inputRef]);
    expect(destinations.runs.has('run-1')).toBe(true);
    expect(destinations.traces.has('trace-1')).toBe(true);
  });

  it('persists structure progress under .shipper/state.json', async () => {
    await writeStructure(root, 'trace-1', makeTrace(), [makeRun()]);
    const destinations = createDestinations();

    await replicateOnce({ root, ...destinations });

    const raw = JSON.parse(await readFile(shipperStatePath(root), 'utf-8'));
    expect(raw).toEqual({
      schemaVersion: 1,
      structure: {
        'traces/trace-1/runs.ndjson': expect.any(Number),
        'traces/trace-1/trace.json': expect.any(Number),
      },
    });
  });

  it('recovers on the next tick when an upload fails part-way through a tick', async () => {
    const inputRef = 'traces/trace-1/payloads/run-1/input.json';
    const outputRef = 'traces/trace-1/payloads/run-1/output.json';
    await writePayload(root, 'trace-1', 'run-1', 'input.json', '{"q":"hi"}');
    await writePayload(root, 'trace-1', 'run-1', 'output.json', '{"a":"yo"}');
    await writeStructure(root, 'trace-1', makeTrace(), [makeRun({ inputRef, outputRef })]);
    const destinations = createDestinations({ failPayloadsOnce: [outputRef] });

    const first = await replicateOnce({ root, ...destinations });
    expect(first).toMatchObject({
      uploadedPayloads: 1,
      uploadedStructure: 0,
      failures: [{ ref: outputRef, message: 'S3 503' }],
    });

    const second = await replicateOnce({ root, ...destinations });
    expect(second).toMatchObject({ uploadedPayloads: 1, uploadedStructure: 2, failures: [] });
    expect(destinations.payloadRefs.sort()).toEqual([inputRef, outputRef]);
    expect(destinations.runs.get('run-1')).toMatchObject({ inputRef, outputRef });
    expect(destinations.traces.get('trace-1')).toBeDefined();
  });

  it('ships structure whose payloads an earlier interrupted tick already uploaded', async () => {
    const inputRef = 'traces/trace-1/payloads/run-1/input.json';
    await writeStructure(root, 'trace-1', makeTrace(), [makeRun({ inputRef })]);
    // State written by an older sidecar that crashed after deleting the payload.
    await mkdir(join(root, '.shipper'), { recursive: true });
    await writeFile(shipperStatePath(root), JSON.stringify({ payloads: {}, structure: {} }));
    const destinations = createDestinations();

    const result = await replicateOnce({ root, ...destinations });

    expect(result).toMatchObject({ uploadedStructure: 2, pendingStructure: 0 });
    expect(destinations.runs.get('run-1')).toMatchObject({ inputRef });
  });

  it('keeps shipping other traces when one item keeps failing', async () => {
    await writeStructure(root, 'poisoned', makeTrace({ traceId: 'poisoned' }), [
      makeRun({ traceId: 'poisoned', runId: 'bad-run' }),
    ]);
    await writeStructure(root, 'healthy', makeTrace({ traceId: 'healthy' }), [
      makeRun({ traceId: 'healthy', runId: 'good-run' }),
    ]);
    const destinations = createDestinations({ failRunIds: ['bad-run'] });

    const result = await replicateOnce({ root, ...destinations });

    expect(result.failures).toEqual([
      { ref: 'traces/poisoned/runs.ndjson', message: 'item too large' },
    ]);
    expect(destinations.runs.has('good-run')).toBe(true);
    expect(destinations.traces.has('healthy')).toBe(true);
    expect(destinations.traces.has('poisoned')).toBe(false);
    expect(result.pendingStructure).toBe(2);
  });

  it('ships what has changed of a trace that goes on, and not what has ended before', async () => {
    const { shippedRuns, pass } = passes(root);
    const root1 = makeRun();
    const call = makeRun({ runId: 'call', parentRunId: 'run-1' });
    const ended = { status: 'success', endTime: '2026-01-01T00:00:01.000Z' } as const;

    expect(await pass([root1, call])).toEqual(['run-1', 'call']);
    expect(await pass([root1, { ...call, ...ended }])).toEqual(['run-1', 'call']);
    const other = makeRun({ runId: 'other', parentRunId: 'run-1' });
    expect(await pass([root1, { ...call, ...ended }, other])).toEqual(['run-1', 'other']);
    // One that ends once more is another version of it.
    const later = { ...call, ...ended, endTime: '2026-01-01T00:00:02.000Z' };
    expect(await pass([root1, later, other])).toEqual(['run-1', 'call', 'other']);

    // Nothing is remembered of a trace that is over: it does not change any more.
    const all = [root1, call, other].map((run) => ({ ...run, ...ended }));
    expect(await pass(all, ended)).toEqual(['run-1', 'call', 'other']);
    expect(shippedRuns.size).toBe(0);
  });

  it('ships a run again when that has failed', async () => {
    const options: DestinationOptions = { failRunIds: ['run-1'] };
    const { shippedRuns, pass } = passes(root, options);
    const run = makeRun({ status: 'success', endTime: '2026-01-01T00:00:01.000Z' });
    expect(await pass([run])).toEqual(['run-1']);
    expect(shippedRuns.size).toBe(0);
    options.failRunIds = [];
    expect(await pass([run])).toEqual(['run-1']);
    expect(await pass([run])).toEqual([]);
  });

  it('remembers nothing of a trace that it has removed', async () => {
    const { shippedRuns, pass } = passes(root, {}, { finishedMs: 0, runningMs: 0 });
    // Its process is gone, so nobody has written an end.
    await pass([makeRun(), makeRun({ runId: 'call', endTime: '2026-01-01T00:00:01.000Z' })]);
    await expect(access(join(root, 'traces', 'trace-1'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(shippedRuns.size).toBe(0);
  });

  it('removes a finished trace from local disk once it is fully shipped and retention allows', async () => {
    const inputRef = 'traces/trace-1/payloads/run-1/input.json';
    await writePayload(root, 'trace-1', 'run-1', 'input.json', '{"q":"hi"}');
    await writeStructure(root, 'trace-1', makeTrace({ status: 'success' }), [
      makeRun({ inputRef, status: 'success' }),
    ]);
    const destinations = createDestinations();

    const result = await replicateOnce({
      root,
      ...destinations,
      retention: { finishedMs: 0, runningMs: 60_000 },
    });

    expect(result).toMatchObject({ uploadedStructure: 2, removedTraces: 1, failures: [] });
    await expect(access(join(root, 'traces', 'trace-1'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(JSON.parse(await readFile(shipperStatePath(root), 'utf-8'))).toEqual({
      schemaVersion: 1,
      structure: {},
    });
  });

  it('keeps shipped traces on local disk when no retention is configured', async () => {
    await writeStructure(root, 'trace-1', makeTrace({ status: 'success' }), [makeRun()]);
    const destinations = createDestinations();

    const result = await replicateOnce({ root, ...destinations });

    expect(result).toMatchObject({ uploadedStructure: 2, removedTraces: 0 });
    await access(join(root, 'traces', 'trace-1', 'trace.json'));
  });

  it('never ships arbitrary or human local annotations, while shipping record-time tracer labels', async () => {
    await writeStructure(root, 'trace-1', makeTrace({ annotation: { local: true } }), [
      makeRun({ annotation: { local: 'run' } }),
    ]);
    const destinations = createDestinations();

    await replicateOnce({ root, ...destinations });

    expect(destinations.traces.get('trace-1')).toEqual(makeTrace());
    expect(destinations.runs.get('run-1')).toEqual(makeRun());
  });

  it('ships record-time tracer labels while stripping sibling human/local annotations', async () => {
    const ts = '2026-01-01T00:00:00.000Z';
    const traceSeed = buildRecordTimeAnnotation({ pii: 'freeOfPII', env: 'prod' }, ts);
    const runSeed = buildRecordTimeAnnotation({ issues: ['tone'] }, ts);

    await writeStructure(
      root,
      'trace-1',
      makeTrace({
        annotation: {
          local: true,
          labels: {
            ...(traceSeed?.labels as Record<string, unknown>),
            quality: 'good',
          },
          history: {
            ...(traceSeed?.history as Record<string, unknown>),
            'human-1': {
              id: 'human-1',
              kind: 'label',
              target: 'quality',
              oldValue: null,
              newValue: 'good',
              author: 'alice',
              timestamp: ts,
            },
          },
        },
      }),
      [
        makeRun({
          annotation: {
            note: 'local-only',
            ...runSeed,
          },
        }),
      ],
    );

    const destinations = createDestinations();
    await replicateOnce({ root, ...destinations });

    expect(destinations.traces.get('trace-1')).toEqual(makeTrace({ annotation: traceSeed }));
    expect(destinations.runs.get('run-1')).toEqual(makeRun({ annotation: runSeed }));
  });

  it('is idempotent across repeated replicateOnce passes with zero duplicate history entries', async () => {
    const destRoot = await mkdtemp(join(tmpdir(), 'm4trix-trace-shipper-dest-'));
    try {
      const ts = '2026-01-01T00:00:00.000Z';
      const traceSeed = buildRecordTimeAnnotation({ pii: 'freeOfPII', env: 'prod' }, ts);
      const runSeed = buildRecordTimeAnnotation({ pii: 'freeOfPII' }, ts);
      const destinations = createDestinations();
      const structureDest = new FsStructureStoreAdapter({ path: destRoot });

      await writeStructure(root, 'trace-1', makeTrace({ annotation: traceSeed }), [
        makeRun({ annotation: runSeed }),
      ]);

      const first = await replicateOnce({
        root,
        payloadDest: destinations.payloadDest,
        structureDest,
      });
      expect(first.uploadedStructure).toBe(2);

      // Rewrite local files with updated status and newer mtime so shipper re-ships them.
      await writeStructure(
        root,
        'trace-1',
        makeTrace({ status: 'success', annotation: traceSeed }),
        [makeRun({ status: 'success', annotation: runSeed })],
      );
      const future = new Date(Date.now() + 10_000);
      await utimes(join(root, 'traces', 'trace-1', 'trace.json'), future, future);
      await utimes(join(root, 'traces', 'trace-1', 'runs.ndjson'), future, future);

      const second = await replicateOnce({
        root,
        payloadDest: destinations.payloadDest,
        structureDest,
      });
      expect(second.uploadedStructure).toBe(2);

      const stored = await structureDest.getTrace('trace-1');
      expect(stored?.trace.status).toBe('success');
      expect(stored?.trace.annotation).toEqual(traceSeed);
      expect(readAnnotationHistory(stored?.trace.annotation)).toHaveLength(2);
      expect(stored?.runs[0]?.annotation).toEqual(runSeed);
      expect(readAnnotationHistory(stored?.runs[0]?.annotation)).toHaveLength(1);
    } finally {
      await rm(destRoot, { force: true, recursive: true });
    }
  });

  it('refuses a newer shipper state file and leaves it untouched', async () => {
    const newerState = `${JSON.stringify({ schemaVersion: 2, structure: { 'traces/t/trace.json': 1 } }, null, 2)}\n`;
    await mkdir(join(root, '.shipper'), { recursive: true });
    await writeFile(shipperStatePath(root), newerState);
    const destinations = createDestinations();

    await expect(replicateOnce({ root, ...destinations })).rejects.toThrow(
      UnsupportedSchemaVersionError,
    );
    expect(await readFile(shipperStatePath(root), 'utf-8')).toBe(newerState);
  });

  it('records failures for newer-version local traces and runs without blocking compatible traces', async () => {
    await writeStructure(root, 'compatible', makeTrace({ traceId: 'compatible' }), [
      makeRun({ traceId: 'compatible', runId: 'run-ok' }),
    ]);
    const futureDir = join(root, 'traces', 'future');
    await mkdir(futureDir, { recursive: true });
    await writeFile(
      join(futureDir, 'trace.json'),
      JSON.stringify({ ...makeTrace({ traceId: 'future' }), schemaVersion: 2 }),
    );
    await writeFile(
      join(futureDir, 'runs.ndjson'),
      `${JSON.stringify({ ...makeRun({ traceId: 'future', runId: 'run-v2' }), schemaVersion: 2 })}\n`,
    );
    const destinations = createDestinations();

    const result = await replicateOnce({ root, ...destinations });

    expect(destinations.traces.has('compatible')).toBe(true);
    expect(destinations.runs.has('run-ok')).toBe(true);
    expect(destinations.traces.has('future')).toBe(false);
    expect(destinations.runs.has('run-v2')).toBe(false);
    expect(result.failures).toEqual([
      expect.objectContaining({
        ref: 'traces/future/runs.ndjson',
        message: expect.stringContaining('schemaVersion 2'),
      }),
    ]);
  });
});

async function writePayload(
  root: string,
  traceId: string,
  runId: string,
  fileName: string,
  content: string,
): Promise<string> {
  const dir = join(root, 'traces', traceId, 'payloads', runId);
  await mkdir(dir, { recursive: true });
  const absolutePath = join(dir, fileName);
  await writeFile(absolutePath, content);
  return absolutePath;
}

async function writeStructure(
  root: string,
  traceId: string,
  trace: Trace,
  runs: TraceRun[],
): Promise<void> {
  const dir = join(root, 'traces', traceId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'trace.json'), `${JSON.stringify(trace, null, 2)}\n`);
  await writeFile(
    join(dir, 'runs.ndjson'),
    `${runs.map((run) => JSON.stringify(run)).join('\n')}\n`,
  );
}

type DestinationOptions = {
  failPayloadsOnce?: string[];
  failRunIds?: string[];
};

/** Passes of one sidecar over a trace, each with the ids of the runs that it sends. */
function passes(root: string, options?: DestinationOptions, retention?: RetentionOptions) {
  const destinations = createDestinations(options);
  const shippedRuns: ShippedRuns = new Map();
  let writtenAt = Date.now() / 1_000 - 1_000;
  const pass = async (runs: TraceRun[], trace?: Partial<Trace>): Promise<string[]> => {
    await writeStructure(root, 'trace-1', makeTrace(trace), runs);
    writtenAt += 1;
    for (const file of ['trace.json', 'runs.ndjson']) {
      await utimes(join(root, 'traces', 'trace-1', file), writtenAt, writtenAt);
    }
    const send = vi.mocked(destinations.structureDest.upsertRunBatch as SendRuns).mockClear();
    await replicateOnce({ root, ...destinations, shippedRuns, retention });
    return send.mock.calls.flatMap(([batch]) => batch.map(({ runId }) => runId));
  };
  return { shippedRuns, pass };
}
type SendRuns = NonNullable<StructureStoreAdapter['upsertRunBatch']>;

function createDestinations(options: DestinationOptions = {}) {
  const failOnce = new Set(options.failPayloadsOnce);
  const payloadRefs: string[] = [];
  const traces = new Map<string, Trace>();
  const runs = new Map<string, TraceRun>();

  const payloadDest: PayloadStoreAdapter = {
    putJson: vi.fn(),
    getJson: vi.fn(),
    putStream: vi.fn(async (ref, body) => {
      for await (const _chunk of body) {
        // drain
      }
      if (failOnce.delete(ref)) throw new Error('S3 503');
      payloadRefs.push(ref);
      return ref;
    }),
  };
  const structureDest: StructureStoreAdapter = {
    upsertTrace: vi.fn(async (trace) => {
      traces.set(trace.traceId, trace);
    }),
    upsertRun: vi.fn(),
    upsertRunBatch: vi.fn(async (batch: TraceRun[]) => {
      if (batch.some((run) => options.failRunIds?.includes(run.runId))) {
        throw new Error('item too large');
      }
      for (const run of batch) runs.set(run.runId, run);
    }),
    getTrace: vi.fn(),
    listTraces: vi.fn(),
    patchTraceAnnotation: vi.fn(),
    patchRunAnnotation: vi.fn(),
  };

  return { payloadDest, structureDest, payloadRefs, traces, runs };
}

function makeTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    rootRunId: 'run-1',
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
