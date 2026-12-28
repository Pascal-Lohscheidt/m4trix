/**
 * `@m4trix/core/chat`: what a page needs to show a chat and to follow it live. An entry point of
 * its own, so that nothing of the runtime (nor `effect`) gets into your browser bundle.
 */
export { applyChatEvent, type ChatEventLike } from '../matrix/chat/apply-chat-event.js';
export type {
  ChatAssistantMessage,
  ChatFilePart,
  ChatMessage,
  ChatReasoningPart,
  ChatTextPart,
  ChatToolPart,
  ChatUserMessage,
} from '../matrix/chat/chat-message.js';
