import type { ChatMessage } from './chat-message.js';

/** What a `GET` of `chatEndpoint` answers. */
export type StoredChat = {
  readonly messages: ReadonlyArray<ChatMessage>;
  /**
   * The position in the chat up to which `messages` go: a stream of the whole chat goes on after it
   * (`GET` with `Accept: text/event-stream`, and this as the `Last-Event-ID`).
   */
  readonly after: string;
  /**
   * While a run is going on: the position in it up to which `messages` go, for a stream of that run
   * alone (`followRun`). Where none is, but some wait for their turn: that at which the next one
   * begins.
   */
  readonly lastEventId?: string;
};
