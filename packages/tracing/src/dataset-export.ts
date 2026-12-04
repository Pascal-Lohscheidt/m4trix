import { createHash } from 'node:crypto';
import { matchesLabelFilter } from './labels.js';
import type {
  ContentBlock,
  DocumentContentBlock,
  ImageContentBlock,
  ModelCall,
  ModelCallOutput,
  NeutralMessage,
  NeutralToolCall,
  NeutralToolSpec,
} from './model-call.js';
import type { LabelFilter, TraceLabels } from './types.js';

export type DatasetExportFormat =
  | 'neutral-jsonl'
  | 'openai-sft-jsonl'
  | 'anthropic-sft-jsonl'
  | 'bedrock-sft-jsonl'
  | 'preference-jsonl';

export type DatasetExportRejectionReason = 'pii_not_approved' | 'truncated' | 'missing_correction';

export type DatasetExportRejection = {
  sourceTraceId: string;
  sourceRunId: string;
  reasons: DatasetExportRejectionReason[];
  details?: string[];
};

/**
 * Thrown by {@link exportDataset} when one or more {@link ModelCall}s violate hard export guards
 * (unapproved PII status, truncated payloads, or missing correction for preference pairs).
 */
export class DatasetExportGuardError extends Error {
  readonly reasons: DatasetExportRejectionReason[];
  readonly rejections: DatasetExportRejection[];

  constructor(rejections: DatasetExportRejection[], message?: string) {
    const reasons = Array.from(new Set(rejections.flatMap((item) => item.reasons)));
    const detailSummary = rejections.flatMap((item) => item.details ?? []).join('; ');
    const defaultMessage = detailSummary
      ? `Dataset export refused ${rejections.length} ineligible model call(s): ${reasons.join(', ')} (${detailSummary})`
      : `Dataset export refused ${rejections.length} ineligible model call(s): ${reasons.join(', ')}`;
    super(message ?? defaultMessage);
    this.name = 'DatasetExportGuardError';
    this.reasons = reasons;
    this.rejections = rejections;
  }
}

/**
 * Call-level filter applied by {@link filterModelCalls} and {@link exportDataset}, plus optional
 * provenance-only keys recorded in the export manifest (`projectId`, `traceIds`, etc.).
 */
export type DatasetCallFilter = {
  agent?: string | string[] | null;
  runName?: string | string[];
  tags?: string | string[];
  metadata?: Record<string, string | number | boolean>;
  labels?: LabelFilter;
  [key: string]: unknown;
};

export type ExportDatasetOptions = {
  format: DatasetExportFormat;
  /** Call-level filter criteria applied before eligibility guards and recorded in the manifest. */
  filter?: DatasetCallFilter;
  /**
   * When `true`, ineligible calls are omitted and recorded in `manifest.skipped` instead of
   * throwing {@link DatasetExportGuardError}. Defaults to `false`.
   */
  skipIneligible?: boolean;
  /**
   * For SFT formats (`openai-sft-jsonl`, `anthropic-sft-jsonl`, `bedrock-sft-jsonl`), replace
   * the model output with `correction.output` when present. Defaults to `true`.
   */
  useCorrection?: boolean;
  /** Timestamp override for deterministic manifests. Defaults to `new Date()`. */
  now?: Date;
};

export type ExportManifest = {
  exportedAt: string;
  format: DatasetExportFormat;
  filter?: DatasetCallFilter;
  recordCount: number;
  skippedCount: number;
  skipped: DatasetExportRejection[];
  traceIds: string[];
  runIds: string[];
  labelSnapshot: Record<string, TraceLabels>;
  byAgent: Record<string, number>;
  sha256: string;
};

export type ExportDatasetResult = {
  jsonl: string;
  lines: string[];
  manifest: ExportManifest;
};

export type DuplicateInputGroup = {
  inputHash: string;
  count: number;
  runIds: string[];
  traceIds: string[];
};

export type DatasetTokenTotals = {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
};

export type DatasetOverview = {
  totalCalls: number;
  exportEligibleCalls: number;
  truncatedCalls: number;
  correctedCalls: number;
  duplicateInputCount: number;
  duplicateInputGroups: DuplicateInputGroup[];
  tokens: DatasetTokenTotals;
  byLabel: Record<string, Record<string, number>>;
  byAgent: Record<string, number>;
};

const APPROVED_PII_VALUES = new Set(['freeOfPII', 'redacted']);
const STANDARD_OVERVIEW_LABEL_GROUPS = ['pii', 'quality', 'split', 'task', 'language'] as const;

