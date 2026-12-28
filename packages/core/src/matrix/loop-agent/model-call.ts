import type { ChatModel, ModelPart, ModelRequest } from '../model/chat-model.js';
import { type CompleteOptions, complete, type ModelCompletion } from '../model/complete.js';
import { MessageDiscarded, ReasoningDelta, TextDelta } from '../chat/events.js';
import type { LoopRun } from './loop-run.js';

/** Calls a model, with a span in the trace and its usage reported. */
export async function callModel(
  run: LoopRun,
  model: ChatModel,
  request: ModelRequest,
  callbacks: Pick<CompleteOptions, 'onPart' | 'onRestart'> = {},
): Promise<ModelCompletion> {
  const span = run.tracing.startRun('llm', model.id, withoutFiles(request));
  try {
    const completion = await complete(model, request, { signal: run.signal, ...callbacks });
    const { message, finishReason, usage } = completion;
    run.reportUsage(usage);
    await span.end({ message, finishReason, usage });
    return completion;
  } catch (error) {
    await span.end(undefined, error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

/** Calls the model for an answer of the turn, which users see while it is written. */
export async function streamAnswer(
  run: LoopRun,
  model: ChatModel,
  request: ModelRequest,
): Promise<ModelCompletion & { readonly messageId: string }> {
  let messageId = crypto.randomUUID();
  const completion = await callModel(run, model, request, {
    onPart: (part: ModelPart) => {
      if (part.type !== 'text-delta' && part.type !== 'reasoning-delta') return;
      // Some only bring what the provider wants back.
      if (part.text === '') return;
      const delta = part.type === 'text-delta' ? TextDelta : ReasoningDelta;
      run.emit(delta.make({ messageId, text: part.text }));
    },
    onRestart: () => {
      run.emit(MessageDiscarded.make({ messageId }));
      messageId = crypto.randomUUID();
    },
  });
  return { ...completion, messageId };
}

/** The request for the trace. Files are in every request after them: their size will do there. */
const withoutFiles = (request: ModelRequest): ModelRequest => ({
  ...request,
  messages: request.messages.map((message) =>
    message.role !== 'user' || typeof message.content === 'string'
      ? message
      : {
          ...message,
          content: message.content.map((part) =>
            part.type === 'file' ? { ...part, data: `(${part.data.length} characters)` } : part,
          ),
        },
  ),
});
