// #region basic
import { Agent, AgentNetworkEvent, S } from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

export const echo = Agent.of('echo')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit }) => {
    emit(Answer.make({ text: `Echo: ${triggerEvent.payload.text}` }));
  });
// #endregion basic

// #region logger
import type { Envelope } from '@m4trix/core';

export const logger = Agent.of('logger').logic(async ({ triggerEvent }) => {
  const event: Envelope = triggerEvent; // any event: TypeScript cannot know which
  console.log(event.name, event.payload);
});
// #endregion logger

// #region params
const translator = Agent.of('translator')
  .params(S.Struct({ language: S.String }))
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ params, triggerEvent, emit }) => {
    emit(Answer.make({ text: `(${params.language}) ${triggerEvent.payload.text}` }));
  });

export const toGerman = translator.produce({ language: 'de' }, { name: 'to-german' });
export const toFrench = translator.produce({ language: 'fr' }, { name: 'to-french' });
// #endregion params
