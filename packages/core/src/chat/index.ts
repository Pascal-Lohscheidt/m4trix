/**
 * `@m4trix/core/chat`: what a page needs to show a chat and to follow it live. An entry point of
 * its own, so that nothing of the runtime (nor `effect`) gets into your browser bundle.
 */
export { applyChatEvent, type ChatEventLike } from '../matrix/chat/apply-chat-event.js';
export { ChatError, type ChatErrorKind } from '../matrix/chat/chat-error.js';
export type {
  ChatAssistantMessage,
  ChatFilePart,
  ChatMessage,
  ChatReasoningPart,
  ChatTextPart,
  ChatToolFilePart,
  ChatToolPart,
  ChatUserMessage,
} from '../matrix/chat/chat-message.js';
export type { ChatRequestOptions } from '../matrix/chat/chat-request.js';
export {
  type Chat,
  type ChatSnapshot,
  type ChatStatus,
  type CreateChatOptions,
  createChat,
} from '../matrix/chat/create-chat.js';
export {
  type FollowedEvent,
  type FollowRunOptions,
  followRun,
} from '../matrix/chat/follow-run.js';
export {
  approvalDecided,
  type ChatFile,
  type ChatStartEvent,
  isRunEnd,
  type RunEndEvent,
  userMessage,
} from '../matrix/chat/page-events.js';
export type { StoredChat } from '../matrix/chat/stored-chat.js';
