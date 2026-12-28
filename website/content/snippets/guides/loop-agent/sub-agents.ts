import type { ChatModel, ToolSource } from '@m4trix/core';
// #region sub-agent
import { LoopAgent, S, subAgentTool } from '@m4trix/core';
// #endregion sub-agent
// #region stream
import { ApprovalDecided, registerSSEStream, UserMessage } from '@m4trix/core';

// #endregion stream
// #region part
import { type ChatToolPart, inputOf, outputOf } from '@m4trix/core';

// #endregion part
declare const model: ChatModel;
declare const smallModel: ChatModel;
declare const webSearch: ToolSource;

// #region sub-agent
const research = subAgentTool('research', {
  description: 'Looks into a question about a book thoroughly and reports what it found',
  model: smallModel,
  system: 'You research questions about books. Answer in ten sentences at most, with sources.',
  tools: [webSearch],
  maxTokens: 200_000,
});

export const support = LoopAgent.of('support', { model, tools: [research] });
// #endregion sub-agent

// #region output
const compare = subAgentTool('compare_prices', {
  description: 'Finds the shop with the lowest price for a book',
  model: smallModel,
  tools: [webSearch],
  output: S.Struct({ shop: S.String, price: S.Number }),
});
// #endregion output

const network = LoopAgent.network(support);

// #region stream
const api = network.expose(
  registerSSEStream({ triggerEvents: [UserMessage, ApprovalDecided], children: true }),
);
// #endregion stream

// #region part
export function describe(part: ChatToolPart): string {
  const input = inputOf(compare, part);
  if (!input) return part.toolName;
  const best = outputOf(compare, part);
  //    ^?
  return best ? `${best.price} at ${best.shop}` : `Comparing: ${input.task}`;
}
// #endregion part

export { api };
