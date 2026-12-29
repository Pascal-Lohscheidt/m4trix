import type { RunningNetwork } from '@m4trix/core';

declare const start: () => Promise<RunningNetwork>;
declare function userOf(
  request: Request,
): Promise<{ id: string; team: string; isManager: boolean } | undefined>;

// #region some
import { chatEndpoint } from '@m4trix/core';

export const { GET, POST, DELETE } = chatEndpoint(start, {
  auth: async ({ request }, { event }) => {
    const user = await userOf(request); // your sign-in
    if (!user) return { allowed: false };

    const sent = await event(); // what the run would begin with
    if (sent?.name === 'chat.approval-decided' && !user.isManager) {
      return { allowed: false, status: 403, message: 'Only managers decide' };
    }
    // The chats of a team, so that its managers find them.
    return { allowed: true, principal: { id: user.team } };
  },
});
// #endregion some
