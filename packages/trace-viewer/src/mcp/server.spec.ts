import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TraceViewerApi } from '@m4trix/tracing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { createTraceMcpServer } from './server';
import { createFixtureTraceApi, FAILING_TRACE_ID, PASSING_TRACE_ID } from './test-fixtures';

let api: TraceViewerApi;
let dir: string;
let client: Client;

beforeEach(async () => {
  ({ api, dir } = await createFixtureTraceApi());
  const server = createTraceMcpServer({ traceViewerApi: api, version: '1.2.3' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

async function call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function textOf(result: CallToolResult): string {
  return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

describe('createTraceMcpServer', () => {
  it('advertises the trace tools with instructions and annotations', async () => {
    expect(client.getServerVersion()).toMatchObject({ name: 'm4trix-traces', version: '1.2.3' });
    expect(client.getInstructions()).toContain('load_trace_payloads');

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'add_correction',
      'analyze_trace',
      'annotate',
      'compare',
      'export_dataset',
      'find_runs',
      'get_conversation',
      'get_model_call',
      'get_payload',
      'get_run',
      'get_tag_groups',
      'get_trace',
      'label_record',
      'list_traces',
      'load_trace_payloads',
      'put_tag_groups',
      'search_payloads',
      'set_trace_keep',
    ]);

    const annotate = tools.find((tool) => tool.name === 'annotate');
    expect(annotate?.description).toContain('ask the user for permission');
    expect(annotate?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((tool) => tool.name === 'get_trace')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((tool) => tool.name === 'get_model_call')?.annotations?.readOnlyHint).toBe(
      true,
    );
    expect(tools.find((tool) => tool.name === 'export_dataset')?.annotations?.readOnlyHint).toBe(
      true,
    );
    expect(tools.find((tool) => tool.name === 'get_tag_groups')?.annotations?.readOnlyHint).toBe(
      true,
    );
    expect(tools.find((tool) => tool.name === 'label_record')?.annotations?.readOnlyHint).toBe(
      false,
    );
    expect(tools.find((tool) => tool.name === 'add_correction')?.annotations?.readOnlyHint).toBe(
      false,
    );
    expect(tools.find((tool) => tool.name === 'put_tag_groups')?.annotations?.readOnlyHint).toBe(
      false,
    );
    expect(tools.find((tool) => tool.name === 'set_trace_keep')?.annotations?.readOnlyHint).toBe(
      false,
    );
  });

  it('accepts cancelled as a status filter', async () => {
    const { tools } = await client.listTools();
    const listTraces = tools.find((tool) => tool.name === 'list_traces');
    const status = (listTraces?.inputSchema.properties as Record<string, { enum?: string[] }>)
      .status;
    expect(status?.enum).toEqual(['running', 'success', 'error', 'cancelled']);

    const result = await call('list_traces', { status: 'cancelled' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe('No traces match.');
  });

  it('runs a load → search flow end to end', async () => {
    const loaded = await call('load_trace_payloads', { traceIds: ['latest', FAILING_TRACE_ID] });
    expect(loaded.isError).toBeFalsy();
    expect(textOf(loaded)).toContain('index: 2 traces');

    const search = await call('search_payloads', { query: 'shipped' });
    expect(textOf(search)).toContain('tool lookup_order [b-tool] · output $.status');
  });

  it('returns tool errors as isError results', async () => {
    const missing = await call('get_trace', { traceId: 'does-not-exist' });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe('Trace "does-not-exist" not found.');

    const invalid = await call('get_payload', {
      traceId: FAILING_TRACE_ID,
      runId: 'a-llm',
      path: 'messages',
    });
    expect(invalid.isError).toBe(true);
    expect(textOf(invalid)).toContain('Path must start with "$"');
  });

  it('rejects arguments that fail schema validation', async () => {
    const result = await call('list_traces', { limit: 0 });
    expect(result.isError).toBe(true);
  });

  it('bounds array arguments and rejects oversized ones on their length alone', async () => {
    const { tools } = await client.listTools();
    const maxItems = (tool: string, field: string): number | undefined =>
      (
        tools.find((entry) => entry.name === tool)?.inputSchema.properties as Record<
          string,
          { maxItems?: number }
        >
      )[field]?.maxItems;
    expect(maxItems('find_runs', 'traceIds')).toBe(500);
    expect(maxItems('find_runs', 'type')).toBe(50);
    expect(maxItems('load_trace_payloads', 'traceIds')).toBe(100);
    expect(maxItems('search_payloads', 'traceIds')).toBe(20);
    expect(maxItems('search_payloads', 'runType')).toBe(50);
    expect(maxItems('export_dataset', 'traceIds')).toBe(500);
    expect(maxItems('put_tag_groups', 'groups')).toBe(100);

    // Each element would fail `min(1)`; an unbounded array would report 10k issues.
    const result = await call('find_runs', { traceIds: Array(10_000).fill('') });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('traceIds');
    expect(textOf(result).length).toBeLessThan(1_000);
  });

  it('blocks PII self-approval via label_record by default while allowing containsPII and unreviewed', async () => {
    const blockedFree = await call('label_record', {
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'agent',
    });
    expect(blockedFree.isError).toBe(true);
    expect(textOf(blockedFree)).toContain('allowPiiApproval');

    const blockedRedacted = await call('label_record', {
      traceId: PASSING_TRACE_ID,
      group: 'pii',
      value: 'redacted',
      author: 'agent',
    });
    expect(blockedRedacted.isError).toBe(true);

    const allowedContains = await call('label_record', {
      traceId: PASSING_TRACE_ID,
      group: 'pii',
      value: 'containsPII',
      author: 'agent',
    });
    expect(allowedContains.isError).toBeFalsy();
    expect(textOf(allowedContains)).toContain('pii=containsPII');

    const allowedUnreviewed = await call('label_record', {
      traceId: PASSING_TRACE_ID,
      group: 'pii',
      value: 'unreviewed',
      author: 'agent',
    });
    expect(allowedUnreviewed.isError).toBeFalsy();
    expect(textOf(allowedUnreviewed)).toContain('pii=unreviewed');
  });

  it('runs a full curation flow (tag groups, labels, keep, correction, model call, export)', async () => {
    // Opt-in server with allowPiiApproval: true for end-to-end curation flow
    const adminServer = createTraceMcpServer({
      traceViewerApi: api,
      version: '1.2.3',
      allowPiiApproval: true,
    });
    const [adminClientTransport, adminServerTransport] = InMemoryTransport.createLinkedPair();
    const adminClient = new Client({ name: 'admin-client', version: '0.0.0' });
    await Promise.all([
      adminServer.connect(adminServerTransport),
      adminClient.connect(adminClientTransport),
    ]);
    const callAdmin = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<CallToolResult> =>
      (await adminClient.callTool({ name, arguments: args })) as CallToolResult;

    const initialGroups = await callAdmin('get_tag_groups', {});
    expect(initialGroups.isError).toBeFalsy();
    expect(textOf(initialGroups)).toContain('- pii:');

    const updatedGroups = await callAdmin('put_tag_groups', {
      groups: [{ name: 'quality', values: ['good', 'bad'] }],
      updatedBy: 'alice',
    });
    expect(updatedGroups.isError).toBeFalsy();
    expect(textOf(updatedGroups)).toContain('- quality: [good, bad]');

    // Export before PII approval is refused with isError: true
    const refused = await callAdmin('export_dataset', {
      traceIds: [PASSING_TRACE_ID],
      format: 'openai-sft-jsonl',
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('pii_not_approved');

    // Add correction (resets pii to unreviewed), then label pii=freeOfPII & quality=good
    const corrected = await callAdmin('add_correction', {
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      text: 'Order 42 has shipped.',
      author: 'alice',
      note: 'concise reply',
    });
    expect(corrected.isError).toBeFalsy();
    expect(textOf(corrected)).toContain('pii label reset to unreviewed');

    const labeledRun = await callAdmin('label_record', {
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });
    expect(labeledRun.isError).toBeFalsy();
    expect(textOf(labeledRun)).toContain('pii=freeOfPII');

    const labeledTrace = await callAdmin('label_record', {
      traceId: PASSING_TRACE_ID,
      group: 'quality',
      value: 'good',
      author: 'alice',
    });
    expect(labeledTrace.isError).toBeFalsy();

    const filteredTraces = await callAdmin('list_traces', {
      labels: { quality: 'good' },
      truncated: false,
    });
    expect(filteredTraces.isError).toBeFalsy();
    expect(textOf(filteredTraces)).toContain(PASSING_TRACE_ID);
    expect(textOf(filteredTraces)).not.toContain(FAILING_TRACE_ID);

    const filteredRuns = await callAdmin('find_runs', {
      traceIds: [PASSING_TRACE_ID],
      labels: { pii: 'freeOfPII' },
      truncated: false,
    });
    expect(filteredRuns.isError).toBeFalsy();
    expect(textOf(filteredRuns)).toContain('[b-llm]');

    const pinned = await callAdmin('set_trace_keep', {
      traceId: PASSING_TRACE_ID,
      keep: true,
      author: 'alice',
    });
    expect(pinned.isError).toBeFalsy();
    expect(textOf(pinned)).toContain('keep=true');

    const modelCall = await callAdmin('get_model_call', {
      traceId: PASSING_TRACE_ID,
      runId: 'b-llm',
    });
    expect(modelCall.isError).toBeFalsy();
    expect(textOf(modelCall)).toContain('systemPromptHash:');
    expect(textOf(modelCall)).toContain('Order 42 has shipped.');
    expect(textOf(modelCall)).toContain('"toolResults"');

    const exported = await callAdmin('export_dataset', {
      traceIds: [PASSING_TRACE_ID],
      format: 'openai-sft-jsonl',
    });
    expect(exported.isError).toBeFalsy();
    expect(textOf(exported)).toContain('Exported 1 record (openai-sft-jsonl)');
    expect(textOf(exported)).toContain('Order 42 has shipped.');

    const outputPath = join(dir, 'mcp-export', 'train.jsonl');
    const exportedToFile = await callAdmin('export_dataset', {
      traceIds: [PASSING_TRACE_ID],
      format: 'openai-sft-jsonl',
      outputPath,
    });
    expect(exportedToFile.isError).toBeFalsy();
    expect(textOf(exportedToFile)).toContain(`outputPath: ${outputPath}`);
    expect(textOf(exportedToFile)).toContain(`manifestPath: ${outputPath}.manifest.json`);
    expect(await readFile(outputPath, 'utf-8')).toContain('Order 42 has shipped.');
  });

  it('supports agent filtering and agent/runName/path/byAgent context across MCP tools', async () => {
    const traceId = 'mcp-agent-trace';
    const traceDir = join(dir, 'traces', traceId);
    const payloadDir = join(traceDir, 'payloads');
    await mkdir(join(payloadDir, 'p-llm'), { recursive: true });
    await mkdir(join(payloadDir, 'r-llm'), { recursive: true });

    await writeFile(
      join(payloadDir, 'p-llm', 'input.json'),
      JSON.stringify({
        messages: [
          { role: 'system', content: 'Planner prompt' },
          { role: 'user', content: 'Draft plan' },
        ],
      }),
    );
    await writeFile(
      join(payloadDir, 'p-llm', 'output.json'),
      JSON.stringify({ generations: [[{ text: 'Plan ready.' }]] }),
    );
    await writeFile(
      join(payloadDir, 'r-llm', 'input.json'),
      JSON.stringify({
        messages: [
          { role: 'system', content: 'Researcher prompt' },
          { role: 'user', content: 'Find facts' },
        ],
      }),
    );
    await writeFile(
      join(payloadDir, 'r-llm', 'output.json'),
      JSON.stringify({ generations: [[{ text: 'Facts found.' }]] }),
    );
    await writeFile(
      join(traceDir, 'trace.json'),
      JSON.stringify({
        schemaVersion: 1,
        traceId,
        rootRunId: 'root-agent',
        name: 'supervisor',
        status: 'success',
        startTime: '2026-08-07T00:00:00.000Z',
        runCount: 5,
      }),
    );
    await writeFile(
      join(traceDir, 'runs.ndjson'),
      `${[
        {
          schemaVersion: 1,
          traceId,
          runId: 'root-agent',
          type: 'agent',
          name: 'supervisor',
          status: 'success',
          startTime: '2026-08-07T00:00:00.000Z',
        },
        {
          schemaVersion: 1,
          traceId,
          runId: 'planner-agent',
          parentRunId: 'root-agent',
          type: 'agent',
          name: 'planner',
          status: 'success',
          startTime: '2026-08-07T00:00:00.100Z',
          agent: { name: 'supervisor', runId: 'root-agent' },
        },
        {
          schemaVersion: 1,
          traceId,
          runId: 'p-llm',
          parentRunId: 'planner-agent',
          type: 'chat_model',
          name: 'planner · ChatOpenAI',
          model: 'gpt-4o-mini',
          provider: 'openai',
          status: 'success',
          startTime: '2026-08-07T00:00:00.200Z',
          tokens: { input: 40, output: 10 },
          agent: { name: 'planner', runId: 'planner-agent' },
          inputRef: `traces/${traceId}/payloads/p-llm/input.json`,
          outputRef: `traces/${traceId}/payloads/p-llm/output.json`,
        },
        {
          schemaVersion: 1,
          traceId,
          runId: 'researcher-agent',
          parentRunId: 'root-agent',
          type: 'agent',
          name: 'researcher',
          status: 'success',
          startTime: '2026-08-07T00:00:00.300Z',
          agent: { name: 'supervisor', runId: 'root-agent' },
        },
        {
          schemaVersion: 1,
          traceId,
          runId: 'r-llm',
          parentRunId: 'researcher-agent',
          type: 'chat_model',
          name: 'researcher · ChatOpenAI',
          model: 'gpt-4o-mini',
          provider: 'openai',
          status: 'success',
          startTime: '2026-08-07T00:00:00.400Z',
          tokens: { input: 50, output: 12 },
          agent: { name: 'researcher', runId: 'researcher-agent' },
          inputRef: `traces/${traceId}/payloads/r-llm/input.json`,
          outputRef: `traces/${traceId}/payloads/r-llm/output.json`,
        },
      ]
        .map((run) => JSON.stringify(run))
        .join('\n')}\n`,
    );

    await api.label({
      traceId,
      runId: 'p-llm',
      group: 'pii',
      value: 'freeOfPII',
      author: 'alice',
    });

    const found = await call('find_runs', { traceIds: [traceId], agent: 'planner' });
    expect(found.isError).toBeFalsy();
    expect(textOf(found)).toContain('[p-llm]');
    expect(textOf(found)).toContain('[agent: planner]');
    expect(textOf(found)).not.toContain('[r-llm]');

    const runDetails = await call('get_run', { traceId, runId: 'p-llm' });
    expect(runDetails.isError).toBeFalsy();
    expect(textOf(runDetails)).toContain('Agent: planner (planner-agent)');

    const modelCall = await call('get_model_call', { traceId, runId: 'p-llm' });
    expect(modelCall.isError).toBeFalsy();
    expect(textOf(modelCall)).toContain('runName: planner · ChatOpenAI');
    expect(textOf(modelCall)).toContain('agent: planner (planner-agent)');
    expect(textOf(modelCall)).toContain('path: supervisor › planner');

    const exported = await call('export_dataset', {
      traceIds: [traceId],
      agent: 'planner',
      runName: 'planner · ChatOpenAI',
      format: 'openai-sft-jsonl',
    });
    expect(exported.isError).toBeFalsy();
    expect(textOf(exported)).toContain('Exported 1 record (openai-sft-jsonl) from 1 trace');
    expect(textOf(exported)).toContain('byAgent: planner=1');
    expect(textOf(exported)).toContain('Plan ready.');
    expect(textOf(exported)).not.toContain('Facts found.');
  });
});
