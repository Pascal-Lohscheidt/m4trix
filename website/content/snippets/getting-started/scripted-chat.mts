import { AssistantMessage, LoopAgent, S, Tool, UserMessage } from '@m4trix/core';
import { scriptedModel } from '@m4trix/core/testing';

const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order by its number' })
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String }))
  .define(async ({ input }) => ({ status: input.id === '1042' ? 'shipped' : 'not found' }));

// #region model
// Plays these turns, one per model call: first it calls the tool, then it answers.
const model = scriptedModel([
  { toolCalls: [{ toolName: 'find_order', input: { id: '1042' } }] },
  'Your order 1042 has shipped.',
]);

const support = LoopAgent.of('support', { model, tools: [findOrder] });
// #endregion model

const app = await LoopAgent.network(support).start();
const { text } = await app.run(UserMessage.make({ text: 'Where is my order 1042?' }), {
  until: AssistantMessage,
});
console.log(text);
await app.stop();
