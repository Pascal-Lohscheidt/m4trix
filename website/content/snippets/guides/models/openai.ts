import { openai } from '@ai-sdk/openai';
import { aiSdkModel } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

// #region store
export const gpt = aiSdkModel({
  model: openai('gpt-6.3-astra'),
  streamText,
  jsonSchema,
  providerOptions: {
    openai: { store: false, include: ['reasoning.encrypted_content'] },
  },
});
// #endregion store
