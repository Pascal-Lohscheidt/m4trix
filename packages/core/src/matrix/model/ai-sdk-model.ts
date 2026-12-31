import { toJson, wholeCharacters } from '../text.js';
import { describeCause } from '../tool-errors.js';
import type { AiSdkHelpers, ToolJsonSchema } from '../tool-formatters.js';
import {
  type AiSdkPart,
  type AiSdkStreamResult,
  partsOf,
  quietSettings,
  type ToSdkFile,
  toolFileFor,
  usageOf,
  withoutDataUrl,
} from './ai-sdk-versions.js';
import type {
  ChatModel,
  ModelFile,
  ModelFinish,
  ModelFinishReason,
  ModelMessage,
  ModelPart,
  ModelReasoning,
  ModelRequest,
  ModelText,
  ModelToolCall,
  ModelToolResult,
  ProviderData,
} from './chat-model.js';
import { ModelError } from './model-error.js';
import { isRetryableError } from './provider-errors.js';
import { untilAborted } from './read-parts.js';

/**
 * `streamText` of the `ai` package, any version from 5. Typed `never` so that the SDK's own
 * signature is accepted without m4trix depending on its types.
 */
export type AiSdkStreamText = (options: never) => AiSdkStreamResult;

/** What the request, `withRetry` or the reader of the stream is responsible for. */
type NotASetting =
  | 'model'
  | 'system'
  | 'instructions'
  | 'prompt'
  | 'messages'
  | 'allowSystemInMessages'
  | 'tools'
  | 'toolChoice'
  | 'activeTools'
  | 'experimental_activeTools'
  | 'toolOrder'
  | 'stopWhen'
  | 'prepareStep'
  | 'experimental_prepareStep'
  | 'output'
  | 'experimental_output'
  | 'abortSignal'
  | 'maxRetries'
  | 'streamRetries'
  | 'onError';

export type AiSdkModelOptions<TStreamText extends AiSdkStreamText> = {
  /** A model of an AI SDK provider, such as `anthropic('claude-opus-5-5')`. */
  readonly model: Parameters<TStreamText>[0] extends { model: infer TModel } ? TModel : never;
  /** `streamText` from `ai`. */
  readonly streamText: TStreamText;
} & AiSdkHelpers<unknown> &
  Partial<Omit<Parameters<TStreamText>[0], NotASetting>>;

/**
 * A model of the AI SDK as a {@link ChatModel}. m4trix does not depend on `ai`: pass the two
 * functions it needs. Works with version 5, 6 and 7.
 *
 * ```ts
 * import { anthropic } from '@ai-sdk/anthropic';
 * import { jsonSchema, streamText } from 'ai';
 *
 * const model = aiSdkModel({
 *   model: anthropic('claude-opus-5-5'),
 *   streamText,
 *   jsonSchema,
 *   maxOutputTokens: 4096, // any other setting of `streamText`
 * });
 * ```
 *
 * - Settings are defaults: what a request says itself goes first.
 * - The SDK does not retry and prints nothing. Wrap the model in `withRetry`; errors reach you as
 *   the provider's SDK made them. Warnings go to `onWarning` (version 7) or to the function in
 *   `globalThis.AI_SDK_LOG_WARNINGS`, if you set one.
 * - Files in the results of tools (`Tool.result`) need a provider that takes them there, such as
 *   Anthropic, Google or OpenAI with its Responses API. For some others the SDK writes them out as text.
 * - It never runs a tool. Tools that run at the provider, such as its web search, are not
 *   supported; calls to them are left out of the answer.
 */
