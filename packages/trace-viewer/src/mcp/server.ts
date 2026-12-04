import type { TraceViewerApi } from '@m4trix/tracing';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { truncate } from './json-utils';
import type { PayloadIndexOptions } from './payload-index';
import { TraceToolError } from './trace-access';
import { TraceTools } from './trace-tools';
import { DEFAULT_HIDE_PATTERN } from './tree-outline';

/** Hard cap per tool response, independent of per-tool limits. */
const MAX_RESPONSE_CHARS = 60_000;

const SERVER_INSTRUCTIONS = `
Debug and curate LLM / LangGraph traces recorded by @m4trix/tracing.

Workflow:
1. list_traces (or pass traceId "latest" anywhere) to pick a trace.
2. get_trace for the run tree, analyze_trace for errors, slow spans, token hotspots, loops and swallowed errors.
3. get_run / get_conversation / get_model_call / get_payload to drill into one run. Use get_payload mode "outline" first for big payloads, then fetch a precise JSONPath.
4. To search payload contents, call load_trace_payloads (or pass traceIds to search_payloads), then search_payloads.
   Identical values are grouped and attributed to the run where they first appeared — use this to find where a bad value originated.
5. compare two runs (payload diff) or two traces (structure diff) to find regressions.
6. Curate for fine-tuning / evals with label_record, add_correction, set_trace_keep, get_tag_groups / put_tag_groups, and export_dataset.

Trace and run ids may be given as unique prefixes (the 8-char ids shown in outputs work).
Payload strings that contain JSON are decoded, so JSONPaths can reach into them.
`.trim();

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const traceIdField = z.string().min(1).describe('Trace id, unique prefix, or "latest".');
const runIdField = z.string().min(1).describe('Run id or unique prefix within the trace.');
const sideField = z.enum(['input', 'output']);
const statusField = z.enum(['running', 'success', 'error', 'cancelled']);
/**
 * Every array argument is length-bounded: zod (>= 4.6.6) then rejects an oversized array before
 * validating its elements, instead of collecting one issue per element (GHSA-mrhx-c7xc-m3w5).
 */
const runTypesField = z.array(z.string()).max(50);
const labelValueField = z.union([z.string(), z.array(z.string()).max(100)]);
const labelFilterField = z.record(z.string(), z.union([labelValueField, z.null()]));
const exportFormatField = z.enum([
  'neutral-jsonl',
  'openai-sft-jsonl',
  'anthropic-sft-jsonl',
  'bedrock-sft-jsonl',
  'preference-jsonl',
]);
const tagGroupDefinitionField = z.object({
  name: z.string().min(1),
  values: z.array(z.string()).max(200),
  multiple: z.boolean().optional(),
  defaultValue: z.string().optional(),
  description: z.string().optional(),
  builtIn: z.boolean().optional(),
});
const correctedToolCallField = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  args: z.unknown(),
});

const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

