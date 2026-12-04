import { createHash } from 'node:crypto';
import { buildRunPath, inferAgentFromRuns } from './agent-context.js';
import { isPlainObject } from './annotation-merge.js';
import { effectiveRunLabels } from './labels.js';
import { readLangChainModelParams, readLlmOutput } from './llm-output.js';
import {
  extractBlobHashFromRef,
  hashBase64Media,
  hashCanonicalPayload,
  isEscapedPayloadObject,
  isValidTraceBlobRef,
} from './payload-blobs.js';
import { isTruncatedPayload } from './payload-policy.js';
import type {
  PayloadStoreAdapter,
  TraceAgentRef,
  TraceAnnotation,
  TraceError,
  TraceLabels,
  TraceMetadata,
  TraceRecord,
  TraceRun,
  TraceStatus,
  TruncatedPayloadFlags,
} from './types.js';

export type TextContentBlock = {
  type: 'text';
  text: string;
};

export type ThinkingContentBlock = {
  type: 'thinking';
  thinking: string;
  signature?: string;
};

export type ImageContentBlock = {
  type: 'image';
  mediaType?: string;
  data?: string;
  blobRef?: string;
  url?: string;
};

export type DocumentContentBlock = {
  type: 'document';
  mediaType?: string;
  name?: string;
  data?: string;
  blobRef?: string;
  url?: string;
};

export type ToolUseContentBlock = {
  type: 'tool_use';
  id?: string;
  name: string;
  args: unknown;
};

export type ToolResultContentBlock = {
  type: 'tool_result';
  toolCallId?: string;
  content: string | ContentBlock[];
  isError?: boolean;
};

export type ContentBlock =
  | TextContentBlock
  | ThinkingContentBlock
  | ImageContentBlock
  | DocumentContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock;

export type NeutralToolCall = {
  id?: string;
  name: string;
  args: unknown;
};

export type NeutralMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type NeutralMessage = {
  role: NeutralMessageRole;
  name?: string;
  content: ContentBlock[];
  toolCalls?: NeutralToolCall[];
  toolCallId?: string;
};

export type NeutralToolSpec = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type JoinedToolResult = {
  toolCallId: string;
  runId: string;
  name: string;
  status: TraceStatus;
  latencyMs?: number;
  output?: unknown;
  error?: TraceError;
  truncated?: TruncatedPayloadFlags;
  pii?: string;
};

export type ModelCallCorrectionOutput = {
  text?: string;
  content?: ContentBlock[];
  toolCalls?: NeutralToolCall[];
  stopReason?: string;
};

export type ModelCallCorrection = {
  outputRef: string;
  author: string;
  createdAt: string;
  note?: string;
  output?: ModelCallCorrectionOutput;
};

export type ModelCallParams = {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  effort?: string;
  thinking?: unknown;
  [key: string]: unknown;
};

export type ModelCallOutput = {
  content: ContentBlock[];
  toolCalls: NeutralToolCall[];
  stopReason?: string;
};

export type ModelCallUsage = {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  reasoning?: number;
};

export type ModelCall = {
  sourceTraceId: string;
  sourceRunId: string;
  runName: string;
  model: string;
  provider: string;
  params: ModelCallParams;
  system: ContentBlock[];
  messages: NeutralMessage[];
  tools: NeutralToolSpec[];
  toolChoice?: unknown;
  output: ModelCallOutput;
  usage: ModelCallUsage;
  systemPromptHash: string;
  inputHash: string;
  truncated: boolean;
  labels: TraceLabels;
  metadata?: TraceMetadata;
  tags?: string[];
  agent?: TraceAgentRef;
  path?: string[];
  correction?: ModelCallCorrection;
  toolResults: JoinedToolResult[];
};

export type ExtractModelCallOptions = {
  includeToolOutputs?: boolean;
  inlineMedia?: boolean;
};

type JsonObject = Record<string, unknown>;

type BlobDescriptor = {
  ref: string;
  kind: 'part' | 'media';
  mediaType?: string;
  name?: string;
  sha256?: string;
};

type ResolvedMediaBlob = {
  $resolvedMediaBlob: true;
  blobRef: string;
  inlined: boolean;
  data?: string;
  mediaType?: string;
  name?: string;
  url?: string;
};

type ExtractedMessage = {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  name?: string;
  content: ContentBlock[];
  toolCalls: NeutralToolCall[];
  toolCallChunks: unknown[];
  toolCallId?: string;
  stopReason?: string;
  isChunk: boolean;
  messageId?: string;
};

const MAX_BLOB_DEPTH = 32;
const CORRECTION_ANNOTATION_KEY = 'correction';

const LANGCHAIN_ROLE_BY_CLASS: Record<string, ExtractedMessage['role']> = {
  HumanMessage: 'user',
  AIMessage: 'assistant',
  SystemMessage: 'system',
  ToolMessage: 'tool',
  FunctionMessage: 'tool',
};

const LANGCHAIN_ROLE_BY_TYPE: Record<string, ExtractedMessage['role']> = {
  human: 'user',
  user: 'user',
  ai: 'assistant',
  assistant: 'assistant',
  system: 'system',
  developer: 'developer',
  tool: 'tool',
  function: 'tool',
};

const IMAGE_FORMAT_MIME: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

const DOCUMENT_FORMAT_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  csv: 'text/csv',
  json: 'application/json',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/**
 * Extracts a provider-neutral {@link ModelCall} record from a single `llm` or `chat_model` run in
 * a trace, resolving content-addressed payload parts, normalizing messages/tools/params/usage,
 * merging trace & run labels, loading any human correction, and joining tool-call results.
 */
