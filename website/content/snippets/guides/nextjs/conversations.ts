/** Your sign-in: who sent the request. */
declare function getUser(request?: Request): Promise<{ id: string } | undefined>;

// #region route
import { FetchEndpoint, registerSSEStream } from '@m4trix/core';
import { network, Question } from '@/lib/chat-network';

const api = network.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Question],
    auth: async ({ request }) => {
      const user = await getUser(request);
      return user
        ? { allowed: true, principal: { id: user.id } }
        : { allowed: false, status: 401, message: 'Sign in first' };
    },
  }),
);

const endpoint = FetchEndpoint.from(api, {
  requestToContextId: (request) =>
    new URL(request.url).searchParams.get('chat') ?? crypto.randomUUID(),
});

export const POST = endpoint.handler();
export const DELETE = endpoint.cancelHandler();
// #endregion route
