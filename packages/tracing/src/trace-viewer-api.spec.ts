import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  exportDataset,
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  type PayloadStoreAdapter,
  readAnnotationHistory,
  type StructureStoreAdapter,
  type Trace,
  type TraceRun,
  TraceStore,
  TraceViewerApi,
} from './index.js';

describe('TraceViewerApi', () => {
  it('lists traces and reads trace records through TraceStore', async () => {
    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    const payloadStoreAdapter = new MemoryPayloadStoreAdapter();
    const api = TraceViewerApi.from(TraceStore.of({ payloadStoreAdapter, structureStoreAdapter }));
    await structureStoreAdapter.upsertTrace(makeTrace());
    await structureStoreAdapter.upsertRun(makeRun({ runId: 'root' }));

    await expect(api.listTraces({ projectId: 'demo' })).resolves.toEqual({
      traces: [makeTrace()],
    });
    await expect(api.getTrace('trace-1')).resolves.toEqual({
      trace: makeTrace(),
      runs: [makeRun({ runId: 'root' })],
    });
  });

  it('assembles runs into a start-time ordered parent-child tree', async () => {
    const trace = makeTrace();
    const runs = [
      makeRun({ runId: 'root', name: 'Root' }),
      makeRun({
        runId: 'child-2',
        parentRunId: 'root',
        name: 'Second child',
        startTime: '2026-01-01T00:00:02.000Z',
      }),
      makeRun({
        runId: 'child-1',
        parentRunId: 'root',
        name: 'First child',
        startTime: '2026-01-01T00:00:01.000Z',
      }),
      makeRun({ runId: 'grandchild', parentRunId: 'child-1', name: 'Grandchild' }),
    ];
    const api = TraceViewerApi.from(
      TraceStore.of({
        payloadStoreAdapter: new MemoryPayloadStoreAdapter(),
        structureStoreAdapter: new StaticStructureStoreAdapter(trace, runs),
      }),
    );

    await expect(api.getTraceTree('trace-1')).resolves.toEqual({
      trace,
      root: {
        ...runs[0],
        children: [
          {
            ...runs[2],
            children: [{ ...runs[3], children: [] }],
          },
          {
            ...runs[1],
            children: [],
          },
        ],
      },
    });
  });

  it('returns null when a trace tree cannot be found or has no root run', async () => {
    const missingApi = TraceViewerApi.from(
      TraceStore.of({
        payloadStoreAdapter: new MemoryPayloadStoreAdapter(),
        structureStoreAdapter: new MemoryStructureStoreAdapter(),
      }),
    );
    const rootlessApi = TraceViewerApi.from(
      TraceStore.of({
        payloadStoreAdapter: new MemoryPayloadStoreAdapter(),
        structureStoreAdapter: new StaticStructureStoreAdapter(makeTrace(), [
          makeRun({ parentRunId: 'missing-root' }),
        ]),
      }),
    );

    await expect(missingApi.getTraceTree('missing')).resolves.toBeNull();
    await expect(rootlessApi.getTraceTree('trace-1')).resolves.toBeNull();
  });

  it('patches trace and run annotations', async () => {
    const structureStoreAdapter = new MemoryStructureStoreAdapter();
    const api = TraceViewerApi.from(
      TraceStore.of({
        payloadStoreAdapter: new MemoryPayloadStoreAdapter(),
        structureStoreAdapter,
      }),
    );
    await structureStoreAdapter.upsertTrace(makeTrace());
    await structureStoreAdapter.upsertRun(makeRun({ runId: 'root' }));

    await expect(
      api.patchTraceAnnotation({ traceId: 'trace-1', annotation: { label: 'bug' } }),
    ).resolves.toEqual(expect.objectContaining({ annotation: { label: 'bug' } }));
    await expect(
      api.patchRunAnnotation({
        traceId: 'trace-1',
        runId: 'root',
        annotation: { note: 'check latency' },
      }),
    ).resolves.toEqual(expect.objectContaining({ annotation: { note: 'check latency' } }));
  });

  it('resolves payload refs', async () => {
    const payloadStoreAdapter = new MemoryPayloadStoreAdapter();
    const api = TraceViewerApi.from(
      TraceStore.of({
        payloadStoreAdapter,
        structureStoreAdapter: new MemoryStructureStoreAdapter(),
      }),
    );
    const ref = await payloadStoreAdapter.putJson('payload.json', { answer: 42 });

    await expect(api.getPayload(ref)).resolves.toEqual({ answer: 42 });
  });

  describe('curation and model-call extraction APIs', () => {
    let root: string;
    let store: TraceStore;
    let api: TraceViewerApi;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'm4trix-viewer-api-'));
      store = TraceStore.of({
        structureStoreAdapter: new FsStructureStoreAdapter({ path: root }),
        payloadStoreAdapter: new FsPayloadStoreAdapter({ path: root }),
      });
      api = TraceViewerApi.from(store);
    });

    afterEach(async () => {
      await rm(root, { force: true, recursive: true });
    });

    it('exposes label, bulkLabel, project tag groups, corrections, keep, and model calls end-to-end', async () => {
      const tagGroups = await api.putProjectTagGroups({
        projectId: 'demo',
        groups: [{ name: 'quality', values: ['good', 'bad'] }],
        updatedBy: 'alice',
      });
      expect(tagGroups.version).toBe(1);
      await expect(api.getProjectTagGroups('demo')).resolves.toEqual(tagGroups);

      const llm1InputRef = await store.putJsonPayload('traces/trace-1/payloads/llm-1/input.json', {
        messages: [
          { role: 'system', content: 'Be helpful.' },
          { role: 'user', content: 'What is 2+2?' },
        ],
      });
      const llm1OutputRef = await store.putJsonPayload(
        'traces/trace-1/payloads/llm-1/output.json',
        {
          generations: [[{ text: '5' }]],
        },
      );
      const llm2InputRef = await store.putJsonPayload('traces/trace-1/payloads/llm-2/input.json', {
        messages: [{ role: 'user', content: 'Say hi' }],
      });
      const llm2OutputRef = await store.putJsonPayload(
        'traces/trace-1/payloads/llm-2/output.json',
        {
          generations: [[{ text: 'Hi!' }]],
        },
      );

      await store.upsertTrace(makeTrace({ traceId: 'trace-1', projectId: 'demo', runCount: 4 }));
      await store.upsertTrace(makeTrace({ traceId: 'trace-2', projectId: 'demo', runCount: 1 }));
      await store.upsertRunBatch([
        makeRun({
          traceId: 'trace-1',
          runId: 'root',
          type: 'chain',
          startTime: '2026-01-01T00:00:00.000Z',
        }),
        makeRun({
          traceId: 'trace-1',
          runId: 'llm-2',
          parentRunId: 'root',
          type: 'chat_model',
          model: 'claude-sonnet-4-5',
          provider: 'anthropic',
          startTime: '2026-01-01T00:00:02.000Z',
          inputRef: llm2InputRef,
          outputRef: llm2OutputRef,
          tokens: { input: 5, output: 2 },
        }),
        makeRun({
          traceId: 'trace-1',
          runId: 'llm-1',
          parentRunId: 'root',
          type: 'llm',
          model: 'gpt-4o',
          provider: 'openai',
          startTime: '2026-01-01T00:00:01.000Z',
          inputRef: llm1InputRef,
          outputRef: llm1OutputRef,
          tokens: { input: 10, output: 3 },
        }),
        makeRun({
          traceId: 'trace-1',
          runId: 'tool-1',
          parentRunId: 'root',
          type: 'tool',
          startTime: '2026-01-01T00:00:01.500Z',
        }),
      ]);

      await expect(
        api.label({ traceId: 'trace-1', group: 'quality', value: 'good', author: 'alice' }),
      ).resolves.toEqual({ quality: 'good' });

      await expect(
        api.bulkLabel({
          traceIds: ['trace-1', 'trace-2'],
          group: 'pii',
          value: 'freeOfPII',
          author: 'alice',
        }),
      ).resolves.toEqual([
        { traceId: 'trace-1', labels: { quality: 'good', pii: 'freeOfPII' } },
        { traceId: 'trace-2', labels: { pii: 'freeOfPII' } },
      ]);

      const correction = await api.addCorrection({
        traceId: 'trace-1',
        runId: 'llm-1',
        output: { text: '4' },
        author: 'bob',
        note: 'math fix',
      });
      expect(correction?.author).toBe('bob');

      // Re-approve PII on llm-1 after correction so export succeeds.
      await api.label({
        traceId: 'trace-1',
        runId: 'llm-1',
        group: 'pii',
        value: 'freeOfPII',
        author: 'bob',
      });

      const kept = await api.setTraceKeep({ traceId: 'trace-1', keep: true, author: 'bob' });
      expect(kept?.keep).toBe(true);

      await expect(
        api.bulkSetTraceKeep({
          traceIds: ['trace-2', 'missing', 'trace-2'],
          keep: true,
          author: 'carol',
          note: 'bulk pin',
        }),
      ).resolves.toEqual([
        { traceId: 'trace-2', keep: true },
        { traceId: 'missing', keep: null },
      ]);
      const bulkPinnedTrace2 = await api.getTrace('trace-2');
      expect(bulkPinnedTrace2?.trace.keep).toBe(true);
      expect(readAnnotationHistory(bulkPinnedTrace2?.trace.annotation)).toContainEqual(
        expect.objectContaining({
          kind: 'keep',
          target: 'keep',
          oldValue: false,
          newValue: true,
          author: 'carol',
          note: 'bulk pin',
        }),
      );

      await expect(
        api.bulkSetTraceKeep({
          traceIds: ['trace-2'],
          keep: false,
          author: 'carol',
        }),
      ).resolves.toEqual([{ traceId: 'trace-2', keep: false }]);
      expect((await api.getTrace('trace-2'))?.trace.keep).toBeUndefined();

      // Non-LLM runs and missing traces/runs return null / [].
      await expect(api.getModelCall('missing', 'llm-1')).resolves.toBeNull();
      await expect(api.getModelCall('trace-1', 'tool-1')).resolves.toBeNull();
      await expect(api.getModelCallsForTrace('missing')).resolves.toEqual([]);

      const single = await api.getModelCall('trace-1', 'llm-1');
      expect(single).toMatchObject({
        sourceTraceId: 'trace-1',
        sourceRunId: 'llm-1',
        model: 'gpt-4o',
        provider: 'openai',
        labels: { quality: 'good', pii: 'freeOfPII' },
        correction: {
          author: 'bob',
          note: 'math fix',
          output: { text: '4' },
        },
      });

      // getModelCallsForTrace returns all llm/chat_model runs ordered chronologically.
      const calls = await api.getModelCallsForTrace('trace-1');
      expect(calls.map((c) => c.sourceRunId)).toEqual(['llm-1', 'llm-2']);

      // Extracted calls feed directly into exportDataset.
      const exported = exportDataset(calls, { format: 'openai-sft-jsonl' });
      expect(exported.manifest.recordCount).toBe(2);
      expect(JSON.parse(exported.lines[0])).toMatchObject({
        messages: [
          { role: 'system', content: 'Be helpful.' },
          { role: 'user', content: 'What is 2+2?' },
          { role: 'assistant', content: '4' },
        ],
      });
    });
  });
});

