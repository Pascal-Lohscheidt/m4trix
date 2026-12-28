import type { ChatMessage } from './chat-message.js';

/** What a `GET` of `chatEndpoint` answers. */
export type StoredChat = {
  readonly messages: ReadonlyArray<ChatMessage>;
  /** While a run is going on: the position in it up to which `messages` go (`Last-Event-ID`). */
  readonly lastEventId?: string;
};
