import type { ExposedAPI } from '../types.js';
import type { StreamSource } from './start-request.js';

/** @internal What a `conversationHandler()` answers with; throws for a handle that cannot. */
export function conversationsOf(api: ExposedAPI, adapter: string): StreamSource {
  const { createConversationStream, authorize } = api;
  if (!createConversationStream) {
    throw new Error(
      `${adapter}.conversationHandler: the handle has no createConversationStream(). A custom ` +
        'proxy passes on that of createInteractiveStream(), or brings its own',
    );
  }
  return {
    createStream: createConversationStream.bind(api),
    authorize: authorize?.bind(api),
  };
}

/** @internal `requestToContextId`, which says what a `conversationHandler()` is to follow. */
export function followedBy<TRequest>(
  requestToContextId: ((request: TRequest) => string | null | undefined) | undefined,
  adapter: string,
): (request: TRequest) => string | undefined {
  if (!requestToContextId) {
    throw new Error(
      `${adapter}.conversationHandler: ${adapter}.from() needs requestToContextId, which says ` +
        'which conversation a request follows',
    );
  }
  return (request) => requestToContextId(request) ?? undefined;
}