async function respond(task: () => Promise<string>): Promise<CallToolResult> {
  try {
    const text = await task();
    return { content: [{ type: 'text', text: truncate(text, MAX_RESPONSE_CHARS) }] };
  } catch (error) {
    const message =
      error instanceof TraceToolError
        ? error.message
        : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

export type TraceMcpServerOptions = {
  traceViewerApi: TraceViewerApi;
  index?: PayloadIndexOptions;
  version?: string;
  /** Shared tool state (payload index). Pass one instance to keep loaded payloads across servers. */
  tools?: TraceTools;
  /**
   * Allow MCP `label_record` calls to set `pii` to export-approved values (`freeOfPII` / `redacted`).
   * Defaults to `false` so agents cannot self-approve PII without human review.
   */
  allowPiiApproval?: boolean;
};

export function createTraceMcpServer(options: TraceMcpServerOptions): McpServer {
  const tools =
    options.tools ??
    new TraceTools(options.traceViewerApi, {
      index: options.index,
      allowPiiApproval: options.allowPiiApproval,
    });
  const server = new McpServer(
    { name: 'm4trix-traces', version: options.version ?? '0.0.0' },
    { instructions: SERVER_INSTRUCTIONS },
  );

  server.registerTool(
    'list_traces',
    {
      title: 'List traces',
      description:
        'List recorded traces, newest first, with status, latency, run count, tokens and metadata. Filters combine with AND.',
      inputSchema: {
        status: statusField.optional(),
        projectId: z.string().optional(),
        sessionId: z
          .string()
          .optional()
          .describe('Conversation / thread id; lists every turn of one conversation.'),
        userId: z.string().optional(),
        name: z.string().optional().describe('Case-insensitive regex against the trace name.'),
        tags: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe('Only traces carrying every one of these tags.'),
        metadata: z
          .record(z.string(), scalar)
          .optional()
          .describe('Exact match on trace metadata, e.g. { "env": "dev" }.'),
        since: z.string().optional().describe('ISO timestamp; only traces started after it.'),
        until: z.string().optional().describe('ISO timestamp; only traces started before it.'),
        minLatencyMs: z.number().nonnegative().optional(),
        annotated: z.boolean().optional(),
        labels: labelFilterField
          .optional()
          .describe(
            'Filter by curation labels (AND across groups), e.g. { "pii": "freeOfPII", "quality": "good" }. Use null to match traces with no explicit label in a group.',
          ),
        truncated: z
          .boolean()
          .optional()
          .describe('Filter to traces with (true) or without (false) truncated payloads.'),
        limit: z.number().int().positive().max(200).optional().describe('Default 20.'),
        offset: z.number().int().nonnegative().optional(),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.listTraces(input)),
  );

  server.registerTool(
    'get_trace',
    {
      title: 'Get trace run tree',
      description:
        'Trace summary plus its run tree as an indented outline (status, type, name, latency, tokens, short run id, error). LangGraph plumbing spans are hidden by default; error runs are never hidden.',
      inputSchema: {
        traceId: traceIdField,
        focusRunId: z.string().optional().describe('Only render the subtree under this run.'),
        maxDepth: z.number().int().nonnegative().optional(),
        maxNodes: z.number().int().positive().max(2000).optional().describe('Default 200.'),
        hide: z
          .string()
          .optional()
          .describe(
            `Regex of run names to hide (children are promoted). Default ${DEFAULT_HIDE_PATTERN}; "" shows everything.`,
          ),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.getTrace(input)),
  );

  server.registerTool(
    'find_runs',
    {
      title: 'Find runs',
      description:
        'Find runs by structural fields (type, name, agent, status, error message, latency, tokens, tags, metadata) across one or more traces. Does not read payloads.',
      inputSchema: {
        traceIds: z
          .array(z.string().min(1))
          .max(500)
          .optional()
          .describe('Defaults to the newest traceLimit traces.'),
        traceLimit: z.number().int().positive().max(500).optional().describe('Default 20.'),
        type: runTypesField.optional().describe('Run types, e.g. ["tool", "chat_model"].'),
        name: z.string().optional().describe('Case-insensitive regex against run names.'),
        agent: z.string().optional().describe('Owning agent name (case-insensitive exact match).'),
        status: statusField.optional(),
        errorContains: z.string().optional(),
        minLatencyMs: z.number().nonnegative().optional(),
        minTokens: z.number().nonnegative().optional(),
        tags: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe('Only runs carrying every one of these tags, e.g. ["model:main"].'),
        excludeTags: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe('Exclude runs carrying any of these tags, e.g. ["langsmith:hidden"].'),
        metadata: z.record(z.string(), scalar).optional(),
        labels: labelFilterField
          .optional()
          .describe(
            'Filter by run curation labels (AND across groups). Use null to match runs with no explicit label in a group.',
          ),
        truncated: z
          .boolean()
          .optional()
          .describe('Filter to runs with (true) or without (false) truncated payloads.'),
        maxDepth: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().max(500).optional().describe('Default 50.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.findRuns(input)),
  );

  server.registerTool(
    'get_run',
    {
      title: 'Get run details',
      description:
        'Full details of one run: ancestry path, timing, tokens, full error, metadata, children, and short previews of its input/output payloads.',
      inputSchema: {
        traceId: traceIdField,
        runId: runIdField,
        previewChars: z
          .number()
          .int()
          .positive()
          .max(20_000)
          .optional()
          .describe('Default 1500 per payload.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.getRun(input)),
  );

  server.registerTool(
    'get_payload',
    {
      title: 'Get payload',
      description:
        'Read a run input/output payload. mode "outline" lists paths, types and sizes; "json" returns content (paged with offset); "auto" returns json when it fits, else the outline. Use `path` (JSONPath subset: $.a.b, [0], [-1], [*], .*) to read only part of it.',
      inputSchema: {
        traceId: traceIdField.optional(),
        runId: runIdField.optional(),
        side: sideField.optional().describe('Default output.'),
        ref: z
          .string()
          .optional()
          .describe('Raw payload ref, alternative to traceId + runId + side.'),
        path: z.string().optional(),
        mode: z.enum(['auto', 'json', 'outline']).optional(),
        offset: z.number().int().nonnegative().optional(),
        maxChars: z.number().int().positive().max(50_000).optional().describe('Default 12000.'),
        outlineDepth: z.number().int().positive().max(12).optional().describe('Default 4.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.getPayload(input)),
  );

  server.registerTool(
    'load_trace_payloads',
    {
      title: 'Load trace payloads',
      description:
        'Load all input/output payloads of traces into the in-memory search index (required before search_payloads can search them). Pass traceIds, or omit them to load the newest `limit` traces matching status/projectId. Reloading a trace only fetches new payloads.',
      inputSchema: {
        traceIds: z.array(z.string().min(1)).max(100).optional(),
        status: statusField.optional(),
        projectId: z.string().optional(),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe('Default 10 when traceIds is omitted.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.loadTracePayloads(input)),
  );

  server.registerTool(
    'search_payloads',
    {
      title: 'Search payloads',
      description:
        'Full-text or regex search over loaded payload values. Results are grouped by identical value and point to the run, side and JSONPath where each value first appeared. Passing traceIds loads those traces automatically and searches only them; otherwise all loaded traces are searched.',
      inputSchema: {
        query: z.string().min(1),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        traceIds: z.array(z.string().min(1)).max(20).optional(),
        runType: runTypesField.optional(),
        runName: z.string().optional().describe('Case-insensitive regex against run names.'),
        side: z.enum(['input', 'output', 'both']).optional(),
        pathPrefix: z
          .string()
          .optional()
          .describe('Only leaves under this path, e.g. "$.messages".'),
        maxGroups: z.number().int().positive().max(200).optional().describe('Default 30.'),
        offset: z.number().int().nonnegative().optional(),
        maxOccurrencesPerGroup: z
          .number()
          .int()
          .nonnegative()
          .max(100)
          .optional()
          .describe('Default 5.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.searchPayloads(input)),
  );

  server.registerTool(
    'analyze_trace',
    {
      title: 'Analyze trace',
      description:
        'Debugging report for a trace: root-cause error runs with ancestry, unfinished and orphan runs, critical path and self time, token hotspots, repeated identical calls (loops), and error-like values inside successful runs.',
      inputSchema: {
        traceId: traceIdField,
        loadPayloads: z
          .boolean()
          .optional()
          .describe('Load payloads for payload-based checks. Default true.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.analyzeTrace(input)),
  );

  server.registerTool(
    'get_conversation',
    {
      title: 'Get conversation',
      description:
        'Render the chat messages in a run input/output (OpenAI, Anthropic and LangChain message shapes) as a readable transcript including tool calls and tool call ids.',
      inputSchema: {
        traceId: traceIdField,
        runId: runIdField,
        side: z.enum(['input', 'output', 'both']).optional(),
        maxMessages: z
          .number()
          .int()
          .positive()
          .max(1000)
          .optional()
          .describe('Keeps the last N per sequence. Default 100.'),
        maxCharsPerMessage: z
          .number()
          .int()
          .positive()
          .max(50_000)
          .optional()
          .describe('Default 2000.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.getConversation(input)),
  );

  const compareTarget = z.object({ traceId: traceIdField, runId: z.string().optional() });
  server.registerTool(
    'compare',
    {
      title: 'Compare runs or traces',
      description:
        'With runId on both sides: diff run fields and input/output payloads path by path. Without runIds: align the two traces run by run (type, name, occurrence) and report status, structure, latency and token differences.',
      inputSchema: {
        a: compareTarget,
        b: compareTarget,
        side: z.enum(['input', 'output', 'both']).optional(),
        maxChanges: z
          .number()
          .int()
          .positive()
          .max(2000)
          .optional()
          .describe('Default 100 per side.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.compare(input)),
  );

  server.registerTool(
    'annotate',
    {
      title: 'Annotate trace or run',
      description:
        'Write an annotation onto a trace (or one run with runId); it is persisted in the trace store and shown in the trace viewer. This modifies stored data: before calling, ask the user for permission and show them the exact annotation you intend to write. Annotations are merged into existing ones by default; prefer a single namespaced key such as { "agent_notes": "…" }.',
      inputSchema: {
        traceId: traceIdField,
        runId: runIdField.optional(),
        annotation: z.record(z.string(), z.unknown()),
        merge: z
          .boolean()
          .optional()
          .describe('Default true. false replaces the whole annotation.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) => respond(() => tools.annotate(input)),
  );

  server.registerTool(
    'label_record',
    {
      title: 'Label trace or run',
      description:
        'Set or clear a structured curation label on a trace (or one run with runId), validated against the project tag groups (built-in pii is always enforced) and recorded in audit history. Approving pii ("freeOfPII" / "redacted") is disabled by default via MCP unless allowPiiApproval is enabled.',
      inputSchema: {
        traceId: traceIdField,
        runId: runIdField.optional(),
        group: z.string().min(1).describe('Tag group name, e.g. "pii", "quality", "split".'),
        value: z
          .union([labelValueField, z.null()])
          .describe('Label value (string, string[] for multi-value groups, or null to clear).'),
        author: z.string().optional(),
        note: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) => respond(() => tools.labelRecord(input)),
  );

  server.registerTool(
    'add_correction',
    {
      title: 'Add corrected output to a run',
      description:
        'Store a human-corrected output payload for a run (used for SFT target replacement and preference-pair exports). Automatically resets the run pii label to "unreviewed".',
      inputSchema: {
        traceId: traceIdField,
        runId: runIdField,
        text: z.string().optional().describe('Corrected assistant text response.'),
        toolCalls: z
          .array(correctedToolCallField)
          .max(100)
          .optional()
          .describe('Corrected assistant tool calls.'),
        stopReason: z.string().optional(),
        author: z.string().min(1).describe('Author recording the correction.'),
        note: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input) => respond(() => tools.addCorrection(input)),
  );

  server.registerTool(
    'get_model_call',
    {
      title: 'Get normalized model call',
      description:
        'Extract a provider-neutral ModelCall (runName, agent, path, system blocks, messages, tools, output, usage, systemPromptHash, labels, correction, and joined toolResults) for an llm or chat_model run.',
      inputSchema: {
        traceId: traceIdField,
        runId: runIdField,
        includeToolOutputs: z
          .boolean()
          .optional()
          .describe('Include child tool run outputs in joined toolResults. Default true.'),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.getModelCall(input)),
  );

  server.registerTool(
    'export_dataset',
    {
      title: 'Export curated dataset as JSONL',
      description:
        'Collect model calls from the specified traces (or traces matching projectId/labels), optionally filtered by agent/runName/tags, and export JSONL + provenance manifest. Enforces PII approval, truncation, and correction guards unless skipIneligible is true. Pass outputPath to write large exports to disk without hitting response size limits.',
      inputSchema: {
        traceIds: z.array(z.string().min(1)).max(500).optional(),
        projectId: z.string().optional(),
        labels: labelFilterField.optional(),
        agent: z
          .union([z.string(), z.array(z.string()).max(100)])
          .optional()
          .describe(
            'Only export model calls attributed to this agent name (or any of these names).',
          ),
        runName: z
          .union([z.string(), z.array(z.string()).max(100)])
          .optional()
          .describe('Only export model calls with this run name (or any of these names).'),
        tags: z
          .union([z.string(), z.array(z.string()).max(100)])
          .optional()
          .describe('Only export model calls carrying all of these tags.'),
        limit: z.number().int().positive().max(500).optional().describe('Default 200.'),
        format: exportFormatField,
        useCorrection: z
          .boolean()
          .optional()
          .describe('Use corrected outputs for SFT formats when present. Default true.'),
        skipIneligible: z
          .boolean()
          .optional()
          .describe('Omit ineligible model calls instead of refusing the export. Default false.'),
        outputPath: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Write JSONL to this path and the manifest to <outputPath>.manifest.json instead of returning JSONL inline.',
          ),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.exportDataset(input)),
  );

  server.registerTool(
    'get_tag_groups',
    {
      title: 'Get project tag groups',
      description:
        'Read per-project structured tag group definitions (always includes the built-in pii group).',
      inputSchema: {
        projectId: z.string().optional(),
      },
      annotations: readOnly,
    },
    (input) => respond(() => tools.getTagGroups(input)),
  );

  server.registerTool(
    'put_tag_groups',
    {
      title: 'Update project tag groups',
      description:
        'Validate and save per-project structured tag group definitions, bumping the config version. Built-in pii cannot be removed or altered.',
      inputSchema: {
        projectId: z.string().optional(),
        groups: z.array(tagGroupDefinitionField).max(100),
        updatedBy: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) => respond(() => tools.putTagGroups(input)),
  );

  server.registerTool(
    'set_trace_keep',
    {
      title: 'Pin or unpin trace',
      description:
        'Set or clear the keep flag on a trace so it outlives retention / TTL / lifecycle rules, recording the change in audit history.',
      inputSchema: {
        traceId: traceIdField,
        keep: z.boolean(),
        author: z.string().optional(),
        note: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) => respond(() => tools.setTraceKeep(input)),
  );

  return server;
}

/** Serves the trace MCP over stdio. Logs go to stderr; stdout carries the protocol. */
export async function startTraceMcpStdioServer(options: TraceMcpServerOptions): Promise<McpServer> {
  const server = createTraceMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}