export function aiSdkModel<TStreamText extends AiSdkStreamText>(
  options: AiSdkModelOptions<TStreamText>,
): ChatModel {
  const { model, streamText, jsonSchema, ...settings } = options as unknown as {
    readonly model: string | { readonly modelId: string };
    readonly streamText: (options: object) => AiSdkStreamResult;
    readonly jsonSchema: (schema: ToolJsonSchema['parameters']) => unknown;
    readonly providerOptions?: ProviderData;
  };
  const id = typeof model === 'string' ? model : model.modelId;

  const toSdkFile = toolFileFor(model, jsonSchema);

  return {
    id,
    async *stream(request, { signal } = {}) {
      signal?.throwIfAborted();
      // Ends the request when the reader stops early, for which the SDK has no other way.
      const call = new AbortController();
      const onAbort = (): void => call.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      let ended = false;
      try {
        const result = streamText({
          ...settings,
          ...quietSettings(settings),
          model,
          ...toSdkRequest(request, settings.providerOptions, jsonSchema, toSdkFile),
          abortSignal: call.signal,
          maxRetries: 0,
        });
        const read = partReader(id);
        for await (const part of untilAborted(partsOf(result), signal)) yield* read.next(part);
        ended = true;
        yield* read.end();
      } finally {
        signal?.removeEventListener('abort', onAbort);
        if (!ended) call.abort();
      }
    },
  };
}

/**
 * A request as the SDK wants it. Texts and JSON in it are made safe on the way: a provider refuses
 * half of a character (what `slice` leaves of an emoji), the SDK a `Date` or an `undefined`.
 */
