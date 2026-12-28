import { Agent, AgentNetwork } from '@m4trix/core';
import { Draft, Outline, Report, Section, writer } from './join';

/** Your call for the picture on the cover. It takes a while. */
export const paintCover = () =>
  new Promise<string>((resolve) => setTimeout(resolve, 300, 'cover.png'));

export const editor = Agent.of('editor')
  .listensTo([Outline])
  .emits([Draft, Report])
  // #region later
  .logic(async ({ triggerEvent, ask, emit }) => {
    const { titles } = triggerEvent.payload;
    const drafts = Promise.all(titles.map((title) => ask(Draft.make({ title }), Section)));
    drafts.catch(() => {}); // it may fail before anybody awaits it

    const cover = await paintCover();
    const texts = (await drafts).map(({ text }) => text); // an error still arrives here
    emit(Report.make({ text: `${cover} ${texts.join(' ')}`, missing: [] }));
  });
// #endregion later

export const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(editor).subscribe(mainChannel).publishTo(mainChannel);
  registerAgent(writer).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Report);
});
