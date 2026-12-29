import type { ChatModel } from '@m4trix/core';

declare const model: ChatModel;
/** Your sign-in: who sent the request, from a session or a token you verified. */
declare function getSession(
  request: Request,
): Promise<{ userId: string; tenant: string } | undefined>;

// #region auth
import { chatEndpoint, LoopAgent } from '@m4trix/core';

const network = LoopAgent.network(LoopAgent.of('support', { model }));

export const { GET, POST, DELETE } = chatEndpoint(() => network.start(), {
  auth: async ({ request }) => {
    const session = await getSession(request);
    if (!session) return { allowed: false, status: 401, message: 'Sign in first' };
    // `id` decides whose chats these are; the rest is for your tools.
    return { allowed: true, principal: { id: session.userId, tenant: session.tenant } };
  },
});
// #endregion auth