const MIME_TO_BEDROCK_IMAGE_FORMAT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const MIME_TO_BEDROCK_DOC_FORMAT: Record<string, string> = {
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/html': 'html',
  'text/csv': 'csv',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

/**
 * Filters {@link ModelCall}s by recognized call-level predicates (`agent`, `runName`, `tags`,
 * `metadata`, `metadata.<key>`, and `labels`), combining predicates with AND and ignoring
 * provenance-only keys such as `projectId` or `traceIds`.
 */
export function filterModelCalls(
  calls: readonly ModelCall[],
  filter?: DatasetCallFilter,
): ModelCall[] {
  if (!filter) return [...calls];

  const hasAgentFilter = filter.agent !== undefined;
  const agentFilter = filter.agent;

  const hasRunNameFilter = filter.runName !== undefined;
  const runNameFilter = filter.runName;

  const requiredTags = normalizeRequiredTags(filter.tags);
  const metadataPredicates = collectMetadataPredicates(filter);
  const labelFilter = isPlainRecord(filter.labels) ? (filter.labels as LabelFilter) : undefined;
  const matchUnreviewedAsNullPii =
    labelFilter !== undefined &&
    Object.entries(labelFilter).some(([group, val]) => group.trim() === 'pii' && val === null);

  return calls.filter((call) => {
    if (hasAgentFilter && !matchesAgentFilter(call, agentFilter)) {
      return false;
    }

    if (hasRunNameFilter && !matchesRunNameFilter(call, runNameFilter)) {
      return false;
    }

    if (requiredTags !== undefined) {
      const callTags = call.tags ?? [];
      for (const tag of requiredTags) {
        if (!callTags.includes(tag)) return false;
      }
    }

    if (metadataPredicates.length > 0) {
      const callMeta = call.metadata;
      for (const [key, expected] of metadataPredicates) {
        if (callMeta?.[key] !== expected) return false;
      }
    }

    if (labelFilter !== undefined) {
      const effectiveLabels =
        matchUnreviewedAsNullPii && call.labels?.pii === 'unreviewed'
          ? omitPiiLabel(call.labels)
          : call.labels;
      if (!matchesLabelFilter(effectiveLabels, labelFilter)) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Exports curated {@link ModelCall}s to JSONL in one of the supported training formats, enforcing
 * hard PII, truncation, and correction guards and returning a verifiable provenance manifest.
 */
export function exportDataset(
  calls: readonly ModelCall[],
  options: ExportDatasetOptions,
): ExportDatasetResult {
  const { format, filter, skipIneligible = false, useCorrection = true } = options;
  const now = options.now ?? new Date();
  const matchedCalls = filter ? filterModelCalls(calls, filter) : calls;

  const eligible: ModelCall[] = [];
  const rejections: DatasetExportRejection[] = [];

  for (const call of matchedCalls) {
    const { reasons, details } = evaluateEligibility(call, format);
    if (reasons.length > 0) {
      rejections.push({
        sourceTraceId: call.sourceTraceId,
        sourceRunId: call.sourceRunId,
        reasons,
        ...(details.length > 0 ? { details } : {}),
      });
    } else {
      eligible.push(call);
    }
  }

  if (rejections.length > 0 && !skipIneligible) {
    throw new DatasetExportGuardError(rejections);
  }

  const lines = eligible.map((call) => JSON.stringify(formatRecord(call, format, useCorrection)));
  const jsonl = lines.join('\n');
  const sha256 = createHash('sha256').update(jsonl, 'utf8').digest('hex');

  const traceIdSet = new Set<string>();
  const runIds: string[] = [];
  const labelSnapshot: Record<string, TraceLabels> = {};
  const byAgent: Record<string, number> = {};

  for (const call of eligible) {
    traceIdSet.add(call.sourceTraceId);
    runIds.push(call.sourceRunId);
    labelSnapshot[call.sourceRunId] = cloneLabels(call.labels);
    if (call.agent?.name) {
      byAgent[call.agent.name] = (byAgent[call.agent.name] ?? 0) + 1;
    }
  }

  const manifest: ExportManifest = {
    exportedAt: now.toISOString(),
    format,
    ...(filter !== undefined ? { filter } : {}),
    recordCount: eligible.length,
    skippedCount: rejections.length,
    skipped: rejections,
    traceIds: Array.from(traceIdSet),
    runIds,
    labelSnapshot,
    byAgent,
    sha256,
  };

  return { jsonl, lines, manifest };
}

/**
 * Computes summary statistics across a collection of {@link ModelCall}s for curation review and
 * dataset planning: eligibility counts, truncation/correction totals, duplicate input groups,
 * token sums, and distributions by label group and agent.
 */
export function computeDatasetOverview(calls: readonly ModelCall[]): DatasetOverview {
  let exportEligibleCalls = 0;
  let truncatedCalls = 0;
  let correctedCalls = 0;

  const tokens: DatasetTokenTotals = {
    input: 0,
    output: 0,
    cached: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
  };

  const byLabel: Record<string, Record<string, number>> = {};
  for (const group of STANDARD_OVERVIEW_LABEL_GROUPS) {
    byLabel[group] = {};
  }
  const byAgent: Record<string, number> = {};

  const byInputHash = new Map<string, { runIds: string[]; traceIds: Set<string> }>();

  for (const call of calls) {
    if (call.truncated) truncatedCalls += 1;
    if (call.correction?.output) correctedCalls += 1;
    if (isPiiApproved(call) && !call.truncated) exportEligibleCalls += 1;

    tokens.input += call.usage.input;
    tokens.output += call.usage.output;
    tokens.cached += call.usage.cached ?? 0;
    tokens.cacheWrite += call.usage.cacheWrite ?? 0;
    tokens.reasoning += call.usage.reasoning ?? 0;

    if (call.agent?.name) {
      byAgent[call.agent.name] = (byAgent[call.agent.name] ?? 0) + 1;
    }

    if (call.inputHash) {
      const existing = byInputHash.get(call.inputHash);
      if (existing) {
        existing.runIds.push(call.sourceRunId);
        existing.traceIds.add(call.sourceTraceId);
      } else {
        byInputHash.set(call.inputHash, {
          runIds: [call.sourceRunId],
          traceIds: new Set([call.sourceTraceId]),
        });
      }
    }

    const labels = call.labels ?? {};
    if (labels.pii === undefined) {
      incrementBucket(byLabel, 'pii', 'unreviewed');
    }
    for (const [group, value] of Object.entries(labels)) {
      if (typeof value === 'string') {
        incrementBucket(byLabel, group, value);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          incrementBucket(byLabel, group, item);
        }
      }
    }
  }

  tokens.total = tokens.input + tokens.output;

  const duplicateInputGroups: DuplicateInputGroup[] = [];
  let duplicateInputCount = 0;

  for (const [inputHash, entry] of byInputHash.entries()) {
    if (entry.runIds.length > 1) {
      duplicateInputCount += entry.runIds.length - 1;
      duplicateInputGroups.push({
        inputHash,
        count: entry.runIds.length,
        runIds: entry.runIds,
        traceIds: Array.from(entry.traceIds),
      });
    }
  }

  duplicateInputGroups.sort((a, b) => b.count - a.count || a.inputHash.localeCompare(b.inputHash));

  return {
    totalCalls: calls.length,
    exportEligibleCalls,
    truncatedCalls,
    correctedCalls,
    duplicateInputCount,
    duplicateInputGroups,
    tokens,
    byLabel,
    byAgent,
  };
}

// ---------------------------------------------------------------------------
// Call-level filtering helpers
// ---------------------------------------------------------------------------

function matchesAgentFilter(call: ModelCall, expected: DatasetCallFilter['agent']): boolean {
  if (expected === null) return !call.agent;
  if (typeof expected === 'string') return call.agent?.name === expected;
  if (Array.isArray(expected)) {
    return Boolean(call.agent && expected.includes(call.agent.name));
  }
  return true;
}

function matchesRunNameFilter(call: ModelCall, expected: DatasetCallFilter['runName']): boolean {
  if (typeof expected === 'string') return call.runName === expected;
  if (Array.isArray(expected)) return expected.includes(call.runName);
  return true;
}

function normalizeRequiredTags(tags: DatasetCallFilter['tags']): string[] | undefined {
  if (typeof tags === 'string') return [tags];
  if (Array.isArray(tags)) {
    return tags.filter((item): item is string => typeof item === 'string');
  }
  return undefined;
}

function isScalarMetadataValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function collectMetadataPredicates(
  filter: DatasetCallFilter,
): Array<[string, string | number | boolean]> {
  const predicates: Array<[string, string | number | boolean]> = [];

  if (isPlainRecord(filter.metadata)) {
    for (const [key, value] of Object.entries(filter.metadata)) {
      if (isScalarMetadataValue(value)) {
        predicates.push([key, value]);
      }
    }
  }

  const prefix = 'metadata.';
  for (const [key, value] of Object.entries(filter)) {
    if (!key.startsWith(prefix) || key.length <= prefix.length) continue;
    if (isScalarMetadataValue(value)) {
      predicates.push([key.slice(prefix.length), value]);
    }
  }

  return predicates;
}

function omitPiiLabel(labels: TraceLabels): TraceLabels {
  const copy: TraceLabels = {};
  for (const [key, value] of Object.entries(labels)) {
    if (key === 'pii') continue;
    copy[key] = value;
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

function isPiiApproved(call: ModelCall): boolean {
  const pii = call.labels?.pii;
  return typeof pii === 'string' && APPROVED_PII_VALUES.has(pii);
}

function evaluateEligibility(
  call: ModelCall,
  format: DatasetExportFormat,
): { reasons: DatasetExportRejectionReason[]; details: string[] } {
  const reasons: DatasetExportRejectionReason[] = [];
  const details: string[] = [];
  const addReason = (reason: DatasetExportRejectionReason): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (!isPiiApproved(call)) {
    addReason('pii_not_approved');
  }
  if (call.truncated === true) {
    addReason('truncated');
  }
  if (format === 'preference-jsonl' && !call.correction?.output) {
    addReason('missing_correction');
  }

  if (format === 'neutral-jsonl' && call.toolResults.length > 0) {
    for (const toolResult of call.toolResults) {
      if (toolResult.pii !== undefined && !APPROVED_PII_VALUES.has(toolResult.pii)) {
        addReason('pii_not_approved');
        details.push(
          `joined tool run "${toolResult.runId}" has unapproved pii="${toolResult.pii}"`,
        );
      }
      if (toolResult.truncated && hasAnyTruncatedFlag(toolResult.truncated)) {
        addReason('truncated');
        details.push(`joined tool run "${toolResult.runId}" has truncated payload`);
      }
    }
  }

  return { reasons, details };
}

function hasAnyTruncatedFlag(flags: Record<string, boolean | undefined>): boolean {
  return Object.values(flags).some(Boolean);
}

// ---------------------------------------------------------------------------
// Formatters
// ---------------------------------------------------------------------------

function formatRecord(
  call: ModelCall,
  format: DatasetExportFormat,
  useCorrection: boolean,
): Record<string, unknown> {
  switch (format) {
    case 'neutral-jsonl':
      return call as unknown as Record<string, unknown>;
    case 'openai-sft-jsonl':
      return toOpenAiSftRecord(call, useCorrection);
    case 'anthropic-sft-jsonl':
      return toAnthropicSftRecord(call, useCorrection);
    case 'bedrock-sft-jsonl':
      return toBedrockSftRecord(call, useCorrection);
    case 'preference-jsonl':
      return toPreferenceRecord(call);
  }
}

function resolveTargetOutput(call: ModelCall, useCorrection: boolean): ModelCallOutput {
  if (!useCorrection || !call.correction?.output) {
    return call.output;
  }

  const corr = call.correction.output;
  const content: ContentBlock[] =
    corr.content !== undefined
      ? corr.content
      : corr.text !== undefined
        ? corr.text.length > 0
          ? [{ type: 'text', text: corr.text }]
          : []
        : [];

  const toolCalls: NeutralToolCall[] =
    corr.toolCalls !== undefined
      ? corr.toolCalls
      : content
          .filter(
            (block): block is Extract<ContentBlock, { type: 'tool_use' }> =>
              block.type === 'tool_use',
          )
          .map((block) => ({
            ...(block.id ? { id: block.id } : {}),
            name: block.name,
            args: block.args,
          }));

  const stopReason = corr.stopReason ?? call.output.stopReason;
  return {
    content,
    toolCalls,
    ...(stopReason !== undefined ? { stopReason } : {}),
  };
}

// --- OpenAI SFT ---

function toOpenAiSftRecord(call: ModelCall, useCorrection: boolean): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];

  if (call.system.length > 0) {
    messages.push({
      role: 'system',
      content: renderBlocksToText(call.system),
    });
  }

  for (const msg of call.messages) {
    messages.push(...neutralMessageToOpenAi(msg));
  }

  const target = resolveTargetOutput(call, useCorrection);
  messages.push(buildOpenAiAssistantMessage(target.content, target.toolCalls));

  const tools = call.tools.map(toOpenAiToolSpec);
  const toolChoice = tools.length > 0 ? toOpenAiToolChoice(call.toolChoice) : undefined;
  return {
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
  };
}

function neutralMessageToOpenAi(msg: NeutralMessage): Record<string, unknown>[] {
  if (msg.role === 'system') {
    return [{ role: 'system', content: renderBlocksToText(msg.content) }];
  }

  if (msg.role === 'tool') {
    return [
      {
        role: 'tool',
        tool_call_id: msg.toolCallId ?? '',
        content: renderBlocksToText(msg.content),
      },
    ];
  }

  if (msg.role === 'assistant') {
    return [buildOpenAiAssistantMessage(msg.content, msg.toolCalls ?? [])];
  }

  // User message: lift embedded tool_result blocks into OpenAI `tool` messages.
  const out: Record<string, unknown>[] = [];
  const nonToolResultBlocks: ContentBlock[] = [];

  for (const block of msg.content) {
    if (block.type === 'tool_result') {
      out.push({
        role: 'tool',
        tool_call_id: block.toolCallId ?? '',
        content:
          typeof block.content === 'string' ? block.content : renderBlocksToText(block.content),
      });
    } else {
      nonToolResultBlocks.push(block);
    }
  }

  if (nonToolResultBlocks.length > 0 || out.length === 0) {
    out.push({
      role: 'user',
      content: toOpenAiUserContent(nonToolResultBlocks),
    });
  }

  return out;
}

function buildOpenAiAssistantMessage(
  content: ContentBlock[],
  explicitToolCalls: NeutralToolCall[],
): Record<string, unknown> {
  const toolCalls = mergeToolCallsFromBlocks(content, explicitToolCalls);
  const visibleBlocks = content.filter(
    (block) => block.type !== 'tool_use' && block.type !== 'thinking',
  );
  const textContent = renderBlocksToText(visibleBlocks);

  const msg: Record<string, unknown> = {
    role: 'assistant',
    content: textContent.length > 0 ? textContent : toolCalls.length > 0 ? null : '',
  };

  if (toolCalls.length > 0) {
    msg.tool_calls = toolCalls.map((tc, index) => ({
      id: tc.id ?? `call_${index + 1}`,
      type: 'function',
      function: {
        name: tc.name,
        arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {}),
      },
    }));
  }

  return msg;
}

function toOpenAiUserContent(blocks: ContentBlock[]): string | Record<string, unknown>[] {
  if (blocks.length === 0) return '';
  const allText = blocks.every((block) => block.type === 'text');
  if (allText) return renderBlocksToText(blocks);

  const parts: Record<string, unknown>[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      const url = toImageUrl(block);
      if (url) parts.push({ type: 'image_url', image_url: { url } });
    } else if (block.type === 'document') {
      const fileData = toDocumentDataUri(block);
      if (fileData) {
        parts.push({
          type: 'file',
          file: {
            ...(block.name ? { filename: block.name } : {}),
            file_data: fileData,
          },
        });
      }
    }
  }
  return parts.length > 0 ? parts : '';
}

function toOpenAiToolSpec(tool: NeutralToolSpec): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      ...(tool.inputSchema !== undefined ? { parameters: tool.inputSchema } : {}),
    },
  };
}

