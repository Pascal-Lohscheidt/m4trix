import type { ChatModel } from '@m4trix/core';
// #region approval
import { LoopAgent, S, Tool } from '@m4trix/core';

// #endregion approval
declare const model: ChatModel;
declare const payBack: (order: string, amount: number) => Promise<string>;

// #region approval
const refund = Tool.of({ name: 'refund', description: 'Gives a customer their money back' })
  .input(S.Struct({ order: S.String, amount: S.Number }))
  .output(S.String)
  .needsApproval(({ amount }, { principal }) => amount > 50 && principal?.role !== 'manager')
  .define(({ input }) => payBack(input.order, input.amount));

export const support = LoopAgent.of('support', { model, tools: [refund] });
// #endregion approval
