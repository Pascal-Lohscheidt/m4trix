// #region first
import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel, LoopAgent } from '@m4trix/core';
// #endregion first
// #region tools
import { DependencyLayer, S, Tool } from '@m4trix/core';
// #endregion tools
// #region route
import {
  ApprovalDecided,
  createInMemoryNetworkStore,
  NextEndpoint,
  registerSSEStream,
  UserMessage,
} from '@m4trix/core';
// #endregion route
// #region load
import { applyChatEvent, type ChatMessage, principalNamespace } from '@m4trix/core';
// #endregion load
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
const Orders = DependencyLayer.of({ name: 'Orders', config: S.Struct({}) }).define<{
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

declare const auth: (request: Request) => Promise<{ id: string } | undefined>;
declare const orders: { find(id: string): Promise<{ status: string; total: number }> };

// #region route
const store = createInMemoryNetworkStore(); // in production one that lasts
const shopNetwork = LoopAgent.network(shopSupport, { store });

const api = shopNetwork.expose(
  registerSSEStream({
    triggerEvents: [UserMessage, ApprovalDecided],
    layers: { Orders: Orders.make({ config: {}, find: orders.find }) },
    auth: async ({ request }) => {
      const user = await auth(request as Request);
      return user ? { allowed: true, principal: { id: user.id } } : { allowed: false };
    },
  }),
);

const endpoint = NextEndpoint.from(api, {
  requestToContextId: (request) =>
    new URL(request.url).searchParams.get('chat') ?? crypto.randomUUID(),
});
export const POST = endpoint.handler();
export const DELETE = endpoint.cancelHandler(); // the stop button
// #endregion route

// #region load
export async function loadChat(chatId: string, userId: string) {
  const { events } = await store.readContext({
    contextId: chatId,
    namespace: principalNamespace(userId),
  });
  return events.reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);
}
// #endregion load

export { network };
