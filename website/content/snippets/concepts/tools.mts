// #region tool
// #endregion tool
// #region loop
import { AssistantMessage, DependencyLayer, LoopAgent, S, Tool, UserMessage } from '@m4trix/core';

// #endregion loop
import { scriptedModel } from '@m4trix/core/testing';

const model = scriptedModel([
  { toolCalls: [{ toolName: 'find_order', input: { id: '1042' } }] },
  'It has shipped.',
]);

// #region tool
const Orders = DependencyLayer.of({ name: 'Orders' }).define<{
  find(id: string, customer?: string): Promise<{ status: string } | undefined>;
}>();

const findOrder = Tool.of({
  name: 'find_order',
  description: 'Looks up an order of the user by its number',
})
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String }))
  .dependsOn(Orders)
  .define(async ({ input, layers, principal }) => {
    const order = await layers.Orders.find(input.id, principal?.id);
    if (!order) throw new Error('This user has no such order. Ask for the number again.');
    return { status: order.status };
  });
// #endregion tool

// #region loop
const support = LoopAgent.of('support', { model, tools: [findOrder] });

const app = await LoopAgent.network(support).start({
  layers: { Orders: Orders.make({ find: async () => ({ status: 'shipped' }) }) },
});

const { text } = await app.run(UserMessage.make({ text: 'Where is my order 1042?' }), {
  until: AssistantMessage,
});
// #endregion loop
console.log(text);
await app.stop();
