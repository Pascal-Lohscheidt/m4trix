import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ emit }) => emit(Answer.make({ text: 'Hi' })));
const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(assistant).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Answer);
});
const app = await network.start();

// #region catch
import { InvalidEventError, NetworkStoppedError, RunEndedError } from '@m4trix/core';

/** Answers a question as JSON, without a stream. */
export async function ask(body: unknown): Promise<Response> {
  try {
    return Response.json(await app.run(Question.fromJson(body), { until: Answer }));
  } catch (error) {
    if (error instanceof InvalidEventError) {
      return Response.json({ issues: error.issues }, { status: 400 });
    }
    if (error instanceof NetworkStoppedError) return Response.json(error, { status: error.status });
    if (error instanceof RunEndedError) console.error(error.runId, error.outcome, error.cause);
    return Response.json({ error: 'failed' }, { status: 500 });
  }
}
// #endregion catch
