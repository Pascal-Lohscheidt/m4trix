import { type ChatEventLike, isWaiting, sentFor } from './apply-chat-event.js';
import type { ChatError } from './chat-error.js';
import type { ChatMessage, ChatToolPart } from './chat-message.js';
import type { patience } from './chat-request.js';
import { ChatEventName, RUN_QUEUED } from './event-names.js';
import type { ChatStartEvent } from './page-events.js';

// This file goes into browser bundles.

/** A message or a decision that has no place among those of the server yet. The page shows it. */
export type Sending = {
  readonly runId: string;
  /** Without the files that are still being read. */
  event: ChatStartEvent;
  /** The id of the event, once the server has said it. */
  eventId?: string;
  /**
   * - `reading`: its files are being read.
   * - `waiting`: for its turn to be sent. Nobody has it.
   * - `posted`: on its way. Nobody knows whether it has arrived.
   * - `lost`: the same, and it is not sent again.
   * - `arrived`: the server has it, but it has not begun, as far as the page knows.
   * - `kept`: a server had it, but that is gone, and no other one takes it. The user was told that it
   *   has arrived, so it stays until one does: `lost` says why none did.
   * - `settled`: `messages` have it, or the user has it back.
   */
  state: 'reading' | 'waiting' | 'posted' | 'lost' | 'arrived' | 'kept' | 'settled';
  /** The user was told that it has arrived. */
  isAccepted?: boolean;
  /** Something was before it when it was sent. */
  isBehind?: boolean;
  /** For how long to go on sending it, until the chat has it. */
  patient?: ReturnType<typeof patience>;
  /** The server may have it, or had it, but the chat did not. */
  lost?: ChatError;
  /** Aborted to hang up: on the request, and on the stream that answers it. */
  line: AbortController;
  /** How stopping it goes, once the user has asked for that: from then on it is not sent (again). */
  stopped?: Promise<unknown>;
  /** For when its state lasts too long. */
  timer?: ReturnType<typeof setTimeout>;
  /** When the page asks what has become of it, in epoch milliseconds. */
  checkAt?: number;
  readonly resolve: () => void;
  readonly reject: (reason: ChatError) => void;
};

/** Whether the server has it, or may have it. */
export const isOpen = ({ state }: Sending): boolean =>
  !['reading', 'waiting', 'kept'].includes(state);

export const isPosted = ({ state }: Sending): boolean => state === 'posted';

/** The server has it, and `messages` do not. */
export const hasArrived = ({ state }: Sending): boolean => state === 'arrived';

export const isKept = ({ state }: Sending): boolean => state === 'kept';

/** The call that is decided; `undefined` for a message. */
export const decidedBy = ({ event }: { readonly event: ChatEventLike }): string | undefined =>
  event.name === ChatEventName.approvalDecided
    ? (event.payload as { toolCallId: string }).toolCallId
    : undefined;

export const callsIn = (messages: ReadonlyArray<ChatMessage>): ChatToolPart[] =>
  messages.flatMap(({ parts }) => [...parts]).filter((part) => part.type === 'tool-call');

/** Whether there is a call with this id that awaits its approval, or is in another `state`. */
export const hasCall = (
  messages: ReadonlyArray<ChatMessage>,
  toolCallId: string | undefined,
  state: ChatToolPart['state'] = 'awaiting-approval',
): boolean =>
  callsIn(messages).some((call) => call.toolCallId === toolCallId && call.state === state);

/** Whether the messages have it. A decision about a call that awaits none (any more) is nothing. */
export function isShown(messages: ReadonlyArray<ChatMessage>, sending: Sending): boolean {
  const toolCallId = decidedBy(sending);
  if (toolCallId !== undefined && !hasCall(messages, toolCallId)) return true;
  return messages.some((message) => sentFor(message) === sending.runId);
}

/** The same, and it does not wait for its turn there. */
export const isIn = (messages: ReadonlyArray<ChatMessage>, sending: Sending): boolean =>
  isShown(
    messages.filter((message) => !isWaiting(message)),
    sending,
  );

/** As an event, for a page that shows it on top of the messages. */
export function shownAs({ event, eventId, runId, isBehind }: Sending): ChatEventLike {
  if (!isBehind || event.name !== ChatEventName.userMessage) return event;
  return { name: RUN_QUEUED, payload: { event }, meta: { runId, causationId: eventId ?? runId } };
}
