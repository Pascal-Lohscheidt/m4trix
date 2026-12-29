import type { UsageReport } from '../usage.js';
import type {
  ChatModel,
  ModelAssistantMessage,
  ModelFinish,
  ModelFinishReason,
  ModelPart,
  ModelReasoning,
  ModelRequest,
  ModelText,
  ModelToolCall,
  ProviderData,
} from './chat-model.js';
import { type NamedPart, readParts } from './read-parts.js';

export type CompleteOptions = {
  readonly signal?: AbortSignal;
  /** Gets the text of the answer piece by piece, as it arrives. */
  readonly onText?: (delta: string) => void;
  /** Gets every part as it arrives: text, reasoning, tool calls and the finish. */
  readonly onPart?: (part: ModelPart) => void;
  /**
   * Called when a model with `withRetry` or `withFallback` starts its answer over: what `onText`
   * and `onPart` got so far is void, take it back from whoever saw it. Without it the call fails
   * instead, once one of them got something.
   */
  readonly onRestart?: (error: unknown) => void;
};

/** What a model answered. */
export type ModelCompletion = {
  /** The answer as it is: append it to the messages of the next request, or store it. */
  readonly message: ModelAssistantMessage;
  /** All of its text. */
  readonly text: string;
  /** All of its tool calls. Check `invalidInput` before you run one. */
  readonly toolCalls: ReadonlyArray<ModelToolCall>;
  readonly finishReason: ModelFinishReason;
  /** Ready for `reportUsage`; `model` is always set. */
  readonly usage: UsageReport;
  /** The provider took the request only without the reasoning in it: see `ModelFinish`. */
  readonly leftOut?: ModelFinish['leftOut'];
};

/**
 * Calls a model and waits for the whole answer. Throws what the provider threw, and
 * `signal.reason` once `signal` aborts.
 *
 * ```ts
 * const { message, text, toolCalls, usage } = await completeModel(model, { system, messages, tools }, {
 *   signal,
 *   onText: (text) => emit(AnswerDelta.make({ text })),
 * });
 * reportUsage(usage);
 * ```
 */
export async function completeModel(
  model: ChatModel,
  request: ModelRequest,
  options: CompleteOptions = {},
): Promise<ModelCompletion> {
  const { signal, onText, onPart } = options;
  let answer = collectAnswer();
  /** Whether a callback got something of the current answer. */
  let shown = false;
  let finish!: Extract<NamedPart, { type: 'finish' }>; // `readParts` throws when there is none

  const parts = readParts(model, request, {
    ...(signal ? { signal } : {}),
    onRestart: (error) => {
      if (shown) {
        if (!options.onRestart) throw error;
        options.onRestart(error);
      }
      shown = false;
      answer = collectAnswer();
    },
  });
  for await (const part of parts) {
    if (part.type === 'finish') finish = part;
    else answer.add(part);
    if (onPart) {
      shown = true;
      onPart(part);
    }
    if (onText && part.type === 'text-delta' && part.text !== '') {
      shown = true;
      onText(part.text);
    }
  }

  const content = answer.content();
  const { finishReason, usage, leftOut } = finish;
  return {
    message: { role: 'assistant', content, model: usage.model },
    text: content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
    toolCalls: content.filter((part) => part.type === 'tool-call'),
    finishReason,
    usage,
    ...(leftOut ? { leftOut } : {}),
  };
}

type Block = { type: 'text' | 'reasoning'; text: string; providerData?: ProviderData };

/** Puts the parts of one answer together. */
export function collectAnswer() {
  const content: Array<Block | ModelToolCall> = [];
  const byId = new Map<string, Block>();
  /** The text or reasoning that a delta without an id continues. */
  let open: Block | undefined;

  return {
    add(part: Exclude<ModelPart, ModelFinish>): void {
      if (part.type === 'tool-call') {
        content.push(part);
        open = undefined;
        return;
      }
      const type = part.type === 'text-delta' ? 'text' : 'reasoning';
      const key = part.id === undefined ? undefined : `${type}:${part.id}`;
      let block = key === undefined ? open : byId.get(key);
      if (block?.type !== type) {
        block = { type, text: '' };
        content.push(block);
        if (key !== undefined) byId.set(key, block);
      }
      open = key === undefined ? block : undefined;
      block.text += part.text;
      if (part.providerData !== undefined) block.providerData = part.providerData;
    },

    content: (): ReadonlyArray<ModelText | ModelReasoning | ModelToolCall> =>
      content.filter(
        (part) => part.type === 'tool-call' || part.text !== '' || part.providerData !== undefined,
      ),
  };
}
