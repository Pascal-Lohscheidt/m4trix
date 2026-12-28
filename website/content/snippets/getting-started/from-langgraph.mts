import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

/** Stands for a call of a model. */
const askModel = async (prompt: string) =>
  prompt.startsWith('One word') ? 'Billing' : `(${prompt})`;

// #region agents
const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Billing = AgentNetworkEvent.of('billing', S.Struct({ text: S.String }));
const Technical = AgentNetworkEvent.of('technical', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const router = Agent.of('router')
  .listensTo([Question])
  .emits([Billing, Technical])
  .logic(async ({ triggerEvent, emit }) => {
    const { text } = triggerEvent.payload;
    const topic = await askModel(`One word, billing or technical? ${text}`);
    emit(/billing/i.test(topic) ? Billing.make({ text }) : Technical.make({ text }));
  });

const billing = Agent.of('billing')
  .listensTo([Billing])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: await askModel(`Billing: ${triggerEvent.payload.text}`) }));
  });

const technical = Agent.of('technical')
  .listensTo([Technical])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: await askModel(`Technical: ${triggerEvent.payload.text}`) }));
  });
// #endregion agents

// #region network
const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(router).subscribe(mainChannel).publishTo(mainChannel);
  registerAgent(billing).subscribe(mainChannel).publishTo(mainChannel);
  registerAgent(technical).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Answer);
});

const app = await network.start();
const answer = await app.run(Question.make({ text: 'Why was I charged twice?' }), {
  until: Answer,
  contextId: 'chat-1',
});
console.log(answer.text);
// #endregion network
await app.stop();

declare const graph: {
  invoke(
    input: { text: string },
    options: { signal: AbortSignal; configurable: { thread_id: string } },
  ): Promise<{ answer?: string }>;
};

// #region both
export const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit, signal }) => {
    const { payload, meta } = triggerEvent;
    const { answer = '' } = await graph.invoke(
      { text: payload.text },
      { signal, configurable: { thread_id: meta.contextId } },
    );
    emit(Answer.make({ text: answer }));
  });
// #endregion both