// --- Anthropic SFT ---

function toAnthropicSftRecord(call: ModelCall, useCorrection: boolean): Record<string, unknown> {
  const messages: Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> = [];

  for (const msg of call.messages) {
    if (msg.role === 'system') continue;
    const role: 'user' | 'assistant' = msg.role === 'assistant' ? 'assistant' : 'user';
    const blocks = neutralMessageToAnthropicBlocks(msg);

    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  }

  const target = resolveTargetOutput(call, useCorrection);
  const assistantBlocks = contentAndToolsToAnthropicBlocks(target.content, target.toolCalls);
  messages.push({ role: 'assistant', content: assistantBlocks });

  const system =
    call.system.length > 0
      ? call.system.every((b) => b.type === 'text')
        ? renderBlocksToText(call.system)
        : call.system.map(blockToAnthropicBlock).filter(isNonNull)
      : undefined;

  const tools = call.tools.map((tool) => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    input_schema: tool.inputSchema ?? { type: 'object', properties: {} },
  }));

  return {
    ...(system !== undefined ? { system } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  };
}

function neutralMessageToAnthropicBlocks(msg: NeutralMessage): Record<string, unknown>[] {
  if (msg.role === 'tool') {
    const inner = msg.content.every((b) => b.type === 'text')
      ? renderBlocksToText(msg.content)
      : msg.content.map(blockToAnthropicBlock).filter(isNonNull);
    return [
      {
        type: 'tool_result',
        tool_use_id: msg.toolCallId ?? '',
        content: inner,
      },
    ];
  }

  if (msg.role === 'assistant') {
    return contentAndToolsToAnthropicBlocks(msg.content, msg.toolCalls ?? []);
  }

  return msg.content.map(blockToAnthropicBlock).filter(isNonNull);
}

