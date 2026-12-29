// #region code
import {
  type AgentNetworkStore,
  type ChatModel,
  DependencyLayer,
  LoopAgent,
  S,
  subAgentTool,
  Tool,
} from '@m4trix/core';

export const Models = DependencyLayer.of({ name: 'Models' }).define<{
  main: ChatModel;
  small: ChatModel;
}>();

export const Shop = DependencyLayer.of({ name: 'Shop' }).define<{
  find(id: string): Promise<{ status: string }>;
  payBack(id: string): Promise<string>;
}>();

const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order' })
  .dependsOn(Shop)
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String }))
  .define(({ input, layers }) => layers.Shop.find(input.id));

const refund = Tool.of({ name: 'refund', description: 'Pays an order back' })
  .dependsOn(Shop)
  .input(S.Struct({ id: S.String }))
  .output(S.String)
  .needsApproval()
  .define(({ input, layers }) => layers.Shop.payBack(input.id));

const research = subAgentTool('research', {
  description: 'Finds out why an order is late',
  dependsOn: [Models],
  model: ({ layers }) => layers.Models.small,
  tools: [findOrder],
});

export const support = LoopAgent.of('support', {
  dependsOn: [Models],
  model: ({ layers }) => layers.Models.main,
  summaryModel: ({ layers }) => layers.Models.small,
  tools: [findOrder, refund, research],
  maxSteps: 5,
});

export const createNetwork = (options: { store?: AgentNetworkStore; maxTokens?: number } = {}) =>
  LoopAgent.network(support, options);
// #endregion code
