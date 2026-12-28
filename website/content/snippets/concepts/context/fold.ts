// #region fold
import { AgentNetworkEvent, ContextFold, S } from '@m4trix/core';

export const Prompt = AgentNetworkEvent.of('prompt', S.Struct({ text: S.String }));
export const Reply = AgentNetworkEvent.of('reply', S.Struct({ text: S.String }));

const Turn = S.Struct({ role: S.Literals(['user', 'assistant']), text: S.String });

export const Conversation = ContextFold.of('conversation', { state: S.Array(Turn) })
  .initial(() => [])
  .on(Prompt, (turns, { payload }) => [...turns, { role: 'user', text: payload.text }])
  .on(Reply, (turns, { payload }) => [...turns, { role: 'assistant', text: payload.text }]);
// #endregion fold

// #region agent
import { Agent, DependencyLayer, type FoldReadStateOf } from '@m4trix/core';

type Turns = FoldReadStateOf<typeof Conversation>;

export const Llm = DependencyLayer.of({ name: 'Llm' }).define<{
  reply(turns: Turns, signal: AbortSignal): Promise<string>;
}>();

export const assistant = Agent.of('assistant')
  .listensTo([Prompt])
  .emits([Reply])
  .dependsOn(Llm)
  .folds([Conversation])
  .logic(async ({ folds, emit, layers, signal }) => {
    const turns = await folds.conversation(); // the new prompt is in it
    emit(Reply.make({ text: await layers.Llm.reply(turns, signal) }));
  });
// #endregion agent

// #region run-scope
const StepDone = AgentNetworkEvent.of('step-done', S.Struct({ step: S.String }));

const Steps = ContextFold.of('steps', { scope: 'run' })
  .initial(() => 0)
  .on(StepDone, (steps) => steps + 1);

export const stepLimit = Agent.of('step-limit')
  .listensTo([StepDone])
  .folds([Steps])
  .logic(async ({ folds, fail }) => {
    if ((await folds.steps()) > 20) fail(new Error('More than 20 steps'));
  });
// #endregion run-scope

// #region test
const turns = Conversation.applyAll(Conversation.initialState(), [
  Prompt.makeBound({}, { text: 'Hi' }),
  Reply.makeBound({}, { text: 'Hello!' }),
]);
// [{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Hello!' }]
// #endregion test

export { StepDone, turns };
