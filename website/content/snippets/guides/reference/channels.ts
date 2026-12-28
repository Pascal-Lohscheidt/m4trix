import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Plan = AgentNetworkEvent.of('plan', S.Struct({ steps: S.Array(S.String) }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const planner = Agent.of('planner')
  .listensTo([Question])
  .emits([Plan])
  .logic(async ({ emit }) => emit(Plan.make({ steps: ['look it up'] })));
const writer = Agent.of('writer')
  .listensTo([Plan])
  .emits([Answer])
  .logic(async ({ emit }) => emit(Answer.make({ text: 'Done' })));

// #region channels
export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const plans = createChannel('plans').events([Plan]);
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());

    registerAgent(planner).subscribe(mainChannel).publishTo(plans);
    registerAgent(writer).subscribe(plans).publishTo(client);
    endsOn(Answer);
  },
);
// #endregion channels
