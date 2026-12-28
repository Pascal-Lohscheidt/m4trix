import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel, chatEndpoint, LoopAgent } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

const support = LoopAgent.of('support', {
  model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
  system: 'You are the support agent of a book shop.',
});

export const { GET, POST, DELETE } = chatEndpoint(() => LoopAgent.network(support).start());