function contentAndToolsToAnthropicBlocks(
  content: ContentBlock[],
  explicitToolCalls: NeutralToolCall[],
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const representedIds = new Set<string>();
  let index = 0;

  for (const block of content) {
    if (block.type === 'tool_use') {
      const id = block.id ?? `toolu_${++index}`;
      representedIds.add(id);
      blocks.push({
        type: 'tool_use',
        id,
        name: block.name,
        input: block.args ?? {},
      });
    } else {
      const mapped = blockToAnthropicBlock(block);
      if (mapped) blocks.push(mapped);
    }
  }

  for (const tc of explicitToolCalls) {
    if (tc.id && representedIds.has(tc.id)) continue;
    const id = tc.id ?? `toolu_${++index}`;
    representedIds.add(id);
    blocks.push({
      type: 'tool_use',
      id,
      name: tc.name,
      input: tc.args ?? {},
    });
  }

  return blocks;
}

function blockToAnthropicBlock(block: ContentBlock): Record<string, unknown> | null {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        ...(block.signature ? { signature: block.signature } : {}),
      };
    case 'image': {
      if (block.data) {
        return {
          type: 'image',
          source: {
            type: 'base64',
            media_type: block.mediaType ?? 'image/png',
            data: block.data,
          },
        };
      }
      if (block.url) {
        return { type: 'image', source: { type: 'url', url: block.url } };
      }
      if (block.blobRef) {
        return {
          type: 'image',
          source: {
            type: 'blob_ref',
            ...(block.mediaType ? { media_type: block.mediaType } : {}),
            blob_ref: block.blobRef,
          },
        };
      }
      return null;
    }
    case 'document': {
      if (block.data) {
        return {
          type: 'document',
          ...(block.name ? { title: block.name } : {}),
          source: {
            type: 'base64',
            media_type: block.mediaType ?? 'application/pdf',
            data: block.data,
          },
        };
      }
      if (block.url) {
        return {
          type: 'document',
          ...(block.name ? { title: block.name } : {}),
          source: { type: 'url', url: block.url },
        };
      }
      if (block.blobRef) {
        return {
          type: 'document',
          ...(block.name ? { title: block.name } : {}),
          source: {
            type: 'blob_ref',
            ...(block.mediaType ? { media_type: block.mediaType } : {}),
            blob_ref: block.blobRef,
          },
        };
      }
      return null;
    }
    case 'tool_use':
      return {
        type: 'tool_use',
        id: block.id ?? 'toolu_1',
        name: block.name,
        input: block.args ?? {},
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        tool_use_id: block.toolCallId ?? '',
        content:
          typeof block.content === 'string'
            ? block.content
            : block.content.map(blockToAnthropicBlock).filter(isNonNull),
        ...(block.isError ? { is_error: true } : {}),
      };
  }
}

