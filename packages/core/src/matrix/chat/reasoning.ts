import type { ModelAssistantMessage, ProviderData } from '../model/chat-model.js';

/**
 * `message` without what the model thought. OpenAI knows the other parts of an answer by ids that
 * are only valid next to that reasoning, so those go too; the parts are then sent in full.
 */
export function withoutReasoning(message: ModelAssistantMessage): ModelAssistantMessage {
  if (typeof message.content === 'string') return message;
  if (!message.content.some((part) => part.type === 'reasoning')) return message;
  return {
    ...message,
    content: message.content
      .filter((part) => part.type !== 'reasoning')
      .map(({ providerData, ...part }) => {
        const kept = providerData && withoutItemIds(providerData);
        return kept ? { ...part, providerData: kept } : part;
      }),
  };
}

function withoutItemIds(data: ProviderData): ProviderData | undefined {
  const kept = Object.entries(data).flatMap(([provider, own]) => {
    if (typeof own !== 'object' || own === null || !('itemId' in own)) return [[provider, own]];
    const { itemId: _, ...rest } = own;
    return Object.keys(rest).length > 0 ? [[provider, rest]] : [];
  });
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}
