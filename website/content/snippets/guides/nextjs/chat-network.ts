// #region network
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
  });

export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());
    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    endsOn(Answer); // the answer ends the run, and with it the response
  },
);
// #endregion network