// --- Bedrock Converse SFT ---

function toBedrockSftRecord(call: ModelCall, useCorrection: boolean): Record<string, unknown> {
  const messages: Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> = [];

  for (const msg of call.messages) {
    if (msg.role === 'system') continue;
    const role: 'user' | 'assistant' = msg.role === 'assistant' ? 'assistant' : 'user';
    const blocks = neutralMessageToBedrockBlocks(msg);

    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  }

  const target = resolveTargetOutput(call, useCorrection);
  messages.push({
    role: 'assistant',
    content: contentAndToolsToBedrockBlocks(target.content, target.toolCalls),
  });

  const system =
    call.system.length > 0 ? call.system.map(blockToBedrockBlock).filter(isNonNull) : undefined;

  const bedrockToolChoice =
    call.tools.length > 0 ? toBedrockToolChoice(call.toolChoice) : undefined;
  const toolConfig =
    call.tools.length > 0
      ? {
          tools: call.tools.map((tool) => ({
            toolSpec: {
              name: tool.name,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              inputSchema: {
                json: tool.inputSchema ?? { type: 'object', properties: {} },
              },
            },
          })),
          ...(bedrockToolChoice !== undefined ? { toolChoice: bedrockToolChoice } : {}),
        }
      : undefined;

  return {
    schemaVersion: 'bedrock-conversation-2024',
    ...(system && system.length > 0 ? { system } : {}),
    messages,
    ...(toolConfig ? { toolConfig } : {}),
  };
}