export async function extractModelCall(
  record: TraceRecord,
  runId: string,
  payloadStore: Pick<PayloadStoreAdapter, 'getJson'>,
  options: ExtractModelCallOptions = {},
): Promise<ModelCall> {
  const run = record.runs.find((candidate) => candidate.runId === runId);
  if (!run) {
    throw new Error(`Run "${runId}" not found in trace "${record.trace.traceId}"`);
  }
  if (run.type !== 'llm' && run.type !== 'chat_model') {
    throw new Error(`Run "${runId}" has type "${run.type}", expected "llm" or "chat_model"`);
  }

  const inlineMedia = options.inlineMedia === true;
  const includeToolOutputs = options.includeToolOutputs !== false;
  const traceId = record.trace.traceId;
  const blobCache = new Map<string, unknown>();

  const [rawInput, rawOutput] = await Promise.all([
    run.inputRef ? payloadStore.getJson(run.inputRef) : Promise.resolve(undefined),
    run.outputRef ? payloadStore.getJson(run.outputRef) : Promise.resolve(undefined),
  ]);

  const inputTruncated = Boolean(run.truncated?.input || isTruncatedPayload(rawInput));
  const outputTruncated = Boolean(run.truncated?.output || isTruncatedPayload(rawOutput));

  const [resolvedInput, resolvedOutput, resolvedExtra] = await Promise.all([
    inputTruncated
      ? Promise.resolve(undefined)
      : resolveBlobs(rawInput, payloadStore, inlineMedia, blobCache, traceId),
    outputTruncated
      ? Promise.resolve(undefined)
      : resolveBlobs(rawOutput, payloadStore, inlineMedia, blobCache, traceId),
    run.extra
      ? resolveBlobs(run.extra, payloadStore, inlineMedia, blobCache, traceId)
      : Promise.resolve(undefined),
  ]);

  const truncated = Boolean(
    inputTruncated ||
      outputTruncated ||
      isTruncatedPayload(resolvedInput) ||
      isTruncatedPayload(resolvedOutput),
  );

  const extraRecord = asRecord(resolvedExtra);
  const extraParams = asRecord(extraRecord?.extraParams);
  const llmDetails = readLlmOutput(resolvedOutput);
  const langChainModel = readLangChainModelParams(extraParams, run.metadata);

  const model =
    readString(run.model) ??
    llmDetails.model ??
    langChainModel.model ??
    readModelFromExtra(extraParams) ??
    '';
  const provider =
    readString(run.provider) ??
    langChainModel.provider ??
    inferProvider(extraRecord, extraParams, model) ??
    '';

  const params = extractParams(extraParams);
  const { tools, toolChoice } = extractToolsAndChoice(extraParams, resolvedInput);
  const { system, messages } = extractInputMessages(resolvedInput, extraParams);
  const output = extractOutput(resolvedOutput);

  const tokens = run.tokens ?? llmDetails.tokens;
  const usage: ModelCallUsage = {
    input: tokens?.input ?? 0,
    output: tokens?.output ?? 0,
    ...(tokens?.cached !== undefined ? { cached: tokens.cached } : {}),
    ...(tokens?.cacheCreation !== undefined ? { cacheWrite: tokens.cacheCreation } : {}),
    ...(tokens?.reasoning !== undefined ? { reasoning: tokens.reasoning } : {}),
  };

  const systemPromptHash = system.length === 0 ? '' : sha256Hex(canonicalJson(system));
  const inputHash = sha256Hex(canonicalJson({ system, messages, tools }));

  const labels = effectiveRunLabels(record.trace.annotation, run.annotation);
  const correction = await loadCorrection(
    run.annotation,
    payloadStore,
    inlineMedia,
    blobCache,
    traceId,
  );
  const toolResults = await joinToolResults(
    record.trace.annotation,
    record.runs,
    output.toolCalls,
    payloadStore,
    includeToolOutputs,
    inlineMedia,
    blobCache,
    traceId,
  );

  const metadata =
    run.metadata && Object.keys(run.metadata).length > 0 ? { ...run.metadata } : undefined;
  const tags = run.tags && run.tags.length > 0 ? [...run.tags] : undefined;
  const agent = run.agent
    ? { name: run.agent.name, runId: run.agent.runId }
    : inferAgentFromRuns(record.runs, run);
  const path = buildRunPath(record.runs, run);

  return {
    sourceTraceId: record.trace.traceId,
    sourceRunId: run.runId,
    runName: run.name,
    model,
    provider,
    params,
    system,
    messages,
    tools,
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    output,
    usage,
    systemPromptHash,
    inputHash,
    truncated,
    labels,
    ...(metadata !== undefined ? { metadata } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(correction !== undefined ? { correction } : {}),
    toolResults,
  };
}

// ---------------------------------------------------------------------------
// Blob resolution
// ---------------------------------------------------------------------------

function readBlobDescriptor(value: unknown): BlobDescriptor | null {
  if (!isPlainObject(value) || !('$m4trixBlob' in value)) return null;
  const kind = value.kind;
  if (kind !== 'part' && kind !== 'media') return null;

  const ref = readString(value.$m4trixBlob) ?? readString(value.ref);
  if (!ref) return null;

  const mediaType =
    readString(value.mediaType) ?? readString(value.mimeType) ?? readString(value.media_type);
  const name = readString(value.name) ?? readString(value.filename);
  const sha256 = readString(value.sha256);

  return {
    ref,
    kind,
    ...(mediaType ? { mediaType } : {}),
    ...(name ? { name } : {}),
    ...(sha256 ? { sha256 } : {}),
  };
}

function isResolvedMediaBlob(value: unknown): value is ResolvedMediaBlob {
  return isPlainObject(value) && value.$resolvedMediaBlob === true;
}

async function resolveBlobs(
  value: unknown,
  payloadStore: Pick<PayloadStoreAdapter, 'getJson'>,
  inlineMedia: boolean,
  cache: Map<string, unknown>,
  traceId: string,
  depth = 0,
  activeRefs: ReadonlySet<string> = new Set(),
): Promise<unknown> {
  if (depth > MAX_BLOB_DEPTH || value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return Promise.all(
      value.map((item) =>
        resolveBlobs(item, payloadStore, inlineMedia, cache, traceId, depth + 1, activeRefs),
      ),
    );
  }

  if (isEscapedPayloadObject(value)) {
    const entries = await Promise.all(
      Object.entries(value.$m4trixEscaped).map(async ([k, v]) => [
        k,
        await resolveBlobs(v, payloadStore, inlineMedia, cache, traceId, depth + 1, activeRefs),
      ]),
    );
    return Object.fromEntries(entries);
  }

  const blob = readBlobDescriptor(value);
  if (blob) {
    if (!isValidTraceBlobRef(blob.ref, traceId)) {
      throw new Error(`Refusing to resolve blob ref "${blob.ref}" outside trace "${traceId}"`);
    }
    const expectedHash = extractBlobHashFromRef(blob.ref);
    if (blob.sha256 && expectedHash && blob.sha256 !== expectedHash) {
      throw new Error(
        `Blob ref "${blob.ref}" sha256 mismatch: expected "${expectedHash}", got "${blob.sha256}"`,
      );
    }

    if (blob.kind === 'part') {
      if (activeRefs.has(blob.ref)) return value;
      const loaded = await fetchCachedBlob(blob.ref, payloadStore, cache);
      if (expectedHash) {
        const actualHash = hashCanonicalPayload(loaded);
        if (actualHash !== expectedHash) {
          throw new Error(
            `Part blob "${blob.ref}" content hash mismatch: expected "${expectedHash}", got "${actualHash}"`,
          );
        }
      }
      const nextActive = new Set(activeRefs);
      nextActive.add(blob.ref);
      return resolveBlobs(loaded, payloadStore, inlineMedia, cache, traceId, depth + 1, nextActive);
    }

    if (!inlineMedia) {
      const unresolved: ResolvedMediaBlob = {
        $resolvedMediaBlob: true,
        blobRef: blob.ref,
        inlined: false,
        ...(blob.mediaType ? { mediaType: blob.mediaType } : {}),
        ...(blob.name ? { name: blob.name } : {}),
      };
      return unresolved;
    }

    const loaded = await fetchCachedBlob(blob.ref, payloadStore, cache);
    const inlined = buildInlinedMediaBlob(blob, loaded);
    if (expectedHash) {
      if (
        isPlainObject(loaded) &&
        typeof loaded.sha256 === 'string' &&
        loaded.sha256 !== expectedHash
      ) {
        throw new Error(
          `Media blob "${blob.ref}" sha256 mismatch: expected "${expectedHash}", got "${loaded.sha256}"`,
        );
      }
      if (!inlined.data) {
        throw new Error(`Media blob "${blob.ref}" is missing base64 data for SHA-256 verification`);
      }
      const actualHash = hashBase64Media(inlined.data);
      if (actualHash !== expectedHash) {
        throw new Error(
          `Media blob "${blob.ref}" content hash mismatch: expected "${expectedHash}", got "${actualHash}"`,
        );
      }
    }
    return inlined;
  }

  const entries = await Promise.all(
    Object.entries(value).map(async ([k, v]) => [
      k,
      await resolveBlobs(v, payloadStore, inlineMedia, cache, traceId, depth + 1, activeRefs),
    ]),
  );
  return Object.fromEntries(entries);
}

async function fetchCachedBlob(
  ref: string,
  payloadStore: Pick<PayloadStoreAdapter, 'getJson'>,
  cache: Map<string, unknown>,
): Promise<unknown> {
  if (cache.has(ref)) return cache.get(ref);
  const loaded = await payloadStore.getJson(ref);
  cache.set(ref, loaded);
  return loaded;
}

function buildInlinedMediaBlob(blob: BlobDescriptor, loaded: unknown): ResolvedMediaBlob {
  let data: string | undefined;
  let mediaType = blob.mediaType;
  let name = blob.name;
  let url: string | undefined;

  if (typeof loaded === 'string') {
    const parsedUri = parseDataUri(loaded);
    if (parsedUri) {
      data = parsedUri.data;
      mediaType ??= parsedUri.mediaType;
    } else {
      data = loaded;
    }
  } else if (isPlainObject(loaded)) {
    const rawData =
      (typeof loaded.data === 'string' && loaded.data.length > 0 ? loaded.data : undefined) ??
      (typeof loaded.base64 === 'string' && loaded.base64.length > 0 ? loaded.base64 : undefined) ??
      readBytesAsBase64(loaded.bytes);
    if (rawData) {
      const parsedUri = parseDataUri(rawData);
      if (parsedUri) {
        data = parsedUri.data;
        mediaType ??= parsedUri.mediaType;
      } else {
        data = rawData;
      }
    }
    mediaType ??=
      readString(loaded.mediaType) ?? readString(loaded.mimeType) ?? readString(loaded.media_type);
    name ??= readString(loaded.name) ?? readString(loaded.filename);
    url = readString(loaded.url);
  }

  return {
    $resolvedMediaBlob: true,
    blobRef: blob.ref,
    inlined: true,
    ...(data !== undefined ? { data } : {}),
    ...(mediaType !== undefined ? { mediaType } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

// ---------------------------------------------------------------------------
// Params, model, provider
// ---------------------------------------------------------------------------

function readModelFromExtra(extraParams: JsonObject | undefined): string | undefined {
  if (!extraParams) return undefined;
  const inv = asRecord(extraParams.invocation_params);
  const opts = asRecord(extraParams.options);
  return (
    readString(inv?.modelId) ??
    readString(inv?.model_id) ??
    readString(extraParams.model) ??
    readString(extraParams.modelId) ??
    readString(opts?.model)
  );
}

function inferProvider(
  extraRecord: JsonObject | undefined,
  extraParams: JsonObject | undefined,
  model: string,
): string | undefined {
  const serialized = asRecord(extraRecord?.serialized);
  if (serialized && Array.isArray(serialized.id)) {
    const idParts = serialized.id
      .filter((p): p is string => typeof p === 'string')
      .map((p) => p.toLowerCase());
    const joined = idParts.join('.');
    if (joined.includes('bedrock')) return 'bedrock';
    if (joined.includes('anthropic')) return 'anthropic';
    if (joined.includes('openai')) return 'openai';
    if (joined.includes('google') || joined.includes('vertex') || joined.includes('gemini')) {
      return 'google';
    }
  }
  const inv = asRecord(extraParams?.invocation_params);
  if (inv?.inferenceConfig || inv?.toolConfig || inv?.additionalModelRequestFields) {
    return 'bedrock';
  }
  const lc = model.toLowerCase();
  if (lc.startsWith('anthropic.') || lc.includes('.anthropic.') || lc.includes('amazon.')) {
    return 'bedrock';
  }
  if (lc.startsWith('claude')) return 'anthropic';
  if (lc.startsWith('gpt-') || lc.startsWith('o1') || lc.startsWith('o3') || lc.startsWith('o4')) {
    return 'openai';
  }
  return undefined;
}

const KNOWN_ADDITIONAL_FIELD_KEYS = new Set([
  'thinking',
  'effort',
  'reasoning_effort',
  'reasoningEffort',
  'top_k',
  'topK',
  'output_config',
]);

function extractParams(extraParams: JsonObject | undefined): ModelCallParams {
  if (!extraParams) return {};
  const inv = asRecord(extraParams.invocation_params);
  const opts = asRecord(extraParams.options);
  const inferenceConfig = asRecord(inv?.inferenceConfig) ?? asRecord(extraParams.inferenceConfig);
  const additional =
    asRecord(inv?.additionalModelRequestFields) ??
    asRecord(extraParams.additionalModelRequestFields);
  const outputConfig = asRecord(additional?.output_config);
  const reasoningObj = asRecord(inv?.reasoning) ?? asRecord(opts?.reasoning);

  const params: ModelCallParams = {};

  const maxTokens =
    readNumber(inferenceConfig?.maxTokens) ??
    readNumber(inv?.maxTokens) ??
    readNumber(inv?.max_tokens) ??
    readNumber(inv?.max_completion_tokens) ??
    readNumber(inv?.max_output_tokens) ??
    readNumber(opts?.maxTokens) ??
    readNumber(opts?.max_tokens) ??
    readNumber(extraParams.maxTokens) ??
    readNumber(extraParams.max_tokens);
  if (maxTokens !== undefined) params.maxTokens = maxTokens;

  const temperature =
    readNumber(inferenceConfig?.temperature) ??
    readNumber(inv?.temperature) ??
    readNumber(opts?.temperature) ??
    readNumber(extraParams.temperature);
  if (temperature !== undefined) params.temperature = temperature;

  const topP =
    readNumber(inferenceConfig?.topP) ??
    readNumber(inv?.topP) ??
    readNumber(inv?.top_p) ??
    readNumber(opts?.topP) ??
    readNumber(opts?.top_p) ??
    readNumber(extraParams.topP) ??
    readNumber(extraParams.top_p);
  if (topP !== undefined) params.topP = topP;

  const topK =
    readNumber(additional?.topK) ??
    readNumber(additional?.top_k) ??
    readNumber(inv?.topK) ??
    readNumber(inv?.top_k) ??
    readNumber(opts?.topK) ??
    readNumber(opts?.top_k);
  if (topK !== undefined) params.topK = topK;

  const stopSequences = readStopSequences(
    inferenceConfig?.stopSequences ??
      inv?.stopSequences ??
      inv?.stop_sequences ??
      inv?.stop ??
      opts?.stopSequences ??
      opts?.stop_sequences ??
      opts?.stop,
  );
  if (stopSequences !== undefined) params.stopSequences = stopSequences;

  const thinking = additional?.thinking ?? inv?.thinking ?? opts?.thinking;
  if (thinking !== undefined) params.thinking = thinking;

  const effort =
    readString(additional?.effort) ??
    readString(outputConfig?.effort) ??
    readString(additional?.reasoning_effort) ??
    readString(additional?.reasoningEffort) ??
    readString(inv?.effort) ??
    readString(inv?.reasoning_effort) ??
    readString(inv?.reasoningEffort) ??
    readString(reasoningObj?.effort) ??
    readString(opts?.effort) ??
    readString(opts?.reasoning_effort) ??
    readString(opts?.reasoningEffort);
  if (effort !== undefined) params.effort = effort;

  const seed = readNumber(inv?.seed) ?? readNumber(opts?.seed);
  if (seed !== undefined) params.seed = seed;

  const frequencyPenalty =
    readNumber(inv?.frequency_penalty) ??
    readNumber(inv?.frequencyPenalty) ??
    readNumber(opts?.frequency_penalty) ??
    readNumber(opts?.frequencyPenalty);
  if (frequencyPenalty !== undefined) params.frequencyPenalty = frequencyPenalty;

  const presencePenalty =
    readNumber(inv?.presence_penalty) ??
    readNumber(inv?.presencePenalty) ??
    readNumber(opts?.presence_penalty) ??
    readNumber(opts?.presencePenalty);
  if (presencePenalty !== undefined) params.presencePenalty = presencePenalty;

  const responseFormat =
    inv?.response_format ?? inv?.responseFormat ?? opts?.response_format ?? opts?.responseFormat;
  if (responseFormat !== undefined) params.responseFormat = responseFormat;

  if (additional) {
    for (const [key, val] of Object.entries(additional)) {
      if (KNOWN_ADDITIONAL_FIELD_KEYS.has(key) || val === undefined) continue;
      if (!(key in params)) params[key] = val;
    }
  }

  return params;
}

function readStopSequences(value: unknown): string[] | undefined {
  if (typeof value === 'string' && value.length > 0) return [value];
  if (Array.isArray(value)) {
    const items = value.filter((item): item is string => typeof item === 'string');
    if (items.length > 0) return items;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Tools & toolChoice extraction
// ---------------------------------------------------------------------------

function extractToolsAndChoice(
  extraParams: JsonObject | undefined,
  rawInput: unknown,
): { tools: NeutralToolSpec[]; toolChoice?: unknown } {
  const inv = asRecord(extraParams?.invocation_params);
  const opts = asRecord(extraParams?.options);
  const inputRec = asRecord(rawInput);

  const invToolConfig = asRecord(inv?.toolConfig);
  const extraToolConfig = asRecord(extraParams?.toolConfig);
  const inputToolConfig = asRecord(inputRec?.toolConfig);

  const toolSources: unknown[] = [
    invToolConfig?.tools,
    inv?.tools,
    opts?.tools,
    extraToolConfig?.tools,
    extraParams?.tools,
    inputToolConfig?.tools,
    inputRec?.tools,
  ];

  const byName = new Map<string, NeutralToolSpec>();
  for (const source of toolSources) {
    if (!Array.isArray(source)) continue;
    for (const item of source) {
      const spec = normalizeToolSpec(item);
      if (!spec) continue;
      const existing = byName.get(spec.name);
      if (!existing) {
        byName.set(spec.name, spec);
      } else {
        if (!existing.description && spec.description) {
          existing.description = spec.description;
        }
        if (!existing.inputSchema && spec.inputSchema) {
          existing.inputSchema = spec.inputSchema;
        }
      }
    }
  }

  const toolChoice =
    invToolConfig?.toolChoice ??
    inv?.tool_choice ??
    inv?.toolChoice ??
    opts?.tool_choice ??
    opts?.toolChoice ??
    extraToolConfig?.toolChoice ??
    extraParams?.tool_choice ??
    extraParams?.toolChoice ??
    inputToolConfig?.toolChoice ??
    inputRec?.tool_choice ??
    inputRec?.toolChoice;

  return {
    tools: Array.from(byName.values()),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
  };
}

function normalizeToolSpec(raw: unknown): NeutralToolSpec | null {
  if (!isPlainObject(raw)) return null;

  // Skip Bedrock cachePoint entries inside toolConfig.tools.
  if ('cachePoint' in raw && !('toolSpec' in raw) && !('name' in raw)) return null;

  // Bedrock Converse: { toolSpec: { name, description, inputSchema: { json } } }
  if (isPlainObject(raw.toolSpec)) {
    const spec = raw.toolSpec;
    const name = readString(spec.name);
    if (!name) return null;
    const description = readString(spec.description);
    const rawSchema = asRecord(spec.inputSchema);
    const inputSchema = asRecord(rawSchema?.json) ?? rawSchema;
    return {
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    };
  }

  // OpenAI: { type: 'function', function: { name, description, parameters } }
  if (isPlainObject(raw.function)) {
    const fn = raw.function;
    const name = readString(fn.name);
    if (!name) return null;
    const description = readString(fn.description);
    const inputSchema = asRecord(fn.parameters) ?? asRecord(fn.inputSchema);
    return {
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    };
  }

  // Anthropic / OpenAI Responses / Neutral: { name, description?, input_schema? | inputSchema? | parameters? | schema? }
  const name = readString(raw.name);
  if (!name) return null;
  const description = readString(raw.description);
  const inputSchema =
    asRecord(raw.input_schema) ??
    asRecord(raw.inputSchema) ??
    asRecord(raw.parameters) ??
    asRecord(raw.schema);
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
  };
}

// ---------------------------------------------------------------------------
// Message & content block normalization
// ---------------------------------------------------------------------------

function extractInputMessages(
  rawInput: unknown,
  extraParams: JsonObject | undefined,
): { system: ContentBlock[]; messages: NeutralMessage[] } {
  const system: ContentBlock[] = [];
  const rawList: unknown[] = [];

  if (typeof rawInput === 'string') {
    if (rawInput.length > 0) {
      rawList.push({ role: 'user', content: rawInput });
    }
  } else if (Array.isArray(rawInput)) {
    if (rawInput.length > 0 && rawInput.every((item) => typeof item === 'string')) {
      // LangChain LLM prompts: string[]
      for (const prompt of rawInput) {
        rawList.push({ role: 'user', content: prompt });
      }
    } else if (rawInput.length > 0 && rawInput.every((item) => Array.isArray(item))) {
      // LangChain chat_model BaseMessage[][]
      for (const batch of rawInput) {
        if (Array.isArray(batch)) rawList.push(...batch);
      }
    } else {
      rawList.push(...rawInput);
    }
  } else if (isPlainObject(rawInput)) {
    if ('system' in rawInput && rawInput.system !== undefined) {
      const sysBlocks = normalizeContentBlocks(rawInput.system, false);
      system.push(...sysBlocks);
    }
    if (Array.isArray(rawInput.messages)) {
      if (rawInput.messages.length > 0 && rawInput.messages.every((m) => Array.isArray(m))) {
        for (const batch of rawInput.messages) {
          if (Array.isArray(batch)) rawList.push(...batch);
        }
      } else {
        rawList.push(...rawInput.messages);
      }
    } else if (Array.isArray(rawInput.prompts)) {
      for (const prompt of rawInput.prompts) {
        if (typeof prompt === 'string') rawList.push({ role: 'user', content: prompt });
      }
    } else if (typeof rawInput.prompt === 'string') {
      rawList.push({ role: 'user', content: rawInput.prompt });
    } else if (Array.isArray(rawInput.input)) {
      rawList.push(...rawInput.input);
    } else if (typeof rawInput.input === 'string') {
      rawList.push({ role: 'user', content: rawInput.input });
    } else if (parseSingleMessage(rawInput)) {
      rawList.push(rawInput);
    }
  }

  // Fallback for Bedrock/Anthropic system stored in invocation_params.system when absent from input.
  if (system.length === 0) {
    const inv = asRecord(extraParams?.invocation_params);
    if (inv && inv.system !== undefined) {
      system.push(...normalizeContentBlocks(inv.system, false));
    }
  }

  const parsed = rawList
    .map(parseSingleMessage)
    .filter((msg): msg is ExtractedMessage => msg !== null);
  const merged = mergeConsecutiveChunkMessages(parsed);

  const messages: NeutralMessage[] = [];
  for (const msg of merged) {
    if (msg.role === 'system' || msg.role === 'developer') {
      system.push(...msg.content);
      continue;
    }
    messages.push(toNeutralMessage(msg));
  }

  return { system, messages };
}

function toNeutralMessage(msg: ExtractedMessage): NeutralMessage {
  const role: NeutralMessageRole = msg.role === 'developer' ? 'system' : msg.role;
  return {
    role,
    ...(msg.name ? { name: msg.name } : {}),
    content: msg.content,
    ...(msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
  };
}

function parseSingleMessage(value: unknown): ExtractedMessage | null {
  if (!isPlainObject(value)) return null;

  // LangChain serialized constructor: { lc: 1, type: 'constructor', id: [...], kwargs: { ... } }
  if (
    value.lc === 1 &&
    value.type === 'constructor' &&
    Array.isArray(value.id) &&
    isPlainObject(value.kwargs)
  ) {
    const rawClass = String(value.id[value.id.length - 1] ?? '');
    const isChunk = rawClass.endsWith('Chunk');
    const baseClass = isChunk ? rawClass.slice(0, -'Chunk'.length) : rawClass;
    if (!baseClass.endsWith('Message')) return null;

    const role =
      LANGCHAIN_ROLE_BY_CLASS[baseClass] ??
      normalizeRole(readString(value.kwargs.role) ?? readString(value.kwargs.type));
    if (!role) return null;
    return parseMessageFields(role, value.kwargs, isChunk);
  }

  // OpenAI / Anthropic / Bedrock: { role, content | tool_calls }
  if (
    typeof value.role === 'string' &&
    ('content' in value || 'tool_calls' in value || 'toolCalls' in value)
  ) {
    const role = normalizeRole(value.role);
    if (!role) return null;
    return parseMessageFields(role, value, false);
  }

  // LangChain dict message: { type: 'human' | 'ai' | ..., content }
  if (typeof value.type === 'string' && LANGCHAIN_ROLE_BY_TYPE[value.type] && 'content' in value) {
    return parseMessageFields(LANGCHAIN_ROLE_BY_TYPE[value.type], value, false);
  }

  return null;
}

function normalizeRole(raw: string | undefined): ExtractedMessage['role'] | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'system') return 'system';
  if (lower === 'developer') return 'developer';
  if (lower === 'user' || lower === 'human') return 'user';
  if (lower === 'assistant' || lower === 'ai') return 'assistant';
  if (lower === 'tool' || lower === 'function') return 'tool';
  return null;
}

function parseMessageFields(
  role: ExtractedMessage['role'],
  fields: JsonObject,
  isChunk: boolean,
): ExtractedMessage {
  const content = normalizeContentBlocks(fields.content, isChunk);
  const additional = asRecord(fields.additional_kwargs);
  const responseMetadata = asRecord(fields.response_metadata);

  const contentToolCalls: NeutralToolCall[] = [];
  let firstToolResultId: string | undefined;
  for (const block of content) {
    if (block.type === 'tool_use') {
      contentToolCalls.push({
        ...(block.id ? { id: block.id } : {}),
        name: block.name,
        args: block.args,
      });
    } else if (block.type === 'tool_result' && !firstToolResultId && block.toolCallId) {
      firstToolResultId = block.toolCallId;
    }
  }

  const explicitToolCalls = [
    ...normalizeToolCallArray(fields.tool_calls),
    ...normalizeToolCallArray(fields.toolCalls),
    ...(Array.isArray(fields.tool_calls) && fields.tool_calls.length > 0
      ? []
      : normalizeToolCallArray(additional?.tool_calls)),
  ];

  const toolCallChunks =
    explicitToolCalls.length === 0 && Array.isArray(fields.tool_call_chunks)
      ? fields.tool_call_chunks
      : [];

  const toolCalls = deduplicateToolCalls([...contentToolCalls, ...explicitToolCalls]);

  const toolCallId =
    readString(fields.tool_call_id) ??
    readString(fields.toolCallId) ??
    (role === 'tool' ? firstToolResultId : undefined);

  const name = readString(fields.name);
  const messageId = readString(fields.id);
  const stopReason = readStopReason(responseMetadata) ?? readStopReason(fields);

  return {
    role,
    ...(name ? { name } : {}),
    content,
    toolCalls,
    toolCallChunks,
    ...(toolCallId ? { toolCallId } : {}),
    ...(stopReason ? { stopReason } : {}),
    isChunk,
    ...(messageId ? { messageId } : {}),
  };
}

function mergeConsecutiveChunkMessages(messages: ExtractedMessage[]): ExtractedMessage[] {
  const result: ExtractedMessage[] = [];
  for (const msg of messages) {
    const prev = result[result.length - 1];
    if (
      prev?.isChunk &&
      msg.isChunk &&
      prev.role === msg.role &&
      (!prev.messageId || !msg.messageId || prev.messageId === msg.messageId)
    ) {
      prev.content = coalesceChunkBlocks([...prev.content, ...msg.content]);
      prev.toolCalls = deduplicateToolCalls([...prev.toolCalls, ...msg.toolCalls]);
      prev.toolCallChunks.push(...msg.toolCallChunks);
      if (msg.stopReason) prev.stopReason = msg.stopReason;
      if (!prev.name && msg.name) prev.name = msg.name;
      if (!prev.toolCallId && msg.toolCallId) prev.toolCallId = msg.toolCallId;
      if (!prev.messageId && msg.messageId) prev.messageId = msg.messageId;
    } else {
      result.push({
        ...msg,
        content: msg.isChunk ? coalesceChunkBlocks(msg.content) : msg.content,
        toolCallChunks: [...msg.toolCallChunks],
      });
    }
  }

  for (const entry of result) {
    if (entry.toolCallChunks.length > 0) {
      const assembled = assembleToolCallChunks(entry.toolCallChunks);
      entry.toolCalls = deduplicateToolCalls([...entry.toolCalls, ...assembled]);
      entry.toolCallChunks = [];
    }
  }

  return result;
}

function coalesceChunkBlocks(blocks: ContentBlock[]): ContentBlock[] {
  const merged: ContentBlock[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text.length === 0) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === 'text' && block.type === 'text') {
      merged[merged.length - 1] = { type: 'text', text: prev.text + block.text };
    } else if (prev && prev.type === 'thinking' && block.type === 'thinking') {
      const signature = block.signature ?? prev.signature;
      merged[merged.length - 1] = {
        type: 'thinking',
        thinking: prev.thinking + block.thinking,
        ...(signature ? { signature } : {}),
      };
    } else {
      merged.push(block);
    }
  }
  return merged;
}

function normalizeContentBlocks(content: unknown, isChunk: boolean): ContentBlock[] {
  if (content === undefined || content === null) return [];
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : [];
  }

  if (isResolvedMediaBlob(content)) {
    const block = mediaBlobToContentBlock(content);
    return block ? [block] : [];
  }

  if (!Array.isArray(content)) {
    if (isPlainObject(content)) {
      const single = normalizeSingleContentBlock(content);
      return single ? [single] : [];
    }
    return [{ type: 'text', text: String(content) }];
  }

  const blocks: ContentBlock[] = [];
  // Track partial tool_use streaming blocks (Bedrock/Anthropic input_json_delta).
  const partialToolArgs = new Map<number, string>();

  for (const rawPart of content) {
    if (typeof rawPart === 'string') {
      if (rawPart.length > 0) blocks.push({ type: 'text', text: rawPart });
      continue;
    }
    if (!isPlainObject(rawPart)) continue;

    // Handle streaming input_json_delta attached to the most recent tool_use block.
    if (rawPart.type === 'input_json_delta' && typeof rawPart.input === 'string') {
      const lastIndex = findLastToolUseIndex(blocks);
      if (lastIndex >= 0) {
        const current = partialToolArgs.get(lastIndex) ?? '';
        partialToolArgs.set(lastIndex, current + rawPart.input);
      }
      continue;
    }

    const normalized = normalizeSingleContentBlock(rawPart);
    if (!normalized) continue;

    if (
      isChunk &&
      normalized.type === 'tool_use' &&
      typeof rawPart.input === 'string' &&
      blocks.length > 0
    ) {
      const last = blocks[blocks.length - 1];
      if (
        last.type === 'tool_use' &&
        ((normalized.id && last.id === normalized.id) || (!normalized.id && !normalized.name))
      ) {
        const idx = blocks.length - 1;
        const prevStr =
          partialToolArgs.get(idx) ?? (typeof last.args === 'string' ? last.args : '');
        partialToolArgs.set(idx, prevStr + rawPart.input);
        continue;
      }
    }

    blocks.push(normalized);
  }

  // Finalize any accumulated partial JSON args on tool_use blocks.
  for (const [idx, rawJson] of partialToolArgs.entries()) {
    const block = blocks[idx];
    if (block && block.type === 'tool_use') {
      blocks[idx] = { ...block, args: parseJsonIfString(rawJson) };
    }
  }

  return isChunk ? coalesceChunkBlocks(blocks) : blocks;
}

function findLastToolUseIndex(blocks: ContentBlock[]): number {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i].type === 'tool_use') return i;
  }
  return -1;
}

