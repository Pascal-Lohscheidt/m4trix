import type { RunningNetwork } from '@m4trix/core';

declare const app: RunningNetwork;
declare const chatId: string;
declare const userId: string;
declare const toolCallId: string;

// #region mail
import { ApprovalDecided } from '@m4trix/core';

await app.start(ApprovalDecided.make({ toolCallId, approved: true }), {
  contextId: chatId,
  principal: { id: userId }, // whose chat it is
  idempotencyKey: `approval:${toolCallId}`,
});
// #endregion mail
