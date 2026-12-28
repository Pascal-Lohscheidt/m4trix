import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

// #region ask
const Lookup = AgentNetworkEvent.of('lookup', S.Struct({ topic: S.String }));
const Found = AgentNetworkEvent.of('found', S.Struct({ facts: S.Array(S.String) }));

const researcher = Agent.of('researcher')
  .listensTo([Lookup])
  .emits([Found], { reply: true }) // only for whoever asks
  .logic(async ({ triggerEvent, emit }) => {
    emit(Found.make({ facts: [`${triggerEvent.payload.topic} is a city`] }));
  });

const writer = Agent.of('writer')
  .listensTo([Question])
  .emits([Lookup, Answer])
  .logic(async ({ triggerEvent, ask, emit }) => {
    const { facts } = await ask(Lookup.make({ topic: triggerEvent.payload.text }), Found, {
      timeout: '30 seconds',
    });
    emit(Answer.make({ text: facts.join('. ') }));
  });
// #endregion ask

const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(researcher).subscribe(mainChannel).publishTo(mainChannel);
  registerAgent(writer).subscribe(mainChannel).publishTo(mainChannel);
});

const app = await network.start();
console.log(await app.run(Question.make({ text: 'Bern' }), { until: Answer }));
await app.stop();