function normalizeSingleContentBlock(part: JsonObject): ContentBlock | null {
  // Drop Bedrock cachePoint & LangChain/Anthropic cache_point blocks.
  if (
    part.type === 'cache_point' ||
    part.type === 'cachePoint' ||
    ('cachePoint' in part &&
      Object.keys(part).length <= 2 &&
      !('text' in part) &&
      !('type' in part))
  ) {
    return null;
  }

  if (isResolvedMediaBlob(part)) {
    return mediaBlobToContentBlock(part);
  }

  // Bedrock Converse blocks (keyed without a `type` discriminator).
  if (typeof part.type !== 'string') {
    if (typeof part.text === 'string') {
      return part.text.length > 0 ? { type: 'text', text: part.text } : null;
    }
    if (isPlainObject(part.toolUse)) {
      return normalizeBedrockToolUse(part.toolUse);
    }
    if (isPlainObject(part.toolResult)) {
      return normalizeBedrockToolResult(part.toolResult);
    }
    if (isPlainObject(part.image)) {
      return normalizeBedrockImage(part.image);
    }
    if (isPlainObject(part.document)) {
      return normalizeBedrockDocument(part.document);
    }
    if (isPlainObject(part.reasoningContent)) {
      return normalizeBedrockReasoning(part.reasoningContent);
    }
    if ('json' in part) {
      return { type: 'text', text: JSON.stringify(part.json) };
    }
    return null;
  }

  switch (part.type) {
    case 'text':
    case 'input_text':
    case 'output_text': {
      const text = typeof part.text === 'string' ? part.text : '';
      return text.length > 0 ? { type: 'text', text } : null;
    }

    case 'thinking':
    case 'reasoning':
    case 'reasoning_content': {
      if (isPlainObject(part.reasoningText)) {
        const text = typeof part.reasoningText.text === 'string' ? part.reasoningText.text : '';
        const signature = readString(part.reasoningText.signature);
        if (!text && !signature) return null;
        return {
          type: 'thinking',
          thinking: text,
          ...(signature ? { signature } : {}),
        };
      }
      const thinking =
        typeof part.thinking === 'string'
          ? part.thinking
          : typeof part.reasoning === 'string'
            ? part.reasoning
            : typeof part.text === 'string'
              ? part.text
              : '';
      const signature = readString(part.signature);
      if (!thinking && !signature) return null;
      return {
        type: 'thinking',
        thinking,
        ...(signature ? { signature } : {}),
      };
    }

    case 'image':
      return normalizeImageBlock(part);

    case 'image_url':
    case 'input_image':
      return normalizeOpenAiImageBlock(part);

    case 'document':
    case 'file':
      return normalizeDocumentBlock(part);

    case 'tool_use': {
      const name = readString(part.name) ?? '';
      const id = readString(part.id) ?? readString(part.toolUseId);
      const rawArgs = 'args' in part ? part.args : part.input;
      return {
        type: 'tool_use',
        ...(id ? { id } : {}),
        name,
        args: parseJsonIfString(rawArgs),
      };
    }

    case 'tool_result': {
      const toolCallId =
        readString(part.toolCallId) ?? readString(part.tool_use_id) ?? readString(part.toolUseId);
      const isError = part.isError === true || part.is_error === true || part.status === 'error';
      const innerContent = normalizeToolResultContent(part.content);
      return {
        type: 'tool_result',
        ...(toolCallId ? { toolCallId } : {}),
        content: innerContent,
        ...(isError ? { isError: true } : {}),
      };
    }

    default:
      return null;
  }
}

