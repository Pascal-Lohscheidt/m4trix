import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

// Events: the messages of your network, each with a schema.
export const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
export const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// An agent: which events it gets, which it may emit, and what it does.
const answerer = Agent.of('answerer')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
  });

// The network: who listens where, and where their events go.
const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
});

const app = await network.start();
const { text } = await app.run(Question.make({ text: 'Hi' }), { until: Answer });
console.log(text);
await app.stop();
