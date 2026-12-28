import type { ModelAssistantMessage, ModelMessage, ProviderData } from './chat-model.js';

/**
 * `message` without what the model thought, and without the ids by which OpenAI knows the parts of
 * an answer: those are good only next to that reasoning, for the text as it was, and as long as
 * OpenAI stores it. A part without its id is sent in full. The same object when it has neither.
 */
export function withoutReasoning(message: ModelAssistantMessage): ModelAssistantMessage {
  const { content } = message;
  if (typeof content === 'string') return message;
  if (!content.some((part) => part.type === 'reasoning' || hasItemId(part.providerData))) {
    return message;
  }
  return {
    ...message,
    content: content
      .filter((part) => part.type !== 'reasoning')
      .map(({ providerData, ...part }) => {
        const kept = providerData && withoutItemIds(providerData);
        return kept ? { ...part, providerData: kept } : part;
      }),
  };
}

/** `messages`, each `withoutReasoning`; `undefined` when there is none in them. */
export function withoutAnyReasoning(
  messages: ReadonlyArray<ModelMessage>,
): ReadonlyArray<ModelMessage> | undefined {
  const lean = messages.map((message) =>
    message.role === 'assistant' ? withoutReasoning(message) : message,
  );
  return lean.some((message, index) => message !== messages[index]) ? lean : undefined;
}

const isItem = (own: unknown): own is { readonly itemId: unknown } =>
  typeof own === 'object' && own !== null && 'itemId' in own;

const hasItemId = (data: ProviderData = {}): boolean => Object.values(data).some(isItem);

function withoutItemIds(data: ProviderData): ProviderData | undefined {
  const kept = Object.entries(data).flatMap(([provider, own]) => {
    if (!isItem(own)) return [[provider, own]];
    const { itemId: _, ...rest } = own;
    return Object.keys(rest).length > 0 ? [[provider, rest]] : [];
  });
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}
