import type { ChatModel } from '@m4trix/core';

declare const model: ChatModel;
/** Your sign-in: who sent the request, from a session or a token you verified. */
declare function getSession(request: Request): Promise<{ userId: string } | undefined>;

// #region limit
import { chatEndpoint, LoopAgent } from '@m4trix/core';

const network = LoopAgent.network(LoopAgent.of('support', { model }));

const MAX_PER_MINUTE = 60;
const requests = { minute: 0, byUser: new Map<string, number>() };

function isTooMany(userId: string): boolean {
  const minute = Math.floor(Date.now() / 60_000);
  if (minute !== requests.minute) {
    requests.minute = minute;
    requests.byUser.clear();
  }
  const count = (requests.byUser.get(userId) ?? 0) + 1;
  requests.byUser.set(userId, count);
  return count > MAX_PER_MINUTE;
}

export const { GET, POST, DELETE } = chatEndpoint(() => network.start(), {
  auth: async ({ request }) => {
    const session = await getSession(request);
    if (!session) return { allowed: false, status: 401, message: 'Sign in first' };
    // The stop button always works.
    if (request.method !== 'DELETE' && isTooMany(session.userId)) {
      return { allowed: false, status: 429, message: 'Too many requests' };
    }
    return { allowed: true, principal: { id: session.userId } };
  },
});
// #endregion limit