function neutralMessageToBedrockBlocks(msg: NeutralMessage): Record<string, unknown>[] {
  if (msg.role === 'tool') {
    const innerBlocks = msg.content.map(blockToBedrockBlock).filter(isNonNull);
    return [
      {
        toolResult: {
          toolUseId: msg.toolCallId ?? '',
          content: innerBlocks.length > 0 ? innerBlocks : [{ text: '' }],
        },
      },
    ];
  }

  if (msg.role === 'assistant') {
    return contentAndToolsToBedrockBlocks(msg.content, msg.toolCalls ?? []);
  }

  return msg.content.map(blockToBedrockBlock).filter(isNonNull);
}

function contentAndToolsToBedrockBlocks(
  content: ContentBlock[],
  explicitToolCalls: NeutralToolCall[],
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const representedIds = new Set<string>();
  let index = 0;

  for (const block of content) {
    if (block.type === 'tool_use') {
      const toolUseId = block.id ?? `tooluse_${++index}`;
      representedIds.add(toolUseId);
      blocks.push({
        toolUse: {
          toolUseId,
          name: block.name,
          input: block.args ?? {},
        },
      });
    } else {
      const mapped = blockToBedrockBlock(block);
      if (mapped) blocks.push(mapped);
    }
  }

  for (const tc of explicitToolCalls) {
    if (tc.id && representedIds.has(tc.id)) continue;
    const toolUseId = tc.id ?? `tooluse_${++index}`;
    representedIds.add(toolUseId);
    blocks.push({
      toolUse: {
        toolUseId,
        name: tc.name,
        input: tc.args ?? {},
      },
    });
  }

  return blocks;
}

