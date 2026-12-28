import type { FetchEndpoint } from '@m4trix/core';

declare const endpoint: ReturnType<typeof FetchEndpoint.from>;

// #region route
const follow = endpoint.conversationHandler();

/** Ends each stream after 15 minutes. */
export function GET(request: Request) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15 * 60_000)]);
  return follow(new Request(request, { signal }));
}
// #endregion route
