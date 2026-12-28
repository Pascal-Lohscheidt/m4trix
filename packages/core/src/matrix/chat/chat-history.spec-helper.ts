import type { EventMeta } from '../agent-network/agent-network-event.js';
import { childContextPrefix } from '../agent-network/child-context.js';
import type { ModelAssistantMessage, ModelToolCall } from '../model/chat-model.js';
import type { ChatMessage } from './chat-message.js';
import { Conversation, type ConversationState } from './conversation.js';

/** An event before it has a place in a history. */
export type Unbound = { readonly name: string; readonly payload: unknown };
export type StoredChatEvent = Unbound & { readonly meta: EventMeta };

/** The events of one run. */
export const inRun = (runId: string, ...events: Unbound[]): StoredChatEvent[] =>
  events.map((event) => ({ ...event, meta: { runId, contextId: 'chat' } }));

/** A message that another agent of the run asks with `ask`: its request has one id for both. */
export const asks = (runId: string, id: string, message: Unbound): StoredChatEvent[] =>
  inRun(runId, message).map(({ meta, ...event }) => ({
    ...event,
    meta: { ...meta, eventId: id, correlationId: id },
  }));

/** What an agent says in the run while it handles the event `causationId`. */
export const saidFor = (
  runId: string,
  causationId: string,
  ...events: Unbound[]
): StoredChatEvent[] =>
  inRun(runId, ...events).map(({ meta, ...event }) => ({
    ...event,
    meta: { ...meta, causationId },
  }));

/** The events of a run begun by a call, `run/call`: it has a conversation of its own. */
export const inChild = (runId: string, call: string, ...events: Unbound[]): StoredChatEvent[] => {
  const [parentRunId, toolCallId] = call.split('/');
  const contextId = `${childContextPrefix('chat')}${toolCallId}/${runId}`;
  const meta = { runId, contextId, parentRunId };
  return events.map((event) => ({ ...event, meta }));
};

/** Events of a run that a tool call began to go on without it: it names no parent. */
export const inDetached = (runId: string, toolCallId: string, ...events: Unbound[]) =>
  inChild(runId, `/${toolCallId}`, ...events).map((event) => {
    const { parentRunId: _none, ...meta } = event.meta ?? {};
    return { ...event, meta };
  });

/** Runs one after the other, their events with the ids `e1`, `e2`, … where they have none. */
export const historyOf = (...runs: StoredChatEvent[][]): StoredChatEvent[] =>
  runs
    .flat()
    .map((event, index) => ({ ...event, meta: { eventId: `e${index + 1}`, ...event.meta } }));

/** The conversation these events make. */
export const conversationOf = (events: ReadonlyArray<StoredChatEvent>): ConversationState =>
  Conversation.applyAll(Conversation.initialState(), events);

/** What a page shows without what is live only: the messages of sub-agents. */
export const withoutSubAgents = (
  messages: ReadonlyArray<ChatMessage>,
): ReadonlyArray<ChatMessage> =>
  messages.map((message) =>
    message.role === 'user'
      ? message
      : {
          ...message,
          parts: message.parts.map((part) => {
            if (part.type !== 'tool-call') return part;
            const { messages: _, ...stored } = part;
            return stored;
          }),
        },
  );

export const call = (toolCallId: string, input: unknown = {}): ModelToolCall => ({
  type: 'tool-call',
  toolCallId,
  toolName: 'refund',
  input,
});

export const says = (text: string, ...calls: ModelToolCall[]): ModelAssistantMessage => ({
  role: 'assistant',
  content: [...(text === '' ? [] : [{ type: 'text' as const, text }]), ...calls],
});
