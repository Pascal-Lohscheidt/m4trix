import { MessageDiscarded, ReasoningDelta, TextDelta } from '../chat/events.js';
import type {
  ChatModel,
  ModelAssistantMessage,
  ModelFile,
  ModelPart,
  ModelRequest,
  ModelText,
} from '../model/chat-model.js';
import {
  type CompleteOptions,
  collectAnswer,
  completeModel,
  type ModelCompletion,
} from '../model/complete.js';
import { isDeclinedRequest } from '../model/provider-errors.js';
import type { LoopRun } from './loop-run.js';

type Completion = Omit<ModelCompletion, 'toolCalls'>;

/**
 * Calls a model, with a span in the trace and its usage reported. A request that a content filter
 * stopped has an empty answer that says so, like one that the model declined itself.
 */
export async function callModel(
  run: LoopRun,
  model: ChatModel,
  request: ModelRequest,
  callbacks: Pick<CompleteOptions, 'onPart' | 'onRestart'> = {},
): Promise<Completion> {
  const span = run.tracing.startRun('llm', model.id, withoutFiles(request));
  try {
    const completion = await completeModel(model, request, { signal: run.signal, ...callbacks });
    const { finishReason, usage } = completion;
    // The trace finds the runs of the tools by these ids.
    const message = withOwnCallIds(completion.message);
    run.reportUsage(usage);
    await span.end({ message, finishReason, usage });
    return { ...completion, message };
  } catch (error) {
    await span.end(undefined, error instanceof Error ? error : new Error(String(error)));
    if (!isDeclinedRequest(error)) throw error;
    const message = { role: 'assistant' as const, content: [], model: model.id };
    return { message, text: '', finishReason: 'content-filter', usage: { model: model.id } };
  }
}

/**
 * `message` with an id of our own for each call that has none in `own`. By its id a call gets its
 * result, and a yes; but providers may start their count anew in every answer. Theirs stays next to
 * it, because it is the one they want back.
 */
export function withOwnCallIds(
  message: ModelAssistantMessage,
  own: Set<string> = new Set(),
): ModelAssistantMessage {
  if (typeof message.content === 'string') return message;
  const content = message.content.map((part) =>
    part.type !== 'tool-call' || own.delete(part.toolCallId)
      ? part
      : {
          ...part,
          toolCallId: `call_${crypto.randomUUID()}`,
          providerCallId: part.toolCallId,
        },
  );
  return { ...message, content };
}

/**
 * Calls the model for an answer of the turn, which users see while it is written. `checked` gives the
 * message that is stored if the turn is stopped by then.
 */
export async function streamAnswer(
  run: LoopRun,
  model: ChatModel,
  request: ModelRequest,
  checked: (soFar: ModelAssistantMessage) => Promise<ModelAssistantMessage>,
): Promise<Completion & { readonly messageId: string }> {
  let messageId = crypto.randomUUID();
  let soFar = collectAnswer();
  run.drafts(() => ({
    messageId,
    message: checked({ role: 'assistant', content: soFar.content(), model: model.id }),
  }));
  const answering = { ...run, reportUsage: run.reportAnswer };
  const completion = await callModel(answering, model, request, {
    onPart: (part: ModelPart) => {
      if (part.type !== 'finish') soFar.add(part);
      if (part.type !== 'text-delta' && part.type !== 'reasoning-delta') return;
      // Some only bring what the provider wants back.
      if (part.text === '') return;
      const delta = part.type === 'text-delta' ? TextDelta : ReasoningDelta;
      run.emit(delta.make({ messageId, text: part.text }));
    },
    onRestart: () => {
      run.emit(MessageDiscarded.make({ messageId }));
      messageId = crypto.randomUUID();
      soFar = collectAnswer();
    },
  });
  return { ...completion, messageId };
}

/** The request for the trace. Files are in every request after them: their size will do there. */
const withoutFiles = (request: ModelRequest): ModelRequest => ({
  ...request,
  messages: request.messages.map((message) => {
    if (message.role === 'tool') {
      const content = message.content.map((result) =>
        result.content ? { ...result, content: result.content.map(sizeOnly) } : result,
      );
      return { ...message, content };
    }
    return message.role === 'user' && typeof message.content !== 'string'
      ? { ...message, content: message.content.map(sizeOnly) }
      : message;
  }),
});

const sizeOnly = (part: ModelText | ModelFile): ModelText | ModelFile =>
  part.type === 'file' ? { ...part, data: `(${part.data.length} characters)` } : part;
