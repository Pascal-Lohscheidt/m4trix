import { applyChatEvent, type ChatEventLike } from './apply-chat-event.js';
import type { ChatMessage } from './chat-message.js';
import type { ConversationEntry, ConversationState } from './conversation.js';
import { ChatEventName } from './event-names.js';

/**
 * The conversation as a page shows it: one entry per user message, one for what the agent said and
 * did after it. JSON, so your server can send it. In the browser, `applyChatEvent` goes on from it.
 */
export function chatMessages({ segments }: ConversationState): ReadonlyArray<ChatMessage> {
  return segments
    .flatMap(({ id, data }) => eventsOf(id, data))
    .reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);
}

/** The events an entry was folded from: so there is one place that says how a chat looks. */
function eventsOf(id: string, entry: ConversationEntry): ChatEventLike[] {
  switch (entry.kind) {
    case 'user':
      return [{ name: ChatEventName.userMessage, payload: entry, meta: { eventId: id } }];
    case 'answer':
      return [{ name: ChatEventName.assistantMessage, payload: { ...entry, messageId: id } }];
    case 'step':
      return [
        { name: ChatEventName.assistantStep, payload: { ...entry, messageId: id } },
        { name: ChatEventName.approvalRequested, payload: { calls: entry.approvals } },
        ...entry.approvals.flatMap(({ toolCallId, decision }) =>
          decision
            ? [{ name: ChatEventName.approvalDecided, payload: { toolCallId, ...decision } }]
            : [],
        ),
        ...entry.results.map((payload) => ({ name: ChatEventName.toolFinished, payload })),
      ];
  }
}
