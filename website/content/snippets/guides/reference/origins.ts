import type { ChatEndpointOptions, RunningNetwork } from '@m4trix/core';

declare const start: () => Promise<RunningNetwork>;
declare const auth: ChatEndpointOptions['auth'];

// #region cors
import { chatEndpoint, type FetchHandler } from '@m4trix/core';

const chat = chatEndpoint(start, { auth });

/** Lets in the pages of one other origin, with the cookies of their users. */
const cors = {
  'Access-Control-Allow-Origin': 'https://app.example.com',
  'Access-Control-Allow-Credentials': 'true',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE',
  'Access-Control-Allow-Headers': 'content-type, last-event-id, if-none-match, idempotency-key',
  'Access-Control-Expose-Headers': 'etag, retry-after',
};

function withCors(route: FetchHandler): FetchHandler {
  return async (request) => {
    const response = await route(request);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  };
}

export const GET = withCors(chat.GET);
export const POST = withCors(chat.POST);
export const DELETE = withCors(chat.DELETE);
/** What the browser asks before it sends any of them. */
export const OPTIONS = () => new Response(null, { status: 204, headers: cors });
// #endregion cors
