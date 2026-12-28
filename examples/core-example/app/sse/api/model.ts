import { openai } from '@ai-sdk/openai';
import { aiSdkModel, type ChatModel } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';
import { demoModel } from './demo-model';

/** A model of OpenAI, or without a key one that follows a script. */
export const model: ChatModel = process.env.OPENAI_API_KEY
  ? aiSdkModel({
      model: openai(process.env.OPENAI_MODEL ?? 'gpt-5.4'),
      streamText,
      jsonSchema,
      providerOptions: {
        openai: {
          reasoningSummary: 'auto', // what the sidebar shows; without it OpenAI sends no reasoning
          store: false, // the chat is in the store of the network, OpenAI need not keep it
        },
      },
    })
  : demoModel;
