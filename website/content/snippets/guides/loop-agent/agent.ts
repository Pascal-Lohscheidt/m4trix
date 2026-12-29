// #region first
import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel, LoopAgent } from '@m4trix/core';
// #endregion first
// #region tools
import { DependencyLayer, S, Tool } from '@m4trix/core';
// #endregion tools
// #region route
import { chatEndpoint, createInMemoryNetworkStore } from '@m4trix/core';
// #endregion route
// #region first
import { jsonSchema, streamText } from 'ai';

const model = aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema });

const support = LoopAgent.of('support', {
  model,
  system: 'You are the support agent of a book shop.',
});

const network = LoopAgent.network(support);
// #endregion first

// #region tools
const Orders = DependencyLayer.of({ name: 'Orders' }).define<{
  find(id: string): Promise<{ status: string; total: number }>;
}>();

const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order by its number' })
  .dependsOn(Orders)
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String, total: S.Number }))
  .define(({ input, layers }) => layers.Orders.find(input.id));

export const shopSupport = LoopAgent.of('support', {
  model,
  system: 'You are the support agent of a book shop.',
  tools: [findOrder],
});
// #endregion tools

declare const userOf: (request: Request) => Promise<{ id: string } | undefined>;
declare const orders: { find(id: string): Promise<{ status: string; total: number }> };

// #region route
const store = createInMemoryNetworkStore(); // in production one that lasts
const shopNetwork = LoopAgent.network(shopSupport, { store });

export const { GET, POST, DELETE } = chatEndpoint(
  () => shopNetwork.start({ layers: { Orders: Orders.make(orders) } }),
  {
    auth: async ({ request }) => {
      const user = await userOf(request); // your sign-in
      return user ? { allowed: true, principal: { id: user.id } } : { allowed: false };
    },
  },
);
// #endregion route

export { network };
