import { AgentNetworkEvent, type ChatModel, S } from '@m4trix/core';

declare const model: ChatModel;
const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Delta = AgentNetworkEvent.of('delta', S.Struct({ text: S.String }), { transient: true });
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String, isWhole: S.Boolean }));

// #region last-words
import { Agent, completeModel } from '@m4trix/core';

const writer = Agent.of('writer')
  .listensTo([Question])
  .emits([Delta, Answer])
  .logic(async ({ triggerEvent, emit, signal }) => {
    const messages = [{ role: 'user' as const, content: triggerEvent.payload.text }];
    let text = '';
    const onText = (piece: string) => {
      text += piece;
      emit(Delta.make({ text: piece }));
    };
    try {
      await completeModel(model, { messages }, { signal, onText });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    // Also after a stop: then it is the half that is there.
    emit(Answer.make({ text, isWhole: !signal.aborted }));
  });
// #endregion last-words
console.log(writer);