class StaticStructureStoreAdapter implements StructureStoreAdapter {
  constructor(
    private readonly trace: Trace,
    private readonly runs: TraceRun[],
  ) {}

  async upsertTrace(): Promise<void> {}

  async upsertRun(): Promise<void> {}

  async getTrace(traceId: string): Promise<{ trace: Trace; runs: TraceRun[] } | null> {
    if (traceId !== this.trace.traceId) return null;
    return { trace: this.trace, runs: this.runs };
  }

  async listTraces(): Promise<{ traces: Trace[] }> {
    return { traces: [this.trace] };
  }

  async patchTraceAnnotation(): Promise<Trace | null> {
    return null;
  }

  async patchRunAnnotation(): Promise<TraceRun | null> {
    return null;
  }
}

class MemoryStructureStoreAdapter implements StructureStoreAdapter {
  private readonly traces = new Map<string, Trace>();
  private readonly runs = new Map<string, TraceRun>();

  async upsertTrace(trace: Trace): Promise<void> {
    this.traces.set(trace.traceId, trace);
  }

  async upsertRun(run: TraceRun): Promise<void> {
    this.runs.set(run.runId, run);
  }

  async getTrace(traceId: string): Promise<{ trace: Trace; runs: TraceRun[] } | null> {
    const trace = this.traces.get(traceId);
    if (!trace) return null;
    return {
      trace,
      runs: [...this.runs.values()].filter((run) => run.traceId === traceId),
    };
  }

