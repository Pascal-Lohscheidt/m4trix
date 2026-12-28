import { anthropic } from '@ai-sdk/anthropic';
import { AssistantMessage, aiSdkModel, LoopAgent, S, Tool, UserMessage } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

// A tool: what it takes, what it returns, and what it does.
const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order by its number' })
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String }))
  .define(async ({ input }) => ({ status: input.id === '1042' ? 'shipped' : 'not found' }));

// The agent: it calls the model and the tools until it has an answer.
const support = LoopAgent.of('support', {
  model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
  system: 'You are the support agent of a book shop.',
  tools: [findOrder],
});

const app = await LoopAgent.network(support).start();
const { text } = await app.run(UserMessage.make({ text: 'Where is my order 1042?' }), {
  until: AssistantMessage,
});
console.log(text);
await app.stop();
