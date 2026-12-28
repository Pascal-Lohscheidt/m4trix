import type { ExposedAPI, StreamFactory } from '../types.js';

/** @internal What makes the streams of a `conversationHandler()`; throws for a handle without it. */
export function conversationStreamsOf(api: ExposedAPI, adapter: string): StreamFactory {
  const { createConversationStream } = api;
  if (!createConversationStream) {
    throw new Error(
      `${adapter}.conversationHandler: the handle has no createConversationStream(). A custom ` +
        'proxy passes on that of createInteractiveStream(), or brings its own',
    );
  }
  return createConversationStream.bind(api);
}

/** @internal `requestToContextId`, which says what a `conversationHandler()` is to follow. */
export function followedBy<TRequest>(
  requestToContextId: ((request: TRequest) => string) | undefined,
  adapter: string,
): (request: TRequest) => string {
  if (!requestToContextId) {
    throw new Error(
      `${adapter}.conversationHandler: ${adapter}.from() needs requestToContextId, which says ` +
        'which conversation a request follows',
    );
  }
  return requestToContextId;
}