  async listTraces(): Promise<{ traces: Trace[]; nextCursor?: string }> {
    return { traces: [...this.traces.values()] };
  }

  async patchTraceAnnotation(input: {
    traceId: string;
    annotation: Record<string, unknown>;
    merge?: boolean;
  }): Promise<Trace | null> {
    const trace = this.traces.get(input.traceId);
    if (!trace) return null;
    const { mergeTraceAnnotation } = await import('./annotation-merge.js');
    const annotation = mergeTraceAnnotation(
      trace.annotation,
      input.annotation,
      input.merge ?? true,
    );
    const updated = { ...trace, annotation };
    if (annotation === undefined) delete updated.annotation;
    this.traces.set(input.traceId, updated);
    return updated;
  }

  async patchRunAnnotation(input: {
    traceId: string;
    runId: string;
    annotation: Record<string, unknown>;
    merge?: boolean;
  }): Promise<TraceRun | null> {
    const run = this.runs.get(input.runId);
    if (!run || run.traceId !== input.traceId) return null;
    const { mergeTraceAnnotation } = await import('./annotation-merge.js');
    const annotation = mergeTraceAnnotation(run.annotation, input.annotation, input.merge ?? true);
    const updated = { ...run, annotation };
    if (annotation === undefined) delete updated.annotation;
    this.runs.set(input.runId, updated);
    return updated;
  }
}

class MemoryPayloadStoreAdapter implements PayloadStoreAdapter {
  private readonly payloads = new Map<string, unknown>();

  async putJson(path: string, value: unknown): Promise<string> {
    this.payloads.set(path, value);
    return path;
  }

  async getJson<T = unknown>(ref: string): Promise<T> {
    return this.payloads.get(ref) as T;
  }
}

function makeTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    rootRunId: 'root',
    projectId: 'demo',
    name: 'Trace 1',
    status: 'running',
    startTime: '2026-01-01T00:00:00.000Z',
    runCount: 4,
    ...overrides,
  };
}

function makeRun(overrides: Partial<TraceRun> = {}): TraceRun {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    runId: 'root',
    type: 'chain',
    name: 'Run',
    status: 'running',
    startTime: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}
