import { type ClientFailure, tellResult } from '../io/client-errors.js';
import type { ChatEventLike } from './apply-chat-event.js';
import type { ChatMessage } from './chat-message.js';
import type { ConversationEntry, ConversationState } from './conversation.js';
import { ChatEventName, RunEndName } from './event-names.js';
import { foldChatEvents } from './fold-chat-events.js';

/** What `chatMessages` takes besides the conversation. */
export type ChatMessagesOptions = {
  /**
   * What the page reads in place of an error that a tool threw, as in `registerSSEStream`. A general
   * sentence without it. For a screen that only you see: `({ message }) => message`.
   */
  readonly errorMessage?: (failure: ClientFailure) => string;
  /** Whether the page gets the files that tools returned, as in `registerSSEStream`. */
  readonly toolFiles?: boolean;
};

/**
 * The conversation as a page shows it: one entry per user message, one for what the agent said and
 * did after it. JSON, so your server can send it. In the browser, `applyChatEvent` goes on from it.
 */
export function chatMessages(
  { segments }: ConversationState,
  options: ChatMessagesOptions = {},
): ReadonlyArray<ChatMessage> {
  const events = segments.flatMap(({ id, data }) => eventsOf(id, data));
  return foldChatEvents(events.map((event) => tellResult(event, options)));
}

/** The events an entry was folded from: so there is one place that says how a chat looks. */
function eventsOf(id: string, entry: ConversationEntry): ChatEventLike[] {
  const { runId, contextId } = entry;
  const meta = { eventId: id, runId, contextId };
  switch (entry.kind) {
    case 'user': {
      const { sentAs } = entry;
      const sent = { name: ChatEventName.userMessage, payload: entry, meta: { ...meta, sentAs } };
      return [sent, ...cutOffOf(entry)];
    }
    case 'task':
      return [{ name: ChatEventName.taskFinished, payload: entry, meta }];
    case 'answer':
      return [{ name: ChatEventName.assistantMessage, payload: { ...entry, messageId: id }, meta }];
    case 'step': {
      const decidedIn = { runId: entry.decidedIn ?? runId, contextId };
      return [
        { name: ChatEventName.assistantStep, payload: { ...entry, messageId: id }, meta },
        { name: ChatEventName.approvalRequested, payload: { calls: entry.approvals } },
        ...entry.approvals.flatMap(({ toolCallId, decision }) => {
          const payload = { toolCallId, ...decision };
          return decision
            ? [{ name: ChatEventName.approvalDecided, payload, meta: decidedIn }]
            : [];
        }),
        ...entry.results.map((payload) => ({ name: ChatEventName.toolFinished, payload })),
        ...cutOffOf(entry),
      ];
    }
  }
}

/** The end of the run that did not get further than this entry. */
const cutOffOf = ({
  cutOff,
}: Extract<ConversationEntry, { kind: 'user' | 'step' }>): ChatEventLike[] =>
  cutOff ? [{ name: RunEndName[cutOff.status], meta: { runId: cutOff.runId } }] : [];
