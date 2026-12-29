import type { RunningNetwork } from '@m4trix/core';

declare const start: () => Promise<RunningNetwork>;
/** Your sign-in: who sent the request, from a session or a token you verified. */
declare function userOf(
  request: Request,
): Promise<{ id: string; name: string; team: string } | undefined>;
/** Your table of decisions. It keeps the first one for each call. */
declare function saveDecision(decision: {
  toolCallId: string;
  approved: boolean;
  by: string;
}): Promise<void>;

// #region team
import { chatEndpoint } from '@m4trix/core';

export const { GET, POST, DELETE } = chatEndpoint(start, {
  auth: async ({ request }, { event }) => {
    const user = await userOf(request);
    if (!user) return { allowed: false };

    const sent = await event(); // a message, a decision, or nothing
    // The page sends the name with the text: `chat.send(`${user.name}: ${text}`)`.
    if (sent?.name === 'chat.user-message' && !sent.payload.text.startsWith(`${user.name}: `)) {
      return { allowed: false, status: 403, message: 'Begin with your own name' };
    }
    if (sent?.name === 'chat.approval-decided') {
      const { toolCallId, approved } = sent.payload;
      await saveDecision({ toolCallId, approved, by: user.id });
    }
    return { allowed: true, principal: { id: user.team } }; // the chats are those of the team
  },
});
// #endregion team