function blockToBedrockBlock(block: ContentBlock): Record<string, unknown> | null {
  switch (block.type) {
    case 'text':
      return { text: block.text };
    case 'thinking':
      return {
        reasoningContent: {
          reasoningText: {
            text: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          },
        },
      };
    case 'image': {
      const source = resolveBedrockMediaSource(block, 'image');
      if (!source) return null;
      const format = resolveBedrockImageFormat(block.mediaType);
      if (!format) {
        throw new Error(
          `Unsupported Bedrock image format for mediaType "${block.mediaType ?? ''}". Allowed formats: png, jpeg, gif, webp.`,
        );
      }
      return { image: { format, source } };
    }
    case 'document': {
      const source = resolveBedrockMediaSource(block, 'document');
      if (!source) return null;
      const format = resolveBedrockDocumentFormat(block.mediaType);
      if (!format) {
        throw new Error(
          `Unsupported Bedrock document format for mediaType "${block.mediaType ?? ''}". Allowed formats: pdf, csv, doc, docx, xls, xlsx, html, txt, md.`,
        );
      }
      return {
        document: {
          format,
          name: block.name ?? 'document',
          source,
        },
      };
    }
    case 'tool_use':
      return {
        toolUse: {
          toolUseId: block.id ?? 'tooluse_1',
          name: block.name,
          input: block.args ?? {},
        },
      };
    case 'tool_result': {
      const content =
        typeof block.content === 'string'
          ? [{ text: block.content }]
          : block.content.map(blockToBedrockBlock).filter(isNonNull);
      return {
        toolResult: {
          toolUseId: block.toolCallId ?? '',
          content: content.length > 0 ? content : [{ text: '' }],
          ...(block.isError ? { status: 'error' } : {}),
        },
      };
    }
  }
}

// --- Preference pairs (DPO / RLHF) ---