function normalizeBedrockToolUse(toolUse: JsonObject): ToolUseContentBlock {
  const id = readString(toolUse.toolUseId) ?? readString(toolUse.id);
  const name = readString(toolUse.name) ?? 'unknown';
  const args = parseJsonIfString(toolUse.input);
  return {
    type: 'tool_use',
    ...(id ? { id } : {}),
    name,
    args,
  };
}

function normalizeBedrockToolResult(toolResult: JsonObject): ToolResultContentBlock {
  const toolCallId = readString(toolResult.toolUseId) ?? readString(toolResult.toolCallId);
  const isError = toolResult.status === 'error';
  const content = normalizeToolResultContent(toolResult.content);
  return {
    type: 'tool_result',
    ...(toolCallId ? { toolCallId } : {}),
    content,
    ...(isError ? { isError: true } : {}),
  };
}

function normalizeBedrockReasoning(reasoningContent: JsonObject): ThinkingContentBlock | null {
  const reasoningText = asRecord(reasoningContent.reasoningText);
  if (!reasoningText) return null;
  const text = typeof reasoningText.text === 'string' ? reasoningText.text : '';
  const signature = readString(reasoningText.signature);
  if (!text && !signature) return null;
  return {
    type: 'thinking',
    thinking: text,
    ...(signature ? { signature } : {}),
  };
}

