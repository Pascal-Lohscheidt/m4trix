// #region model
import { anthropic } from '@ai-sdk/anthropic';
import { openai } from '@ai-sdk/openai';
// #endregion model
// #region agent
import {
  Agent,
  AgentNetworkEvent,
  type ChatModel,
  complete,
  DependencyLayer,
  S,
} from '@m4trix/core/matrix';
// #endregion agent
// #region route
import { AgentNetwork, NextEndpoint, registerSSEStream } from '@m4trix/core/matrix';
// #endregion route
// #region model
import { aiSdkModel, withFallback, withRetry } from '@m4trix/core/matrix';
import { jsonSchema, streamText } from 'ai';

const claude = aiSdkModel({
  model: anthropic('claude-opus-5-5'),
  streamText,
  jsonSchema,
  maxOutputTokens: 4096, // any other setting of streamText
});
// #endregion model

// #region fallback
const gpt = aiSdkModel({ model: openai('gpt-5'), streamText, jsonSchema });

const model = withFallback(
  withRetry(claude, {
    onRetry: ({ error, attempt, delay }) =>
      console.warn(`Attempt ${attempt} failed, next one in ${delay} ms`, error),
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

export const Llm = DependencyLayer.of({
  name: 'Llm',
  config: S.Struct({}),
}).define<{ model: ChatModel }>();

export const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([AnswerDelta, Answer])
  .dependsOn([Llm])
  .logic(async ({ triggerEvent, emit, layers, signal, reportUsage }) => {
    let attempt = 1;
    const { text, usage } = await complete(
      layers.Llm.model,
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
  })
  .produce({});
// #endregion agent

// #region route
const assistantNetwork = AgentNetwork.dependsOn([Llm]).setup(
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
    layers: { Llm: Llm.make({ config: {}, model }) },
  }),
);

export const POST = NextEndpoint.from(api).handler();
// #endregion route
