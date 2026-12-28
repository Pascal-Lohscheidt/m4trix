import { AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
/** Your model call. */
declare function llm(
  prompt: string,
  options: { signal: AbortSignal },
): Promise<{ text: string; usage: { input: number; output: number; dollars: number } }>;

// #region usage
import { Agent } from '@m4trix/core';

const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit, reportUsage, signal }) => {
    const { text, usage } = await llm(triggerEvent.payload.text, { signal });
    reportUsage({
      model: 'my-model',
      inputTokens: usage.input,
      outputTokens: usage.output,
      costUsd: usage.dollars, // optional, needed for `maxCostUsd`
    });
    emit(Answer.make({ text }));
  });
// #endregion usage

// #region limits
import { AgentNetwork, registerSSEStream } from '@m4trix/core';

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());
    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    endsOn(Answer);
  },
  { maxDepth: 20, maxCostUsd: 0.5 }, // for every run
);

// … for the runs of an app, over those of the network:
const app = await network.start({ maxTokens: 200_000, maxDuration: '2 minutes' });

// … for the runs of one route:
export const api = app.expose(
  registerSSEStream({ channel: 'client', triggerEvents: [Question], idleTimeout: '20 seconds' }),
);

// … for one run:
await app.start(Question.make({ text: 'Write a book' }), { maxDuration: '1 hour' });
// #endregion limits
