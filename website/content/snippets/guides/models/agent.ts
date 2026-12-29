// #region model
import { anthropic } from '@ai-sdk/anthropic';
import { openai } from '@ai-sdk/openai';
// #endregion model
// #region agent
import {
  Agent,
  AgentNetworkEvent,
  type ChatModel,
  completeModel,
  DependencyLayer,
  S,
} from '@m4trix/core';
// #endregion agent
// #region route
import { AgentNetwork, FetchEndpoint, registerSSEStream } from '@m4trix/core';
// #endregion route
// #region model
import { aiSdkModel, withFallback, withRetry } from '@m4trix/core';
import { jsonSchema, streamText } from 'ai';

const claude = aiSdkModel({
  model: anthropic('claude-opus-5-5'),
  streamText,
  jsonSchema,
  maxOutputTokens: 4096, // any other setting of streamText
});
// #endregion model

// #region fallback
const gpt = aiSdkModel({ model: openai('gpt-6.3-astra'), streamText, jsonSchema });

const model = withFallback(
  withRetry(claude, {
    onRetry: ({ error, attempt, delayMs }) =>
      console.warn(`Attempt ${attempt} failed, next one in ${delayMs} ms`, error),
  }),
  withRetry(gpt, { attempts: 2 }),
);
// #endregion fallback

// #region agent
export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
/** A piece of the answer while it is written. `attempt` goes up when the model starts over. */
export const AnswerDelta = AgentNetworkEvent.of(
  'answer-delta',
  S.Struct({ attempt: S.Number, text: S.String }),
  { transient: true }, // for the screen, not for the store
);

export const Llm = DependencyLayer.of({ name: 'Llm' }).define<ChatModel>();

export const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([AnswerDelta, Answer])
  .dependsOn(Llm)
  .logic(async ({ triggerEvent, emit, layers, signal, reportUsage }) => {
    let attempt = 1;
    const { text, usage } = await completeModel(
      layers.Llm,
      {
        system: 'Answer in one paragraph.',
        messages: [{ role: 'user', content: triggerEvent.payload.text }],
      },
      {
        signal, // ends the request when the run is stopped
        onText: (text) => emit(AnswerDelta.make({ attempt, text })),
        onRestart: () => {
          attempt += 1;
        },
      },
    );
    reportUsage(usage);
    emit(Answer.make({ text }));
  });
// #endregion agent

// #region route
const assistantNetwork = AgentNetwork.dependsOn(Llm).setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    endsOn(Answer);
  },
);

const api = assistantNetwork.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Question],
    layers: { Llm: Llm.make(model) },
  }),
);

export const POST = FetchEndpoint.from(api).handler();
// #endregion route