function normalizeBedrockImage(image: JsonObject): ImageContentBlock {
  const format = readString(image.format)?.toLowerCase();
  const formatMime = format ? (IMAGE_FORMAT_MIME[format] ?? `image/${format}`) : undefined;
  const source = asRecord(image.source);
  const s3Uri = readString(asRecord(source?.s3Location)?.uri);

  if (isResolvedMediaBlob(source?.bytes)) {
    return buildImageFromResolvedBlob(source.bytes, formatMime);
  }
  if (isResolvedMediaBlob(image.source)) {
    return buildImageFromResolvedBlob(image.source, formatMime);
  }

  const data = readBytesAsBase64(source?.bytes);
  return {
    type: 'image',
    ...(formatMime ? { mediaType: formatMime } : {}),
    ...(data ? { data } : {}),
    ...(s3Uri ? { url: s3Uri } : {}),
  };
}

function normalizeBedrockDocument(doc: JsonObject): DocumentContentBlock {
  const format = readString(doc.format)?.toLowerCase();
  const formatMime = format ? (DOCUMENT_FORMAT_MIME[format] ?? `application/${format}`) : undefined;
  const name = readString(doc.name);
  const source = asRecord(doc.source);
  const s3Uri = readString(asRecord(source?.s3Location)?.uri);

  if (isResolvedMediaBlob(source?.bytes)) {
    return buildDocumentFromResolvedBlob(source.bytes, formatMime, name);
  }
  if (isResolvedMediaBlob(doc.source)) {
    return buildDocumentFromResolvedBlob(doc.source, formatMime, name);
  }

  const data =
    readBytesAsBase64(source?.bytes) ??
    (typeof source?.text === 'string' ? source.text : undefined);
  return {
    type: 'document',
    ...(formatMime ? { mediaType: formatMime } : {}),
    ...(name ? { name } : {}),
    ...(data ? { data } : {}),
    ...(s3Uri ? { url: s3Uri } : {}),
  };
}

