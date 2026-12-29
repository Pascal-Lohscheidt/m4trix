import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
  });

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(answerer).subscribe(mainChannel).publishTo(client);
    endsOn(Answer);
  },
);

// #region server
import { FetchEndpoint, registerSSEStream } from '@m4trix/core';

const app = await network.start(); // once, when the server starts

/** POST /ask: starts a run and streams it. */
export const ask = FetchEndpoint.from(
  app.expose(registerSSEStream({ triggerEvents: [Question] })),
).handler();

/** POST /digest: starts a run and answers with JSON. */
export async function digest(): Promise<Response> {
  const answer = await app.run(Question.make({ text: 'What is new?' }), { until: Answer });
  return Response.json(answer);
}

// On shutdown: no new runs, and up to 20 seconds for those going on.
process.on('SIGTERM', async () => {
  await app.stop({ drain: '20 seconds' });
  process.exit(0);
});
// #endregion server
