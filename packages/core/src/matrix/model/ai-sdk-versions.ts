/**
 * What differs between the versions of the AI SDK, all in one place. Written against 5, 6 and 7;
 * everything else in `ai-sdk-model.ts` is the same for them.
 */
import type { UsageReport } from '../usage.js';
import type { ModelFile } from './chat-model.js';

/** A part of the SDK's stream: `type`, and fields that depend on it. */
export type AiSdkPart = { readonly type: string; readonly [key: string]: unknown };

type Fields = { readonly [key: string]: unknown };

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;

/** What `streamText` returns, as far as the adapter needs it: one of the two is there. */
export type AiSdkStreamResult = {
  /** Version 7. */
  readonly stream?: AsyncIterable<{ readonly type: string }>;
  /** Version 5 and 6; version 7 still has it, deprecated. */
  readonly fullStream?: AsyncIterable<{ readonly type: string }>;
};

/** All parts of the answer. Each access of one of the getters copies the stream, so read one, once. */
export function partsOf(result: AiSdkStreamResult): AsyncIterable<AiSdkPart> {
  const parts = result.stream ?? result.fullStream;
  if (!parts) throw new TypeError('aiSdkModel: streamText returned no stream. Is it from `ai`?');
  return parts as AsyncIterable<AiSdkPart>;
}

/** The usage of one call, from its `finish-step` part. */
export function usageOf(step: AiSdkPart): UsageReport {
  const usage = isObject(step.usage) ? step.usage : {};
  const report = isObject(usage.inputTokenDetails)
    ? { ...usage, ...usage.inputTokenDetails } // 6 and 7
    : { ...usage, ...cacheUsage5(usage, step.providerMetadata) };

  const known: UsageReport = {};
  for (const field of [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
  ] as const) {
    const value = (report as Fields)[field];
    if (typeof value === 'number') known[field] = value;
  }
  return known;
}

/**
 * Version 5 has one number for cached tokens and passes on what the provider counts. Anthropic
 * leaves cached tokens out of its input tokens; `UsageReport` wants them in, as 6 and 7 do.
 */
function cacheUsage5(usage: Fields, metadata: unknown): Fields {
  const cacheReadTokens = usage.cachedInputTokens;
  const anthropic = isObject(metadata) ? metadata.anthropic : undefined;
  if (!isObject(anthropic) || !('cacheCreationInputTokens' in anthropic)) {
    return { cacheReadTokens };
  }
  const cacheWriteTokens = anthropic.cacheCreationInputTokens;
  const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
  return {
    inputTokens: count(usage.inputTokens) + count(cacheReadTokens) + count(cacheWriteTokens),
    totalTokens: undefined, // was without them too
    cacheReadTokens,
    cacheWriteTokens,
  };
}

/**
 * Settings that keep the SDK from printing to the console. Errors reach the reader from the
 * stream. The warnings of a call go to `onWarning` in version 7. 5 and 6 only have a switch for the
 * whole process, which is not ours to flip, so they never get to see the warnings: they read them
 * from the `start-step` part, after the transforms. Whoever set a logger of their own keeps it.
 */
export function quietSettings(settings: Fields): Fields {
  const logger = (globalThis as { AI_SDK_LOG_WARNINGS?: unknown }).AI_SDK_LOG_WARNINGS;
  if (typeof logger === 'function' || settings.onWarning !== undefined) return { onError: ignore };
  const own = settings.experimental_transform ?? [];
  return {
    onError: ignore,
    onWarning: ignore,
    experimental_transform: [dropWarnings, ...(Array.isArray(own) ? own : [own])],
  };
}

const ignore = (): void => {};

const dropWarnings = (): TransformStream<AiSdkPart, AiSdkPart> =>
  new TransformStream({
    transform(part, controller) {
      controller.enqueue(part.type === 'start-step' ? { ...part, warnings: [] } : part);
    },
  });

/**
 * The base64 of a `data:` URL; anything else as it is. Early releases of version 5 "download"
 * these URLs, and then mix up the files of a request that also has an `https:` one.
 */
export const withoutDataUrl = (data: string): string =>
  /^data:[^,]*;base64,(.*)$/s.exec(data)?.[1] ?? data;

/** A file in the result of a tool, as the SDK wants it: base64 as `data`. */
export type ToSdkFile = (file: ModelFile) => object;

/**
 * Each version has another form for that, and refuses the request for one that it does not know. No
 * version says which it is. But the schemas of 5 have a mark that later ones do not have, and models
 * of a newer kind than `v3` need 7. Any other model works with 6 and with 7, and so does `file-data`:
 * 7 calls it deprecated, in a warning.
 */
export function toolFileFor(model: unknown, jsonSchema: (schema: never) => unknown): ToSdkFile {
  const schema = jsonSchema({ type: 'object', properties: {} } as never);
  if (isObject(schema) && Symbol.for('vercel.ai.validator') in schema) {
    return ({ data, mediaType }) => ({ type: 'media', data, mediaType });
  }
  const kind = isObject(model) ? model.specificationVersion : undefined;
  const isNewest = typeof kind === 'string' && kind !== 'v2' && kind !== 'v3';
  return ({ data, mediaType, filename }) => ({
    ...(isNewest ? { type: 'file', data: { type: 'data', data } } : { type: 'file-data', data }),
    mediaType,
    ...(filename === undefined ? {} : { filename }),
  });
}