function normalizeImageBlock(part: JsonObject): ImageContentBlock {
  const explicitMediaType =
    readString(part.mediaType) ?? readString(part.mimeType) ?? readString(part.media_type);
  const explicitBlobRef = readString(part.blobRef);
  const explicitUrl = readString(part.url);

  if (isResolvedMediaBlob(part.data)) {
    return buildImageFromResolvedBlob(part.data, explicitMediaType);
  }
  if (isResolvedMediaBlob(part.source)) {
    return buildImageFromResolvedBlob(part.source, explicitMediaType);
  }

  const source = asRecord(part.source);
  if (source) {
    const srcMediaType =
      readString(source.media_type) ?? readString(source.mediaType) ?? explicitMediaType;
    if (isResolvedMediaBlob(source.data)) {
      return buildImageFromResolvedBlob(source.data, srcMediaType);
    }
    const srcData = readString(source.data) ?? readBytesAsBase64(source.bytes);
    const srcUrl = readString(source.url) ?? explicitUrl;
    return {
      type: 'image',
      ...(srcMediaType ? { mediaType: srcMediaType } : {}),
      ...(srcData ? { data: srcData } : {}),
      ...(explicitBlobRef ? { blobRef: explicitBlobRef } : {}),
      ...(srcUrl ? { url: srcUrl } : {}),
    };
  }

  const data = readString(part.data);
  if (data) {
    const parsedUri = parseDataUri(data);
    if (parsedUri) {
      return {
        type: 'image',
        mediaType: explicitMediaType ?? parsedUri.mediaType,
        data: parsedUri.data,
      };
    }
  }

  return {
    type: 'image',
    ...(explicitMediaType ? { mediaType: explicitMediaType } : {}),
    ...(data ? { data } : {}),
    ...(explicitBlobRef ? { blobRef: explicitBlobRef } : {}),
    ...(explicitUrl ? { url: explicitUrl } : {}),
  };
}

function normalizeOpenAiImageBlock(part: JsonObject): ImageContentBlock {
  const imageUrlField = part.image_url;
  const rawUrl =
    typeof imageUrlField === 'string'
      ? imageUrlField
      : isPlainObject(imageUrlField)
        ? imageUrlField.url
        : part.url;

  if (isResolvedMediaBlob(imageUrlField)) {
    return buildImageFromResolvedBlob(imageUrlField, undefined);
  }
  if (isResolvedMediaBlob(rawUrl)) {
    return buildImageFromResolvedBlob(rawUrl, undefined);
  }

  if (typeof rawUrl === 'string') {
    const parsedUri = parseDataUri(rawUrl);
    if (parsedUri) {
      return {
        type: 'image',
        mediaType: parsedUri.mediaType,
        data: parsedUri.data,
      };
    }
    return { type: 'image', url: rawUrl };
  }

  return { type: 'image' };
}

function normalizeDocumentBlock(part: JsonObject): DocumentContentBlock {
  const explicitMediaType =
    readString(part.mediaType) ?? readString(part.mimeType) ?? readString(part.media_type);
  const explicitName = readString(part.name) ?? readString(part.title) ?? readString(part.filename);
  const explicitBlobRef = readString(part.blobRef);
  const explicitUrl = readString(part.url);

  if (isResolvedMediaBlob(part.data)) {
    return buildDocumentFromResolvedBlob(part.data, explicitMediaType, explicitName);
  }
  if (isResolvedMediaBlob(part.source)) {
    return buildDocumentFromResolvedBlob(part.source, explicitMediaType, explicitName);
  }

  const source = asRecord(part.source);
  if (source) {
    const srcMediaType =
      readString(source.media_type) ?? readString(source.mediaType) ?? explicitMediaType;
    if (isResolvedMediaBlob(source.data)) {
      return buildDocumentFromResolvedBlob(source.data, srcMediaType, explicitName);
    }
    const srcData = readString(source.data) ?? readBytesAsBase64(source.bytes);
    const srcUrl = readString(source.url) ?? explicitUrl;
    return {
      type: 'document',
      ...(srcMediaType ? { mediaType: srcMediaType } : {}),
      ...(explicitName ? { name: explicitName } : {}),
      ...(srcData ? { data: srcData } : {}),
      ...(explicitBlobRef ? { blobRef: explicitBlobRef } : {}),
      ...(srcUrl ? { url: srcUrl } : {}),
    };
  }

  // OpenAI { type: 'file', file: { filename, file_data, file_id } }
  const file = asRecord(part.file);
  if (file) {
    const fileName = readString(file.filename) ?? explicitName;
    if (isResolvedMediaBlob(file.file_data)) {
      return buildDocumentFromResolvedBlob(file.file_data, explicitMediaType, fileName);
    }
    const rawData = readString(file.file_data);
    if (rawData) {
      const parsedUri = parseDataUri(rawData);
      if (parsedUri) {
        return {
          type: 'document',
          mediaType: explicitMediaType ?? parsedUri.mediaType,
          ...(fileName ? { name: fileName } : {}),
          data: parsedUri.data,
        };
      }
      return {
        type: 'document',
        ...(explicitMediaType ? { mediaType: explicitMediaType } : {}),
        ...(fileName ? { name: fileName } : {}),
        data: rawData,
      };
    }
    const fileUrl = readString(file.file_id) ?? explicitUrl;
    return {
      type: 'document',
      ...(explicitMediaType ? { mediaType: explicitMediaType } : {}),
      ...(fileName ? { name: fileName } : {}),
      ...(fileUrl ? { url: fileUrl } : {}),
    };
  }

  const data = readString(part.data);
  return {
    type: 'document',
    ...(explicitMediaType ? { mediaType: explicitMediaType } : {}),
    ...(explicitName ? { name: explicitName } : {}),
    ...(data ? { data } : {}),
    ...(explicitBlobRef ? { blobRef: explicitBlobRef } : {}),
    ...(explicitUrl ? { url: explicitUrl } : {}),
  };
}

function mediaBlobToContentBlock(
  blob: ResolvedMediaBlob,
): ImageContentBlock | DocumentContentBlock {
  if (blob.mediaType?.startsWith('image/')) {
    return buildImageFromResolvedBlob(blob, undefined);
  }
  return buildDocumentFromResolvedBlob(blob, undefined, undefined);
}

