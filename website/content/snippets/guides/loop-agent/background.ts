import type { ChatModel, ToolSource } from '@m4trix/core';
// #region background
import { LoopAgent, subAgentTool } from '@m4trix/core';
// #endregion background
import type { Chat, ChatToolPart } from '@m4trix/core/chat';

declare const model: ChatModel;
declare const smallModel: ChatModel;
declare const webSearch: ToolSource;
declare const chat: Chat;
declare const part: ChatToolPart;

// #region background
const research = subAgentTool('research', {
  description: 'Looks into a question about a book thoroughly. This takes some minutes',
  model: smallModel,
  tools: [webSearch],
  background: true,
  maxDuration: '30 minutes',
});

export const support = LoopAgent.of('support', { model, tools: [research] });
// #endregion background

// #region stop
if (part.background === 'running') await chat.stop({ toolCallId: part.toolCallId });
// #endregion stop
