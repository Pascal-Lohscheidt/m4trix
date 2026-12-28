// #region reasoning
import { anthropic } from '@ai-sdk/anthropic';
import { aiSdkModel } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

export const claude = aiSdkModel({
  model: anthropic('claude-opus-5-5'),
  streamText,
  jsonSchema,
  providerOptions: {
    anthropic: {
      thinking: { type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } },
    },
  },
});
// #endregion reasoning
