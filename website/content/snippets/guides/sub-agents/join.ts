// #region events
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

export const Outline = AgentNetworkEvent.of('outline', S.Struct({ titles: S.Array(S.String) }));
export const Report = AgentNetworkEvent.of(
  'report',
  S.Struct({ text: S.String, missing: S.Array(S.String) }),
);

// One piece of the work, and what comes back for it.
export const Draft = AgentNetworkEvent.of('draft', S.Struct({ title: S.String }));
export const Section = AgentNetworkEvent.of('section', S.Struct({ text: S.String }));
// #endregion events

// #region agents
export const writer = Agent.of('writer')
  .listensTo([Draft])
  .emits([Section], { reply: true })
  .parallel(5) // up to five sections of a report at a time
  .logic(async ({ triggerEvent, emit }) => {
    const { title } = triggerEvent.payload;
    // Your model writes here. For one of the sections, it fails.
    if (title === 'Costs') throw new Error('No numbers to go by');
    emit(Section.make({ text: `All about ${title}.` }));
  });

export const editor = Agent.of('editor')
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
// #endregion agents

// #region wiring
export const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const work = createChannel('work').events([Draft, Section]);
    const client = createChannel('client').events([Report]).proxy(proxy.sse());

    registerAgent(editor).subscribe(mainChannel).publishTo(work).publishTo(client);
    registerAgent(writer).subscribe(work).publishTo(work);

    endsOn(Report);
  },
);
// #endregion wiring

// #region scenario
export const scenario = {
  start: Outline.make({ titles: ['History', 'Costs', 'Outlook'] }),
};
// #endregion scenario