function buildImageFromResolvedBlob(
  blob: ResolvedMediaBlob,
  fallbackMediaType: string | undefined,
): ImageContentBlock {
  const mediaType = blob.mediaType ?? fallbackMediaType;
  if (blob.inlined) {
    return {
      type: 'image',
      ...(mediaType ? { mediaType } : {}),
      ...(blob.data !== undefined ? { data: blob.data } : {}),
      ...(blob.url !== undefined ? { url: blob.url } : {}),
    };
  }
  return {
    type: 'image',
    ...(mediaType ? { mediaType } : {}),
    blobRef: blob.blobRef,
  };
}

function buildDocumentFromResolvedBlob(
  blob: ResolvedMediaBlob,
  fallbackMediaType: string | undefined,
  fallbackName: string | undefined,
): DocumentContentBlock {
  const mediaType = blob.mediaType ?? fallbackMediaType;
  const name = blob.name ?? fallbackName;
  if (blob.inlined) {
    return {
      type: 'document',
      ...(mediaType ? { mediaType } : {}),
      ...(name ? { name } : {}),
      ...(blob.data !== undefined ? { data: blob.data } : {}),
      ...(blob.url !== undefined ? { url: blob.url } : {}),
    };
  }
  return {
    type: 'document',
    ...(mediaType ? { mediaType } : {}),
    ...(name ? { name } : {}),
    blobRef: blob.blobRef,
  };
}

function normalizeToolResultContent(content: unknown): string | ContentBlock[] {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  if (Array.isArray(content)) {
    return normalizeContentBlocks(content, false);
  }
  if (isPlainObject(content)) {
    const block = normalizeSingleContentBlock(content);
    if (block) return [block];
  }
  return JSON.stringify(content);
}

function normalizeToolCallArray(value: unknown): NeutralToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: NeutralToolCall[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const fn = asRecord(item.function);
    const name = readString(item.name) ?? readString(fn?.name);
    if (!name) continue;
    const id = readString(item.id) ?? readString(item.call_id) ?? readString(item.toolUseId);
    const rawArgs = 'args' in item ? item.args : 'input' in item ? item.input : fn?.arguments;
    calls.push({
      ...(id ? { id } : {}),
      name,
      args: parseJsonIfString(rawArgs),
    });
  }
  return calls;
}

function assembleToolCallChunks(chunks: unknown[]): NeutralToolCall[] {
  const byKey = new Map<string, { id?: string; name: string; argsRaw: string }>();
  let fallbackIndex = 0;

  for (const chunk of chunks) {
    if (!isPlainObject(chunk)) continue;
    const key =
      typeof chunk.index === 'number'
        ? `idx:${chunk.index}`
        : (readString(chunk.id) ?? `seq:${fallbackIndex++}`);
    const existing = byKey.get(key) ?? { name: '', argsRaw: '' };
    const id = readString(chunk.id);
    const name = readString(chunk.name);
    if (id) existing.id = id;
    if (name) existing.name = existing.name ? existing.name : name;
    if (typeof chunk.args === 'string') {
      existing.argsRaw += chunk.args;
    } else if (chunk.args !== undefined && chunk.args !== null) {
      existing.argsRaw = JSON.stringify(chunk.args);
    }
    byKey.set(key, existing);
  }

  const result: NeutralToolCall[] = [];
  for (const entry of byKey.values()) {
    if (!entry.name) continue;
    result.push({
      ...(entry.id ? { id: entry.id } : {}),
      name: entry.name,
      args: entry.argsRaw.length > 0 ? parseJsonIfString(entry.argsRaw) : {},
    });
  }
  return result;
}