function toSdkRequest(
  request: ModelRequest,
  defaults: ProviderData | undefined,
  jsonSchema: (schema: ToolJsonSchema['parameters']) => unknown,
  toSdkFile: ToSdkFile,
): object {
  const { system, messages, tools = [], toolChoice, maxOutputTokens, temperature } = request;
  return {
    ...(system === undefined ? {} : { system: wholeCharacters(system) }),
    messages: messages.flatMap((message) => toSdkMessage(message, toSdkFile)),
    // Providers refuse a tool choice without tools.
    ...(tools.length === 0
      ? {}
      : {
          tools: Object.fromEntries(
            tools.map(({ name, description, parameters }) => [
              name,
              {
                description: wholeCharacters(description),
                inputSchema: jsonSchema(toJson(parameters) as typeof parameters),
              },
            ]),
          ),
          ...(toolChoice === undefined
            ? {}
            : {
                toolChoice:
                  typeof toolChoice === 'string'
                    ? toolChoice
                    : { type: 'tool', toolName: toolChoice.toolName },
              }),
        }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(request.providerOptions
      ? { providerOptions: mergePerProvider(defaults, request.providerOptions) }
      : {}),
  };
}

function mergePerProvider(defaults: ProviderData = {}, own: ProviderData): ProviderData {
  const merged = { ...defaults };
  for (const [provider, options] of Object.entries(own)) {
    merged[provider] = { ...(defaults[provider] as object), ...(options as object) };
  }
  return merged;
}

/** One message as the SDK wants it, or none if there is nothing in it. */
function toSdkMessage(message: ModelMessage, toSdkFile: ToSdkFile): object[] {
  const { role, content } = message;
  if (typeof content === 'string') {
    return role === 'assistant' && content === ''
      ? []
      : [{ role, content: wholeCharacters(content) }];
  }
  if (role === 'tool') {
    return [{ role, content: content.map((result) => toSdkToolResult(result, toSdkFile)) }];
  }
  const parts = content
    // Providers refuse empty texts.
    .filter((part) => part.type !== 'text' || part.text !== '' || part.providerData)
    .map(({ providerData, ...part }) => ({
      ...toSdkPart(part),
      ...(providerData ? { providerOptions: providerData } : {}),
    }));
  return role === 'assistant' && parts.length === 0 ? [] : [{ role, content: parts }];
}

function toSdkPart(part: ModelText | ModelFile | ModelReasoning | ModelToolCall): object {
  if (part.type === 'tool-call') {
    const { invalidInput: _, input, ...call } = part;
    // Providers want an object as input, also of a call that had none.
    return { ...call, input: toJson(input ?? {}) };
  }
  if (part.type === 'file') return { ...part, data: withoutDataUrl(part.data) };
  if (part.type === 'text') return { ...part, text: wholeCharacters(part.text) };
  return part; // reasoning is signed as it is
}

function toSdkToolResult(
  { type, toolCallId, toolName, output, content, isError, providerData }: ModelToolResult,
  toSdkFile: ToSdkFile,
): object {
  const sdkOutput = () => {
    if (content && !isError) {
      const value = content.map((part) =>
        part.type === 'file'
          ? toSdkFile({ ...part, data: withoutDataUrl(part.data) })
          : { type: part.type, text: wholeCharacters(part.text) },
      );
      return { type: 'content', value };
    }
    return typeof output === 'string'
      ? { type: isError ? 'error-text' : 'text', value: wholeCharacters(output) }
      : { type: isError ? 'error-json' : 'json', value: toJson(output) };
  };
  return {
    type,
    toolCallId,
    toolName,
    output: sdkOutput(),
    ...(providerData ? { providerOptions: providerData } : {}),
  };
}

const FINISH_REASONS = new Set<unknown>(['stop', 'tool-calls', 'length', 'content-filter']);

/** Turns the SDK's parts into ours. Throws what the SDK reports as a part. */
function partReader(modelId: string) {
  /** Our id of each text and reasoning: a provider may use one id twice in an answer. */
  const ids = new Map<string, string>();
  let blocks = 0;
  let finish: ModelFinish | undefined;

  const startBlock = (key: string): string => {
    blocks += 1;
    ids.set(key, String(blocks));
    return String(blocks);
  };

  return {
    *next(part: AiSdkPart): Generator<ModelPart> {
      const providerData = part.providerMetadata
        ? // Without the `undefined`s in it, so that it is the same once it was stored.
          { providerData: JSON.parse(JSON.stringify(part.providerMetadata)) as ProviderData }
        : {};
      switch (part.type) {
        case 'text-start':
        case 'text-delta':
        case 'text-end':
        case 'reasoning-start':
        case 'reasoning-delta':
        case 'reasoning-end': {
          const [kind, step] = part.type.split('-') as ['text' | 'reasoning', string];
          const key = `${kind}:${part.id}`;
          const id = (step === 'start' ? undefined : ids.get(key)) ?? startBlock(key);
          const text = step === 'delta' ? String(part.text) : '';
          if (text !== '' || part.providerMetadata) {
            yield { type: `${kind}-delta`, id, text, ...providerData };
          }
          return;
        }
        case 'tool-call': {
          if (part.providerExecuted) return;
          // `invalid` also marks calls of unknown tools; their input is parsed.
          const broken = part.invalid && typeof part.input === 'string';
          yield {
            type: 'tool-call',
            toolCallId: String(part.toolCallId),
            toolName: String(part.toolName),
            ...(broken ? { invalidInput: String(part.input) } : { input: part.input }),
            ...providerData,
          };
          return;
        }
        case 'finish-step': {
          if (part.finishReason === 'error') {
            throw new ModelError(`Model "${modelId}" failed and did not say why.`, {
              isRetryable: true,
            });
          }
          finish = {
            type: 'finish',
            finishReason: (FINISH_REASONS.has(part.finishReason)
              ? part.finishReason
              : 'other') as ModelFinishReason,
            usage: { ...usageOf(part), model: modelId },
          };
          return;
        }
        case 'error':
          throw toError(part.error);
        case 'abort':
          // Not by the caller's signal, which would have ended the stream before.
          throw new DOMException(`Model "${modelId}" ran into its timeout.`, 'TimeoutError');
      }
    },

    /** The finish comes once the SDK is done too, so that its own callbacks have run. */
    *end(): Generator<ModelPart> {
      if (finish) yield finish;
    },
  };
}

/** Providers report errors inside a stream as data. */
function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  const { message, error: inner } = (error ?? {}) as { message?: unknown; error?: unknown };
  const said = message ?? (inner as { message?: unknown } | undefined)?.message;
  return new ModelError(typeof said === 'string' ? said : describeCause(error), {
    cause: error,
    isRetryable: isRetryableError(error),
  });
}
