// #region code
import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  type ChatModel,
  completeModel,
  DependencyLayer,
  S,
} from '@m4trix/core';

export const Outline = AgentNetworkEvent.of('outline', S.Struct({ titles: S.Array(S.String) }));
export const Draft = AgentNetworkEvent.of('draft', S.Struct({ title: S.String }));
export const Section = AgentNetworkEvent.of('section', S.Struct({ text: S.String }));
export const Report = AgentNetworkEvent.of(
  'report',
  S.Struct({ text: S.String, missing: S.Array(S.String) }),
);

export const Llm = DependencyLayer.of({ name: 'Llm' }).define<ChatModel>();

const writer = Agent.of('writer')
  .listensTo([Draft])
  .emits([Section], { reply: true })
  .dependsOn(Llm)
  .parallel(2)
  .logic(async ({ triggerEvent, layers, signal, emit }) => {
    const { title } = triggerEvent.payload;
    const messages = [{ role: 'user' as const, content: `Write about ${title}` }];
    const { text } = await completeModel(layers.Llm, { messages }, { signal });
    emit(Section.make({ text }));
  });

const editor = Agent.of('editor')
  .listensTo([Outline])
  .emits([Draft, Report])
  .logic(async ({ triggerEvent, ask, emit }) => {
    const { titles } = triggerEvent.payload;
    const drafts = await Promise.allSettled(
      titles.map((title) => ask(Draft.make({ title }), Section)),
    );
    const texts = drafts.flatMap((it) => (it.status === 'fulfilled' ? [it.value.text] : []));
    const missing = titles.filter((_, i) => drafts[i]?.status === 'rejected');
    emit(Report.make({ text: texts.join(' '), missing }));
  });

export const network = AgentNetwork.dependsOn(Llm).setup(
  ({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(editor).subscribe(mainChannel).publishTo(mainChannel);
    registerAgent(writer).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(Report);
  },
);
// #endregion code
