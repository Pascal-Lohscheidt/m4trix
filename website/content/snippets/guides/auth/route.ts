import type { RunningNetwork } from '@m4trix/core';
import { ApprovalGiven, network, Question, Search } from './network';

/** Your sign-in: who sent the request, from a session or a token you verified. */
declare function getSession(
  request?: Request,
): Promise<{ userId: string; tenant: string } | undefined>;
const search = Search.make({ query: async () => [] });

// #region auth
import { FetchEndpoint, registerSSEStream } from '@m4trix/core';

const api = network.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Question],
    layers: { Search: search },
    auth: async ({ request }) => {
      const session = await getSession(request);
      if (!session) return { allowed: false, status: 401, message: 'Sign in first' };
      // `id` decides whose history it is; the rest is for your agents and tools.
      return { allowed: true, principal: { id: session.userId, tenant: session.tenant } };
    },
  }),
);

const endpoint = FetchEndpoint.from(api, {
  // Sent by the client, and safe: it is looked up among the conversations of the principal only.
  requestToContextId: (request) => request.headers.get('x-chat-id') ?? crypto.randomUUID(),
});

export const POST = endpoint.handler();
export const DELETE = endpoint.cancelHandler();
// #endregion auth

// #region answer
/** Answers a request of an agent: `{ to: <meta of approval-requested>, approved: true }`. */
export async function PUT(request: Request): Promise<Response> {
  const session = await getSession(request);
  if (!session) return new Response('Sign in first', { status: 401 });

  const { to, approved } = await request.json();
  const taken = await api.reply(to, ApprovalGiven.fromJson({ approved }), {
    principal: { id: session.userId },
  });
  // `false` also when the run belongs to somebody else: nobody learns that it exists.
  return new Response(null, { status: taken ? 204 : 404 });
}
// #endregion answer

declare const app: RunningNetwork;
declare const session: { userId: string; tenant: string };

// #region history
export async function readChat(contextId: string) {
  const { events } = await app
    .history({ contextId, principal: { id: session.userId } })
    .context({ limit: 50 });
  return events;
}
// #endregion history
