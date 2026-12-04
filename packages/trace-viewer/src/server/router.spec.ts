import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BUILTIN_PII_TAG_GROUP,
  DatasetExportGuardError,
  type ModelCall,
  type ProjectTagGroupsConfig,
  RESERVED_CURATION_ANNOTATION_KEYS,
  type TraceViewerApi,
} from '@m4trix/tracing';
import { createHTTPHandler } from '@trpc/server/adapters/standalone';
import { describe, expect, it, vi } from 'vitest';
import { createFixtureTraceApi, PASSING_TRACE_ID } from '../mcp/test-fixtures';
import { type AppRouter, appRouter } from './router';

/** `appRouter` is exported as `AnyRouter` for portable .d.ts; tests need the concrete procedures. */
const createCaller = (appRouter as AppRouter).createCaller;

function makeModelCall(overrides: Partial<ModelCall> = {}): ModelCall {
  return {
    sourceTraceId: 't1',
    sourceRunId: 'r1',
    runName: 'ChatOpenAI',
    model: 'gpt-4o-mini',
    provider: 'openai',
    params: {},
    system: [{ type: 'text', text: 'You are a helpful assistant.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    tools: [],
    output: {
      content: [{ type: 'text', text: 'Hi there!' }],
      toolCalls: [],
      stopReason: 'stop',
    },
    usage: { input: 10, output: 5 },
    systemPromptHash: 'sys-hash-1',
    inputHash: 'in-hash-1',
    truncated: false,
    labels: { pii: 'freeOfPII', quality: 'good' },
    toolResults: [],
    ...overrides,
  };
}

describe('appRouter', () => {
  it('delegates traces.list to TraceViewerApi', async () => {
    const listTraces = vi.fn(async () => ({ traces: [] }));
    const traceViewerApi = {
      listTraces,
      getTraceTree: vi.fn(),
      getPayload: vi.fn(),
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });
    await expect(caller.traces.list({ limit: 5, projectId: 'p' })).resolves.toEqual({ traces: [] });
    expect(listTraces).toHaveBeenCalledWith({ limit: 5, projectId: 'p' });
  });

  it('accepts the cancelled status filter on traces.list', async () => {
    const listTraces = vi.fn(async () => ({ traces: [] }));
    const traceViewerApi = {
      listTraces,
      getTraceTree: vi.fn(),
      getPayload: vi.fn(),
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });
    await caller.traces.list({ status: 'cancelled' });
    expect(listTraces).toHaveBeenCalledWith({ status: 'cancelled' });
  });

  it('delegates traces.getTree', async () => {
    const getTraceTree = vi.fn(async () => null);
    const traceViewerApi = {
      listTraces: vi.fn(),
      getTraceTree,
      getPayload: vi.fn(),
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });
    await expect(caller.traces.getTree({ traceId: 't1' })).resolves.toBeNull();
    expect(getTraceTree).toHaveBeenCalledWith('t1');
  });

  it('delegates traces.getPayload', async () => {
    const getPayload = vi.fn(async () => ({ ok: true }));
    const traceViewerApi = {
      listTraces: vi.fn(),
      getTraceTree: vi.fn(),
      getPayload,
      patchTraceAnnotation: vi.fn(),
      patchRunAnnotation: vi.fn(),
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });
    await expect(caller.traces.getPayload({ ref: 'payload.json' })).resolves.toEqual({ ok: true });
    expect(getPayload).toHaveBeenCalledWith('payload.json');
  });

  it('delegates traces.patchAnnotation', async () => {
    const patchTraceAnnotation = vi.fn(async () => ({ traceId: 't1', annotation: { label: 'x' } }));
    const traceViewerApi = {
      listTraces: vi.fn(),
      getTraceTree: vi.fn(),
      getPayload: vi.fn(),
      patchTraceAnnotation,
      patchRunAnnotation: vi.fn(),
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });
    await expect(
      caller.traces.patchAnnotation({ traceId: 't1', annotation: { label: 'x' } }),
    ).resolves.toEqual({ traceId: 't1', annotation: { label: 'x' } });
    expect(patchTraceAnnotation).toHaveBeenCalledWith({
      traceId: 't1',
      annotation: { label: 'x' },
    });
  });

  it('delegates traces.patchRunAnnotation', async () => {
    const patchRunAnnotation = vi.fn(async () => ({ runId: 'r1', annotation: { note: 'y' } }));
    const traceViewerApi = {
      listTraces: vi.fn(),
      getTraceTree: vi.fn(),
      getPayload: vi.fn(),
      patchTraceAnnotation: vi.fn(),
      patchRunAnnotation,
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });
    await expect(
      caller.traces.patchRunAnnotation({
        traceId: 't1',
        runId: 'r1',
        annotation: { note: 'y' },
      }),
    ).resolves.toEqual({ runId: 'r1', annotation: { note: 'y' } });
    expect(patchRunAnnotation).toHaveBeenCalledWith({
      traceId: 't1',
      runId: 'r1',
      annotation: { note: 'y' },
    });
  });

  it('delegates projects.getTagGroups and projects.putTagGroups', async () => {
    const config: ProjectTagGroupsConfig = {
      schemaVersion: 1,
      projectId: 'proj-1',
      version: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedBy: 'alice',
      groups: [BUILTIN_PII_TAG_GROUP, { name: 'quality', values: ['good', 'bad'] }],
    };
    const getProjectTagGroups = vi.fn(async () => config);
    const putProjectTagGroups = vi.fn(async () => config);
    const traceViewerApi = {
      getProjectTagGroups,
      putProjectTagGroups,
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });

    await expect(caller.projects.getTagGroups()).resolves.toEqual(config);
    expect(getProjectTagGroups).toHaveBeenCalledWith(undefined);

    await expect(caller.projects.getTagGroups({ projectId: 'proj-1' })).resolves.toEqual(config);
    expect(getProjectTagGroups).toHaveBeenLastCalledWith('proj-1');

    const putInput = {
      projectId: 'proj-1',
      groups: [{ name: 'quality', values: ['good', 'bad'] }],
      updatedBy: 'alice',
    };
    await expect(caller.projects.putTagGroups(putInput)).resolves.toEqual(config);
    expect(putProjectTagGroups).toHaveBeenCalledWith(putInput);
  });

  it('forwards labels, hasTruncatedPayloads, and keep filters on traces.list', async () => {
    const listTraces = vi.fn(async () => ({ traces: [] }));
    const traceViewerApi = { listTraces } as unknown as TraceViewerApi;
    const caller = createCaller({ traceViewerApi });

    const query = {
      labels: { pii: 'freeOfPII', issue: ['tone', 'format'], split: null },
      hasTruncatedPayloads: false,
      keep: true,
    };
    await expect(caller.traces.list(query)).resolves.toEqual({ traces: [] });
    expect(listTraces).toHaveBeenCalledWith(query);
  });

  it('delegates traces.label, traces.bulkLabel, traces.setKeep, and traces.addCorrection', async () => {
    const label = vi.fn(async () => ({ pii: 'freeOfPII', quality: 'good' }));
    const bulkLabel = vi.fn(async () => [
      { traceId: 't1', labels: { pii: 'freeOfPII' } },
      { traceId: 't2', labels: { pii: 'freeOfPII' } },
    ]);
    const setTraceKeep = vi.fn(async () => ({ traceId: 't1', keep: true }));
    const addCorrection = vi.fn(async () => ({
      outputRef: 'traces/t1/payloads/r1/correction-1.json',
      author: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      note: 'fixed tone',
    }));
    const traceViewerApi = {
      label,
      bulkLabel,
      setTraceKeep,
      addCorrection,
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });

    const labelInput = {
      traceId: 't1',
      runId: 'r1',
      group: 'quality',
      value: 'good',
      author: 'alice',
      note: 'clean answer',
    };
    await expect(caller.traces.label(labelInput)).resolves.toEqual({
      pii: 'freeOfPII',
      quality: 'good',
    });
    expect(label).toHaveBeenCalledWith(labelInput);

    const clearInput = { traceId: 't1', group: 'quality', value: null };
    await caller.traces.label(clearInput);
    expect(label).toHaveBeenLastCalledWith(clearInput);

    const bulkInput = {
      traceIds: ['t1', 't2'],
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    };
    await expect(caller.traces.bulkLabel(bulkInput)).resolves.toEqual([
      { traceId: 't1', labels: { pii: 'freeOfPII' } },
      { traceId: 't2', labels: { pii: 'freeOfPII' } },
    ]);
    expect(bulkLabel).toHaveBeenCalledWith(bulkInput);

    const keepInput = { traceId: 't1', keep: true, author: 'alice', note: 'golden example' };
    await expect(caller.traces.setKeep(keepInput)).resolves.toEqual({ traceId: 't1', keep: true });
    expect(setTraceKeep).toHaveBeenCalledWith(keepInput);

    const correctionInput = {
      traceId: 't1',
      runId: 'r1',
      output: {
        text: 'Corrected reply',
        toolCalls: [{ id: 'c1', name: 'lookup', args: { id: 1 } }],
        stopReason: 'end_turn',
      },
      author: 'alice',
      note: 'fixed tone',
    };
    await expect(caller.traces.addCorrection(correctionInput)).resolves.toEqual({
      outputRef: 'traces/t1/payloads/r1/correction-1.json',
      author: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      note: 'fixed tone',
    });
    expect(addCorrection).toHaveBeenCalledWith(correctionInput);
  });

  it('delegates traces.getModelCall and traces.getModelCallsForTrace', async () => {
    const call = makeModelCall();
    const getModelCall = vi.fn(async () => call);
    const getModelCallsForTrace = vi.fn(async () => [call]);
    const traceViewerApi = {
      getModelCall,
      getModelCallsForTrace,
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });

    await expect(
      caller.traces.getModelCall({
        traceId: 't1',
        runId: 'r1',
        includeToolOutputs: false,
        inlineMedia: true,
      }),
    ).resolves.toEqual(call);
    expect(getModelCall).toHaveBeenCalledWith('t1', 'r1', {
      includeToolOutputs: false,
      inlineMedia: true,
    });

    await expect(
      caller.traces.getModelCallsForTrace({
        traceId: 't1',
        includeToolOutputs: true,
        inlineMedia: false,
      }),
    ).resolves.toEqual([call]);
    expect(getModelCallsForTrace).toHaveBeenCalledWith('t1', {
      includeToolOutputs: true,
      inlineMedia: false,
    });
  });

  it('computes traces.datasetOverview from traceIds or filtered listTraces', async () => {
    const callA = makeModelCall({
      sourceTraceId: 't1',
      sourceRunId: 'r1',
      inputHash: 'dup-hash',
      usage: { input: 100, output: 20 },
      labels: { pii: 'freeOfPII', quality: 'good' },
    });
    const callB = makeModelCall({
      sourceTraceId: 't2',
      sourceRunId: 'r2',
      inputHash: 'dup-hash',
      truncated: true,
      usage: { input: 50, output: 10 },
      labels: {},
    });
    const listTraces = vi.fn(async () => ({
      traces: [{ traceId: 't1' }, { traceId: 't2' }],
    }));
    const getModelCallsForTrace = vi.fn(async (traceId: string) =>
      traceId === 't1' ? [callA] : [callB],
    );
    const traceViewerApi = {
      listTraces,
      getModelCallsForTrace,
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });

    const overview = await caller.traces.datasetOverview({
      projectId: 'proj-1',
      labels: { quality: 'good' },
      limit: 50,
    });
    expect(listTraces).toHaveBeenCalledWith({
      projectId: 'proj-1',
      labels: { quality: 'good' },
      limit: 50,
    });
    expect(getModelCallsForTrace).toHaveBeenCalledWith('t1', {
      includeToolOutputs: false,
      inlineMedia: undefined,
    });
    expect(overview.totalCalls).toBe(2);
    expect(overview.exportEligibleCalls).toBe(1);
    expect(overview.truncatedCalls).toBe(1);
    expect(overview.duplicateInputCount).toBe(1);
    expect(overview.tokens.total).toBe(180);

    // Explicit traceIds bypass listTraces
    listTraces.mockClear();
    const byIds = await caller.traces.datasetOverview({ traceIds: ['t1'] });
    expect(listTraces).not.toHaveBeenCalled();
    expect(byIds.totalCalls).toBe(1);
    expect(byIds.exportEligibleCalls).toBe(1);
  });

  it('exports datasets via traces.exportDataset and enforces export guards', async () => {
    const eligible = makeModelCall({
      sourceTraceId: 't1',
      sourceRunId: 'r1',
      labels: { pii: 'freeOfPII', quality: 'good' },
    });
    const unreviewed = makeModelCall({
      sourceTraceId: 't2',
      sourceRunId: 'r2',
      labels: {},
    });
    const listTraces = vi.fn(async () => ({
      traces: [{ traceId: 't1' }, { traceId: 't2' }],
    }));
    const getModelCallsForTrace = vi.fn(async (traceId: string) =>
      traceId === 't1' ? [eligible] : [unreviewed],
    );
    const traceViewerApi = {
      listTraces,
      getModelCallsForTrace,
    } as unknown as TraceViewerApi;

    const caller = createCaller({ traceViewerApi });

    const exported = await caller.traces.exportDataset({
      traceIds: ['t1'],
      format: 'openai-sft-jsonl',
    });
    expect(exported.manifest.recordCount).toBe(1);
    expect(exported.manifest.skippedCount).toBe(0);
    expect(exported.manifest.format).toBe('openai-sft-jsonl');
    expect(exported.manifest.filter).toEqual({ traceIds: ['t1'] });
    expect(exported.lines).toHaveLength(1);
    expect(JSON.parse(exported.lines[0]).messages).toHaveLength(3);

    await expect(
      caller.traces.exportDataset({
        projectId: 'proj-1',
        format: 'openai-sft-jsonl',
      }),
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      cause: expect.any(DatasetExportGuardError),
    });

    const skipped = await caller.traces.exportDataset({
      projectId: 'proj-1',
      format: 'openai-sft-jsonl',
      skipIneligible: true,
    });
    expect(skipped.manifest.recordCount).toBe(1);
    expect(skipped.manifest.skippedCount).toBe(1);
    expect(skipped.manifest.skipped[0]).toEqual({
      sourceTraceId: 't2',
      sourceRunId: 'r2',
      reasons: ['pii_not_approved'],
    });
  });

  it('preserves structured DatasetExportGuardError.rejections in tRPC HTTP error data', async () => {
    const unreviewed = makeModelCall({
      sourceTraceId: 't2',
      sourceRunId: 'r2',
      labels: {},
    });
    const traceViewerApi = {
      listTraces: vi.fn(async () => ({ traces: [{ traceId: 't2' }] })),
      getModelCallsForTrace: vi.fn(async () => [unreviewed]),
    } as unknown as TraceViewerApi;

    const handler = createHTTPHandler({
      router: appRouter,
      createContext: () => ({ traceViewerApi }),
      basePath: '/trpc/',
    });
    const server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/trpc/traces.exportDataset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'proj-1', format: 'openai-sft-jsonl' }),
      });
      expect(response.status).toBe(412);
      const payload = (await response.json()) as {
        error?: { data?: { code?: string; exportRejections?: unknown[] } };
      };
      expect(payload.error?.data?.code).toBe('PRECONDITION_FAILED');
      expect(payload.error?.data?.exportRejections).toEqual([
        {
          sourceTraceId: 't2',
          sourceRunId: 'r2',
          reasons: ['pii_not_approved'],
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('paginates collectModelCalls across cursors, tracks capped, and keeps traceIds filter clean', async () => {
    const callsByTrace: Record<string, ModelCall[]> = {
      t1: [makeModelCall({ sourceTraceId: 't1', sourceRunId: 'r1' })],
      t2: [makeModelCall({ sourceTraceId: 't2', sourceRunId: 'r2' })],
      t3: [makeModelCall({ sourceTraceId: 't3', sourceRunId: 'r3' })],
      t4: [makeModelCall({ sourceTraceId: 't4', sourceRunId: 'r4' })],
    };
    const listTraces = vi.fn(async (query?: { cursor?: string }) => {
      if (!query?.cursor) {
        return { traces: [{ traceId: 't1' }, { traceId: 't2' }], nextCursor: 'page-2' };
      }
      if (query.cursor === 'page-2') {
        return { traces: [{ traceId: 't3' }, { traceId: 't4' }], nextCursor: 'page-3' };
      }
      return { traces: [], nextCursor: undefined };
    });
    const getModelCallsForTrace = vi.fn(async (traceId: string) => callsByTrace[traceId] ?? []);
    const traceViewerApi = { listTraces, getModelCallsForTrace } as unknown as TraceViewerApi;
    const caller = createCaller({ traceViewerApi });

    // Multi-page pagination stops at limit=3 and marks manifest.filter.capped=true
    const cappedExport = await caller.traces.exportDataset({
      projectId: 'proj-1',
      hasTruncatedPayloads: false,
      keep: true,
      limit: 3,
      format: 'openai-sft-jsonl',
    });
    expect(listTraces).toHaveBeenCalledTimes(2);
    expect(cappedExport.manifest.recordCount).toBe(3);
    expect(cappedExport.manifest.traceIds).toEqual(['t1', 't2', 't3']);
    expect(cappedExport.manifest.filter).toEqual({
      projectId: 'proj-1',
      hasTruncatedPayloads: false,
      keep: true,
      capped: true,
    });

    // Exhausting all pages omits capped from manifest.filter
    listTraces.mockClear();
    const fullExport = await caller.traces.exportDataset({
      projectId: 'proj-1',
      limit: 10,
      format: 'openai-sft-jsonl',
    });
    expect(listTraces).toHaveBeenCalledTimes(3);
    expect(fullExport.manifest.recordCount).toBe(4);
    expect(fullExport.manifest.filter).toEqual({ projectId: 'proj-1' });

    // Explicit traceIds records ONLY { traceIds } in manifest.filter (omitting ignored filter fields)
    listTraces.mockClear();
    const explicitExport = await caller.traces.exportDataset({
      traceIds: ['t1', 't2'],
      projectId: 'ignored-proj',
      labels: { quality: 'ignored' },
      format: 'openai-sft-jsonl',
    });
    expect(listTraces).not.toHaveBeenCalled();
    expect(explicitExport.manifest.filter).toEqual({ traceIds: ['t1', 't2'] });
  });

  it('rejects reserved curation annotation keys in patchAnnotation and patchRunAnnotation', async () => {
    const { api } = await createFixtureTraceApi();
    const caller = createCaller({ traceViewerApi: api });

    for (const key of RESERVED_CURATION_ANNOTATION_KEYS) {
      await expect(
        caller.traces.patchAnnotation({
          traceId: PASSING_TRACE_ID,
          annotation: { [key]: { injected: true } },
        }),
      ).rejects.toThrow(/reserved/i);

      await expect(
        caller.traces.patchRunAnnotation({
          traceId: PASSING_TRACE_ID,
          runId: 'b-llm',
          annotation: { [key]: { injected: true } },
        }),
      ).rejects.toThrow(/reserved/i);
    }
  });

  it('delegates traces.bulkSetKeep and validates input constraints', async () => {
    const bulkSetTraceKeep = vi.fn(async () => [
      { traceId: 't1', keep: true },
      { traceId: 't2', keep: true },
    ]);
    const traceViewerApi = { bulkSetTraceKeep } as unknown as TraceViewerApi;
    const caller = createCaller({ traceViewerApi });

    const input = {
      traceIds: ['t1', 't2'],
      keep: true,
      author: 'alice',
      note: 'pin golden set',
    };
    await expect(caller.traces.bulkSetKeep(input)).resolves.toEqual([
      { traceId: 't1', keep: true },
      { traceId: 't2', keep: true },
    ]);
    expect(bulkSetTraceKeep).toHaveBeenCalledWith(input);

    // Rejects empty traceIds array
    await expect(caller.traces.bulkSetKeep({ traceIds: [], keep: true })).rejects.toThrow();
  });

  it('filters datasetOverview and exportDataset by agent (single or array) and reports byAgent counts', async () => {
    const researcherCall = makeModelCall({
      sourceTraceId: 't1',
      sourceRunId: 'r1',
      agent: { name: 'researcher', runId: 'ag-1' },
      usage: { input: 100, output: 20 },
      labels: { pii: 'freeOfPII' },
    });
    const writerCall = makeModelCall({
      sourceTraceId: 't1',
      sourceRunId: 'r2',
      agent: { name: 'writer', runId: 'ag-2' },
      usage: { input: 60, output: 40 },
      labels: { pii: 'freeOfPII' },
    });
    const unassignedCall = makeModelCall({
      sourceTraceId: 't2',
      sourceRunId: 'r3',
      usage: { input: 30, output: 10 },
      labels: { pii: 'freeOfPII' },
    });

    const listTraces = vi.fn(async () => ({
      traces: [{ traceId: 't1' }, { traceId: 't2' }],
    }));
    const getModelCallsForTrace = vi.fn(async (traceId: string) =>
      traceId === 't1' ? [researcherCall, writerCall] : [unassignedCall],
    );
    const traceViewerApi = { listTraces, getModelCallsForTrace } as unknown as TraceViewerApi;
    const caller = createCaller({ traceViewerApi });

    // Unfiltered overview reports byAgent counts across all agent-attributed calls
    const allOverview = await caller.traces.datasetOverview({ projectId: 'proj-1' });
    expect(allOverview.totalCalls).toBe(3);
    expect(allOverview.byAgent).toEqual({ researcher: 1, writer: 1 });

    // Single-agent filter on datasetOverview
    const researcherOverview = await caller.traces.datasetOverview({
      projectId: 'proj-1',
      agent: 'researcher',
    });
    expect(researcherOverview.totalCalls).toBe(1);
    expect(researcherOverview.tokens.total).toBe(120);
    expect(researcherOverview.byAgent).toEqual({ researcher: 1 });

    // Multi-agent filter on datasetOverview
    const multiOverview = await caller.traces.datasetOverview({
      projectId: 'proj-1',
      agent: ['researcher', 'writer'],
    });
    expect(multiOverview.totalCalls).toBe(2);
    expect(multiOverview.byAgent).toEqual({ researcher: 1, writer: 1 });

    // Agent filter on exportDataset (query-based) records agent in manifest.filter and byAgent
    const exportedByQuery = await caller.traces.exportDataset({
      projectId: 'proj-1',
      agent: 'writer',
      format: 'openai-sft-jsonl',
    });
    expect(exportedByQuery.manifest.recordCount).toBe(1);
    expect(exportedByQuery.manifest.runIds).toEqual(['r2']);
    expect(exportedByQuery.manifest.byAgent).toEqual({ writer: 1 });
    expect(exportedByQuery.manifest.filter).toEqual({
      projectId: 'proj-1',
      agent: 'writer',
    });

    // Agent filter on exportDataset (explicit traceIds) also filters calls and records agent
    const exportedByIds = await caller.traces.exportDataset({
      traceIds: ['t1', 't2'],
      agent: ['researcher', 'writer'],
      format: 'openai-sft-jsonl',
    });
    expect(exportedByIds.manifest.recordCount).toBe(2);
    expect(exportedByIds.manifest.runIds).toEqual(['r1', 'r2']);
    expect(exportedByIds.manifest.byAgent).toEqual({ researcher: 1, writer: 1 });
    expect(exportedByIds.manifest.filter).toEqual({
      traceIds: ['t1', 't2'],
      agent: ['researcher', 'writer'],
    });
  });
});