function deduplicateToolCalls(calls: NeutralToolCall[]): NeutralToolCall[] {
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const result: NeutralToolCall[] = [];

  for (const call of calls) {
    if (call.id) {
      if (seenIds.has(call.id)) continue;
      seenIds.add(call.id);
      result.push(call);
    } else {
      const key = `${call.name}:${canonicalJson(call.args ?? null)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      result.push(call);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Output extraction
// ---------------------------------------------------------------------------

function extractOutput(rawOutput: unknown): ModelCallOutput {
  if (rawOutput === undefined || rawOutput === null) {
    return { content: [], toolCalls: [] };
  }
  if (typeof rawOutput === 'string') {
    return {
      content: rawOutput.length > 0 ? [{ type: 'text', text: rawOutput }] : [],
      toolCalls: [],
    };
  }
  if (!isPlainObject(rawOutput)) {
    return { content: [{ type: 'text', text: String(rawOutput) }], toolCalls: [] };
  }

  // 1. LangChain LLMResult: { generations: [[{ text, message, generationInfo }]], llmOutput? }
  if (Array.isArray(rawOutput.generations)) {
    return extractFromLlmResult(rawOutput);
  }

  // 2. Raw Bedrock Converse response: { output: { message: { role, content } }, stopReason }
  const bedrockOutput = asRecord(rawOutput.output);
  if (bedrockOutput && isPlainObject(bedrockOutput.message)) {
    const parsed = parseSingleMessage(bedrockOutput.message);
    const stopReason = readStopReason(rawOutput) ?? parsed?.stopReason;
    return {
      content: parsed?.content ?? [],
      toolCalls: parsed?.toolCalls ?? [],
      ...(stopReason ? { stopReason } : {}),
    };
  }

  // 3. Raw OpenAI Chat Completions response: { choices: [{ message, finish_reason }] }
  if (Array.isArray(rawOutput.choices) && rawOutput.choices.length > 0) {
    const first = asRecord(rawOutput.choices[0]);
    const parsed = first?.message ? parseSingleMessage(first.message) : null;
    const stopReason = readStopReason(first) ?? readStopReason(rawOutput);
    const content =
      parsed?.content ??
      (typeof first?.text === 'string' && first.text.length > 0
        ? [{ type: 'text', text: first.text }]
        : []);
    return {
      content,
      toolCalls: parsed?.toolCalls ?? [],
      ...(stopReason ? { stopReason } : {}),
    };
  }

  // 4. Raw OpenAI Responses API: { output: [{ type: 'message' | 'function_call', ... }] }
  if (Array.isArray(rawOutput.output)) {
    return extractFromOpenAiResponses(rawOutput);
  }

  // 5. Bare LangChain message / Anthropic Messages response / neutral message
  const parsed = parseSingleMessage(rawOutput);
  if (parsed) {
    const merged = mergeConsecutiveChunkMessages([parsed])[0];
    return {
      content: merged.content,
      toolCalls: merged.toolCalls,
      ...(merged.stopReason ? { stopReason: merged.stopReason } : {}),
    };
  }

  return { content: [], toolCalls: [] };
}

function extractFromLlmResult(result: JsonObject): ModelCallOutput {
  const generations = Array.isArray(result.generations) ? result.generations : [];
  const llmOutput = asRecord(result.llmOutput);
  const firstPrompt = Array.isArray(generations[0]) ? generations[0] : [];

  if (firstPrompt.length === 0) {
    const stopReason = readStopReason(llmOutput) ?? readStopReason(result);
    return {
      content: [],
      toolCalls: [],
      ...(stopReason ? { stopReason } : {}),
    };
  }

  const parsedMessages: ExtractedMessage[] = [];
  let genStopReason: string | undefined;
  let fallbackText = '';

  for (const gen of firstPrompt) {
    const genRec = asRecord(gen);
    if (!genRec) continue;
    const genInfo = asRecord(genRec.generationInfo);
    genStopReason = readStopReason(genInfo) ?? readStopReason(genRec) ?? genStopReason;

    if (genRec.message !== undefined) {
      const parsed = parseSingleMessage(genRec.message);
      if (parsed) parsedMessages.push(parsed);
    } else if (typeof genRec.text === 'string') {
      fallbackText += genRec.text;
    }
  }

  if (parsedMessages.length > 0) {
    const merged = mergeConsecutiveChunkMessages(parsedMessages);
    // Combine all chunks if the prompt had multiple chunk entries; otherwise take the first choice.
    const chosen = merged[0];
    const stopReason =
      chosen.stopReason ?? genStopReason ?? readStopReason(llmOutput) ?? readStopReason(result);
    return {
      content: chosen.content,
      toolCalls: chosen.toolCalls,
      ...(stopReason ? { stopReason } : {}),
    };
  }

  const stopReason = genStopReason ?? readStopReason(llmOutput) ?? readStopReason(result);
  return {
    content: fallbackText.length > 0 ? [{ type: 'text', text: fallbackText }] : [],
    toolCalls: [],
    ...(stopReason ? { stopReason } : {}),
  };
}

function extractFromOpenAiResponses(rawOutput: JsonObject): ModelCallOutput {
  const items = Array.isArray(rawOutput.output) ? rawOutput.output : [];
  const content: ContentBlock[] = [];
  const toolCalls: NeutralToolCall[] = [];

  for (const item of items) {
    if (!isPlainObject(item)) continue;
    if (item.type === 'message') {
      content.push(...normalizeContentBlocks(item.content, false));
    } else if (item.type === 'function_call') {
      const name = readString(item.name);
      if (!name) continue;
      const id = readString(item.call_id) ?? readString(item.id);
      const args = parseJsonIfString(item.arguments);
      toolCalls.push({ ...(id ? { id } : {}), name, args });
      content.push({ type: 'tool_use', ...(id ? { id } : {}), name, args });
    }
  }

  const stopReason = readStopReason(rawOutput) ?? readString(rawOutput.status);
  return {
    content,
    toolCalls: deduplicateToolCalls(toolCalls),
    ...(stopReason ? { stopReason } : {}),
  };
}

function readStopReason(obj: JsonObject | undefined): string | undefined {
  if (!obj) return undefined;
  const messageStop = asRecord(obj.messageStop);
  const metadata = asRecord(obj.metadata);
  return (
    readString(messageStop?.stopReason) ??
    readString(obj.stopReason) ??
    readString(obj.stop_reason) ??
    readString(obj.finish_reason) ??
    readString(obj.finishReason) ??
    readString(metadata?.stopReason)
  );
}

// ---------------------------------------------------------------------------
// Corrections & tool-result joining
// ---------------------------------------------------------------------------

async function loadCorrection(
  runAnnotation: TraceAnnotation | undefined,
  payloadStore: Pick<PayloadStoreAdapter, 'getJson'>,
  inlineMedia: boolean,
  blobCache: Map<string, unknown>,
  traceId: string,
): Promise<ModelCallCorrection | undefined> {
  const raw = runAnnotation?.[CORRECTION_ANNOTATION_KEY];
  if (!isPlainObject(raw)) return undefined;

  const outputRef = readString(raw.outputRef);
  const author = readString(raw.author);
  const createdAt = readString(raw.createdAt);
  if (!outputRef || !author || !createdAt) return undefined;

  const note = readString(raw.note);
  const rawPayload = await payloadStore.getJson(outputRef);
  const resolvedPayload = await resolveBlobs(
    rawPayload,
    payloadStore,
    inlineMedia,
    blobCache,
    traceId,
  );
  const output = normalizeCorrectionOutput(resolvedPayload);

  return {
    outputRef,
    author,
    createdAt,
    ...(note !== undefined ? { note } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

function normalizeCorrectionOutput(value: unknown): ModelCallCorrectionOutput | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    return {
      text: value,
      content: value.length > 0 ? [{ type: 'text', text: value }] : [],
    };
  }
  if (!isPlainObject(value)) return undefined;

  const text = typeof value.text === 'string' ? value.text : undefined;
  const content =
    value.content !== undefined ? normalizeContentBlocks(value.content, false) : undefined;
  const rawToolCalls = value.toolCalls ?? value.tool_calls;
  const toolCalls = Array.isArray(rawToolCalls)
    ? deduplicateToolCalls(normalizeToolCallArray(rawToolCalls))
    : undefined;
  const stopReason = readStopReason(value);

  if (
    text === undefined &&
    content === undefined &&
    toolCalls === undefined &&
    stopReason === undefined
  ) {
    return undefined;
  }

  return {
    ...(text !== undefined ? { text } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
  };
}

async function joinToolResults(
  traceAnnotation: TraceAnnotation | undefined,
  runs: TraceRun[],
  toolCalls: NeutralToolCall[],
  payloadStore: Pick<PayloadStoreAdapter, 'getJson'>,
  includeToolOutputs: boolean,
  inlineMedia: boolean,
  blobCache: Map<string, unknown>,
  traceId: string,
): Promise<JoinedToolResult[]> {
  if (toolCalls.length === 0) return [];

  const depths = computeRunDepths(runs);
  const candidatesByCallId = new Map<string, TraceRun[]>();

  for (const run of runs) {
    if (run.type !== 'tool') continue;
    const callId = readToolCallIdFromRun(run);
    if (!callId) continue;
    const list = candidatesByCallId.get(callId);
    if (list) {
      list.push(run);
    } else {
      candidatesByCallId.set(callId, [run]);
    }
  }

  const results: JoinedToolResult[] = [];
  const seenIds = new Set<string>();

  for (const call of toolCalls) {
    if (!call.id || seenIds.has(call.id)) continue;
    seenIds.add(call.id);

    const candidates = candidatesByCallId.get(call.id);
    if (!candidates || candidates.length === 0) continue;

    const best = selectBestToolRun(candidates, depths);
    let output: unknown;
    let hasOutput = false;
    let outputPayloadTruncated = false;
    if (includeToolOutputs && best.outputRef) {
      const rawOutput = await payloadStore.getJson(best.outputRef);
      if (isTruncatedPayload(rawOutput)) {
        outputPayloadTruncated = true;
      }
      output = await resolveBlobs(rawOutput, payloadStore, inlineMedia, blobCache, traceId);
      hasOutput = true;
    }

    const mergedTruncated: TruncatedPayloadFlags | undefined =
      best.truncated || outputPayloadTruncated
        ? {
            ...best.truncated,
            ...(outputPayloadTruncated ? { output: true } : {}),
          }
        : undefined;
    const hasTruncated =
      mergedTruncated !== undefined && Object.values(mergedTruncated).some(Boolean);
    const toolLabels = effectiveRunLabels(traceAnnotation, best.annotation);
    const toolPii = typeof toolLabels.pii === 'string' ? toolLabels.pii : 'unreviewed';

    results.push({
      toolCallId: call.id,
      runId: best.runId,
      name: best.name,
      status: best.status,
      ...(best.latencyMs !== undefined ? { latencyMs: best.latencyMs } : {}),
      ...(hasOutput ? { output } : {}),
      ...(best.error !== undefined ? { error: best.error } : {}),
      ...(hasTruncated ? { truncated: mergedTruncated } : {}),
      pii: toolPii,
    });
  }

  return results;
}

function readToolCallIdFromRun(run: TraceRun): string | undefined {
  return (
    readString(run.extra?.toolCallId) ??
    readString(run.extra?.tool_call_id) ??
    readString(run.metadata?.toolCallId)
  );
}

function computeRunDepths(runs: TraceRun[]): Map<string, number> {
  const byId = new Map<string, TraceRun>();
  for (const run of runs) byId.set(run.runId, run);

  const depths = new Map<string, number>();
  const getDepth = (runId: string, visiting: Set<string>): number => {
    const cached = depths.get(runId);
    if (cached !== undefined) return cached;
    if (visiting.has(runId)) return 0;

    const run = byId.get(runId);
    if (!run || !run.parentRunId || !byId.has(run.parentRunId)) {
      depths.set(runId, 0);
      return 0;
    }

    visiting.add(runId);
    const depth = getDepth(run.parentRunId, visiting) + 1;
    visiting.delete(runId);
    depths.set(runId, depth);
    return depth;
  };

  for (const run of runs) {
    getDepth(run.runId, new Set());
  }
  return depths;
}

function selectBestToolRun(candidates: TraceRun[], depths: Map<string, number>): TraceRun {
  return [...candidates].sort((a, b) => {
    // 1. Completed runs beat still-running ones.
    const aCompleted = a.status !== 'running' ? 1 : 0;
    const bCompleted = b.status !== 'running' ? 1 : 0;
    if (bCompleted !== aCompleted) return bCompleted - aCompleted;

    // 2. Prefer innermost run (greatest depth in parentRunId tree).
    const aDepth = depths.get(a.runId) ?? 0;
    const bDepth = depths.get(b.runId) ?? 0;
    if (bDepth !== aDepth) return bDepth - aDepth;

    // 3. Prefer 'success' over 'error' / 'cancelled'.
    const aSuccess = a.status === 'success' ? 1 : 0;
    const bSuccess = b.status === 'success' ? 1 : 0;
    if (bSuccess !== aSuccess) return bSuccess - aSuccess;

    // 4. Prefer latest startTime.
    return b.startTime.localeCompare(a.startTime);
  })[0];
}

// ---------------------------------------------------------------------------
// Canonical hashing & utilities
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const prop = (value as Record<string, unknown>)[key];
    if (prop === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`);
  }
  return `{${entries.join(',')}}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseJsonIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function parseDataUri(uri: string): { mediaType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(uri);
  if (!match) return null;
  return { mediaType: match[1], data: match[2] };
}

function readBytesAsBase64(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (isPlainObject(value) && value.type === 'Buffer' && Array.isArray(value.data)) {
    const bytes = value.data.filter((n): n is number => typeof n === 'number');
    return Buffer.from(bytes).toString('base64');
  }
  return undefined;
}

function asRecord(value: unknown): JsonObject | undefined {
  return isPlainObject(value) ? value : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
