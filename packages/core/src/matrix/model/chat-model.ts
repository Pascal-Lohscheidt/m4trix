import type { ToolJsonSchema } from '../tool-formatters.js';
import type { UsageReport } from '../usage.js';

/**
 * A language model behind one function, whatever SDK or HTTP call answers it. `aiSdkModel` makes
 * one from the AI SDK; for anything else write the object yourself.
 *
 * What `stream` promises its reader:
 * - Nothing is called before the first part is read.
 * - The last part is `finish`. A stream that ends without one was cut off.
 * - An error of the provider is thrown to the reader. Give it the provider's HTTP `status` and
 *   `headers`, and `withRetry` knows what to do with it.
 * - Once `signal` aborts, the stream throws `signal.reason`. The request ends then, and also when
 *   the reader stops reading (`break`).
 */
export type ChatModel = {
  /** Names the model in usage reports and in the messages it wrote. */
  readonly id: string;
  stream(request: ModelRequest, options?: ModelCallOptions): AsyncIterable<ModelPart>;
};

export type ModelCallOptions = {
  readonly signal?: AbortSignal;
  /**
   * Called when a stream breaks after it already yielded parts, and the call is about to start
   * over (`withRetry`, `withFallback`): the parts so far are void, the new answer follows. Throw
   * from it to refuse. Without it such a stream fails with the error that broke it, so that no
   * reader mixes two answers by accident.
   */
  readonly onRestart?: (error: unknown) => void;
};

/** One call to a model. Plain JSON, like everything in it. */
export type ModelRequest = {
  readonly system?: string;
  readonly messages: ReadonlyArray<ModelMessage>;
  /** What the model may call, e.g. `tools.toJsonSchemas()` in an agent. The model only asks: running a call is up to you. */
  readonly tools?: ReadonlyArray<ToolJsonSchema>;
  /** Default: the model decides (`auto`). */
  readonly toolChoice?: ModelToolChoice;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  /** Settings only one provider knows, under its name: `{ anthropic: { … } }`. */
  readonly providerOptions?: ProviderData;
};

/** `required`: any tool, but one; `{ toolName }`: this one. */
export type ModelToolChoice = 'auto' | 'none' | 'required' | { readonly toolName: string };

/**
 * One message of a conversation. Plain JSON: store it, send it to a browser, and give it to a model
 * again later.
 */
export type ModelMessage = ModelUserMessage | ModelAssistantMessage | ModelToolMessage;

export type ModelUserMessage = {
  readonly role: 'user';
  readonly content: string | ReadonlyArray<ModelText | ModelFile>;
};

export type ModelAssistantMessage = {
  readonly role: 'assistant';
  readonly content: string | ReadonlyArray<ModelText | ModelReasoning | ModelToolCall>;
  /** `id` of the model that wrote it. For you: models do not get to see it. */
  readonly model?: string;
};

/** The results of tool calls. Providers want one for every call of the assistant message before. */
export type ModelToolMessage = {
  readonly role: 'tool';
  readonly content: ReadonlyArray<ModelToolResult>;
};

/**
 * What only the provider understands and wants back unchanged, under the provider's name so that
 * others skip it: signatures of reasoning, encrypted reasoning, item ids. JSON, never look inside.
 * On a user's part or a tool result it holds that provider's settings, such as a cache breakpoint.
 */
export type ProviderData = { readonly [provider: string]: unknown };

export type ModelText = {
  readonly type: 'text';
  readonly text: string;
  readonly providerData?: ProviderData;
};

/** An image, a PDF, any file. */
export type ModelFile = {
  readonly type: 'file';
  /**
   * Base64, or a URL (`https:` or `data:`). When the provider does not fetch URLs, the AI SDK does,
   * from your server: check one that a user sent before you pass it on.
   */
  readonly data: string;
  /** Such as `image/png`. For an image behind a URL `image/*` is enough. */
  readonly mediaType: string;
  readonly filename?: string;
  readonly providerData?: ProviderData;
};

/** What the model thought before it answered. */
export type ModelReasoning = {
  readonly type: 'reasoning';
  /** Empty when the provider keeps it to itself; `providerData` then holds it encrypted. */
  readonly text: string;
  readonly providerData?: ProviderData;
};

/** A tool the model wants to be run. Has `input`, or `invalidInput` when that was not JSON. */
export type ModelToolCall = {
  readonly type: 'tool-call';
  readonly toolCallId: string;
  readonly toolName: string;
  /** The parsed input, not checked against the tool's schema yet. */
  readonly input?: unknown;
  /**
   * What the model wrote instead of valid JSON. Do not run such a call: answer it with an error
   * result that says so, and the model tries again.
   */
  readonly invalidInput?: string;
  readonly providerData?: ProviderData;
};

/** Texts and files, in their order. */
export type ModelToolContent = ReadonlyArray<ModelText | ModelFile>;

export type ModelToolResult = {
  readonly type: 'tool-result';
  readonly toolCallId: string;
  readonly toolName: string;
  /** A string reaches the model as it is, any other value as JSON. */
  readonly output: unknown;
  /**
   * What the model gets in place of `output`: a tool that shows it an image returned both (see
   * `Tool.result`). Send `output` if your model takes no files in the results of tools, or when
   * `isError` is set.
   */
  readonly content?: ModelToolContent;
  /** The call failed, and `output` says why. */
  readonly isError?: boolean;
  readonly providerData?: ProviderData;
};

/** One piece of an answer while it is streamed. `completeModel` puts the pieces together. */
export type ModelPart = ModelTextDelta | ModelReasoningDelta | ModelToolCall | ModelFinish;

export type ModelTextDelta = {
  readonly type: 'text-delta';
  /** Empty when the part only brings `providerData`. */
  readonly text: string;
  /**
   * Which text of the answer this belongs to, for providers that send several at a time. Without
   * it, deltas in a row are one text.
   */
  readonly id?: string;
  /** Belongs to the whole text, not to this delta. The last one sent counts. */
  readonly providerData?: ProviderData;
};

/** Like `ModelTextDelta`, for reasoning. */
export type ModelReasoningDelta = {
  readonly type: 'reasoning-delta';
  readonly text: string;
  readonly id?: string;
  readonly providerData?: ProviderData;
};

/** The end of an answer. */
export type ModelFinish = {
  readonly type: 'finish';
  readonly finishReason: ModelFinishReason;
  readonly usage?: UsageReport;
  /**
   * Set by `withRetry` when the provider took the request only without the reasoning in it. It will
   * not take it in the next request either: send what comes before this answer without it from now
   * on.
   */
  readonly leftOut?: 'reasoning';
};

/**
 * Why the model stopped. Not every provider says `tool-calls` when there are some: look at the
 * calls themselves to decide whether to run tools.
 */
export type ModelFinishReason = 'stop' | 'tool-calls' | 'length' | 'content-filter' | 'other';