function toPreferenceRecord(call: ModelCall): Record<string, unknown> {
  const chosen = resolveTargetOutput(call, true);
  const rejected = call.output;

  return {
    sourceTraceId: call.sourceTraceId,
    sourceRunId: call.sourceRunId,
    system: call.system,
    messages: call.messages,
    ...(call.tools.length > 0 ? { tools: call.tools } : {}),
    chosen,
    rejected,
    metadata: {
      runName: call.runName,
      model: call.model,
      provider: call.provider,
      labels: call.labels,
      ...(call.agent ? { agent: call.agent } : {}),
      ...(call.tags?.length ? { tags: call.tags } : {}),
      ...(call.path?.length ? { path: call.path } : {}),
      ...(call.metadata ? { runMetadata: call.metadata } : {}),
      ...(call.correction
        ? {
            correction: {
              author: call.correction.author,
              createdAt: call.correction.createdAt,
              ...(call.correction.note !== undefined ? { note: call.correction.note } : {}),
            },
          }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Shared formatting helpers
// ---------------------------------------------------------------------------

function mergeToolCallsFromBlocks(
  content: ContentBlock[],
  explicitToolCalls: NeutralToolCall[],
): NeutralToolCall[] {
  const result: NeutralToolCall[] = [];
  const seenIds = new Set<string>();

  for (const tc of explicitToolCalls) {
    if (tc.id) seenIds.add(tc.id);
    result.push(tc);
  }

  for (const block of content) {
    if (block.type !== 'tool_use') continue;
    if (block.id && seenIds.has(block.id)) continue;
    if (block.id) seenIds.add(block.id);
    result.push({
      ...(block.id ? { id: block.id } : {}),
      name: block.name,
      args: block.args,
    });
  }

  return result;
}

function renderBlocksToText(blocks: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text);
    } else if (block.type === 'tool_result') {
      parts.push(
        typeof block.content === 'string' ? block.content : renderBlocksToText(block.content),
      );
    }
  }
  return parts.join('\n');
}

function resolveBedrockMediaSource(
  block: ImageContentBlock | DocumentContentBlock,
  kind: 'image' | 'document',
): Record<string, unknown> | undefined {
  if (block.data) {
    return { bytes: block.data };
  }
  if (block.url?.startsWith('s3://')) {
    return { s3Location: { uri: block.url } };
  }
  if (block.blobRef) {
    throw new Error(
      `Cannot export unresolved ${kind} blobRef "${block.blobRef}" to bedrock-sft-jsonl; pass inlineMedia: true when extracting model calls or exclude/resolve media.`,
    );
  }
  if (block.url) {
    throw new Error(
      `Bedrock SFT export only supports base64 data or s3:// URLs for ${kind} blocks, got "${block.url}".`,
    );
  }
  return undefined;
}

function resolveBedrockImageFormat(mediaType: string | undefined): string | undefined {
  if (!mediaType) return undefined;
  return MIME_TO_BEDROCK_IMAGE_FORMAT[mediaType.trim().toLowerCase()];
}

function resolveBedrockDocumentFormat(mediaType: string | undefined): string | undefined {
  if (!mediaType) return undefined;
  return MIME_TO_BEDROCK_DOC_FORMAT[mediaType.trim().toLowerCase()];
}

function toBedrockToolChoice(toolChoice: unknown): Record<string, unknown> | undefined {
  if (typeof toolChoice === 'string') {
    const normalized = toolChoice.trim().toLowerCase();
    if (normalized === 'auto') return { auto: {} };
    if (normalized === 'any' || normalized === 'required') return { any: {} };
    return undefined;
  }

  if (!isPlainRecord(toolChoice)) return undefined;

  if ('auto' in toolChoice && isPlainRecord(toolChoice.auto)) return { auto: {} };
  if ('any' in toolChoice && isPlainRecord(toolChoice.any)) return { any: {} };
  if (isPlainRecord(toolChoice.tool) && typeof toolChoice.tool.name === 'string') {
    const name = toolChoice.tool.name.trim();
    if (name) return { tool: { name } };
  }

  if (toolChoice.type === 'auto') return { auto: {} };
  if (toolChoice.type === 'any') return { any: {} };
  if (toolChoice.type === 'tool' && typeof toolChoice.name === 'string') {
    const name = toolChoice.name.trim();
    if (name) return { tool: { name } };
  }
  if (
    toolChoice.type === 'function' &&
    isPlainRecord(toolChoice.function) &&
    typeof toolChoice.function.name === 'string'
  ) {
    const name = toolChoice.function.name.trim();
    if (name) return { tool: { name } };
  }

  return undefined;
}

function toOpenAiToolChoice(toolChoice: unknown): unknown {
  if (typeof toolChoice === 'string') {
    const normalized = toolChoice.trim().toLowerCase();
    if (normalized === 'auto' || normalized === 'none' || normalized === 'required') {
      return normalized;
    }
    if (normalized === 'any') return 'required';
    return undefined;
  }

  if (!isPlainRecord(toolChoice)) return undefined;

  if (
    toolChoice.type === 'function' &&
    isPlainRecord(toolChoice.function) &&
    typeof toolChoice.function.name === 'string'
  ) {
    const name = toolChoice.function.name.trim();
    if (name) return { type: 'function', function: { name } };
  }

  if (toolChoice.type === 'auto') return 'auto';
  if (toolChoice.type === 'none') return 'none';
  if (toolChoice.type === 'any') return 'required';
  if (toolChoice.type === 'tool' && typeof toolChoice.name === 'string') {
    const name = toolChoice.name.trim();
    if (name) return { type: 'function', function: { name } };
  }

  if ('auto' in toolChoice && isPlainRecord(toolChoice.auto)) return 'auto';
  if ('any' in toolChoice && isPlainRecord(toolChoice.any)) return 'required';
  if (isPlainRecord(toolChoice.tool) && typeof toolChoice.tool.name === 'string') {
    const name = toolChoice.tool.name.trim();
    if (name) return { type: 'function', function: { name } };
  }

  return undefined;
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toImageUrl(block: ImageContentBlock): string | undefined {
  if (block.url && isHttpUrl(block.url)) return block.url;
  if (block.data) {
    const mediaType = block.mediaType ?? 'image/png';
    return `data:${mediaType};base64,${block.data}`;
  }
  if (block.blobRef) {
    throw new Error(
      `Cannot export unresolved image blobRef "${block.blobRef}" to openai-sft-jsonl; pass inlineMedia: true when extracting model calls.`,
    );
  }
  if (block.url) {
    throw new Error(
      `OpenAI SFT export requires base64 data or an http(s):// URL for image blocks, got "${block.url}". Pass inlineMedia: true when extracting model calls if media is stored as a blob.`,
    );
  }
  return undefined;
}

function toDocumentDataUri(block: DocumentContentBlock): string | undefined {
  if (block.data) {
    const mediaType = block.mediaType ?? 'application/pdf';
    return `data:${mediaType};base64,${block.data}`;
  }
  if (block.blobRef) {
    throw new Error(
      `Cannot export unresolved document blobRef "${block.blobRef}" to openai-sft-jsonl; pass inlineMedia: true when extracting model calls.`,
    );
  }
  if (block.url && isHttpUrl(block.url)) return block.url;
  return undefined;
}

function cloneLabels(labels: TraceLabels): TraceLabels {
  const copy: TraceLabels = {};
  for (const [key, value] of Object.entries(labels)) {
    copy[key] = Array.isArray(value) ? [...value] : value;
  }
  return copy;
}

function incrementBucket(
  byLabel: Record<string, Record<string, number>>,
  group: string,
  value: string,
): void {
  let counts = byLabel[group];
  if (!counts) {
    counts = {};
    byLabel[group] = counts;
  }
  counts[value] = (counts[value] ?? 0) + 1;
}

function isNonNull<T>(value: T | null): value is T {
  return value !== null;
}
