import type { EventMeta } from '../agent-network/agent-network-event.js';
import type { ModelAssistantMessage, ModelToolCall } from '../model/chat-model.js';
import { Conversation, type ConversationState } from './conversation.js';

/** An event before it has a place in a history. */
export type Unbound = { readonly name: string; readonly payload: unknown };
export type StoredChatEvent = Unbound & { readonly meta: EventMeta };

/** The events of one run. */
export const inRun = (runId: string, ...events: Unbound[]): StoredChatEvent[] =>
  events.map((event) => ({ ...event, meta: { runId, contextId: 'chat' } }));

/** Runs one after the other, their events with the ids `e1`, `e2`, … */
export const historyOf = (...runs: StoredChatEvent[][]): StoredChatEvent[] =>
  runs
    .flat()
    .map((event, index) => ({ ...event, meta: { ...event.meta, eventId: `e${index + 1}` } }));

/** The conversation these events make. */
export const conversationOf = (events: ReadonlyArray<StoredChatEvent>): ConversationState =>
  Conversation.applyAll(Conversation.initialState(), events);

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
