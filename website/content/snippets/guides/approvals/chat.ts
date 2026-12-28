import type { ChatEndpointOptions, ChatModel } from '@m4trix/core';

declare const model: ChatModel;
declare const auth: ChatEndpointOptions['auth'];
declare const payBack: (order: string, amount: number) => Promise<string>;

// #region chat
import { chatEndpoint, createInMemoryNetworkStore, LoopAgent, S, Tool } from '@m4trix/core';

const refund = Tool.of({ name: 'refund', description: 'Gives a customer their money back' })
  .input(S.Struct({ order: S.String, amount: S.Number }))
  .output(S.String)
  .needsApproval()
  .define(({ input }) => payBack(input.order, input.amount));

const support = LoopAgent.of('support', { model, tools: [refund] });
const store = createInMemoryNetworkStore(); // in production one that lasts
const network = LoopAgent.network(support, { store, name: 'support' });

export const { GET, POST, DELETE } = chatEndpoint(() => network.start(), { auth });
// #endregion chat
