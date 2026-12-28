import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel, FetchEndpoint, LoopAgent, registerSSEStream, UserMessage } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

const support = LoopAgent.of('support', {
  model: aiSdkModel({ model: anthropic('claude-opus-5-5'), streamText, jsonSchema }),
  system: 'You are the support agent of a book shop.',
});

const api = LoopAgent.network(support).expose(registerSSEStream({ triggerEvents: [UserMessage] }));

export const POST = FetchEndpoint.from(api).handler();
