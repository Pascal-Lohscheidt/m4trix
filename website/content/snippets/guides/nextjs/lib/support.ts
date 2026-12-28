import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel, LoopAgent, S, Tool } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order by its number' })
  .input(S.Struct({ id: S.String }))
  .output(S.Struct({ status: S.String }))
  .define(async ({ input }) => ({ status: input.id === '1042' ? 'shipped' : 'not found' }));

export const support = LoopAgent.of('support', {
  model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
  system: 'You are the support agent of a book shop.',
  tools: [findOrder],
});
