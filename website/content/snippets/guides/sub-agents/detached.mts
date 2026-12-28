// #region events
import { Agent, AgentNetwork, AgentNetworkEvent, ChildRunEnded, S } from '@m4trix/core';

const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ text: S.String }));

const Build = AgentNetworkEvent.of('build', S.Struct({ version: S.String }));
const Built = AgentNetworkEvent.of('built', S.Struct({ image: S.String }));
// #endregion events

// #region agents
const assistant = Agent.of('assistant')
  .listensTo([Message])
  .emits([Build, Reply])
  .logic(async ({ triggerEvent, start, emit }) => {
    const version = triggerEvent.payload.text;
    await start(Build.make({ version }), { until: Built, detached: true, maxDuration: '1 hour' });
    emit(Reply.make({ text: `I have started the build of ${version}.` }));
  });

const reporter = Agent.of('reporter')
  .listensTo([ChildRunEnded])
  .emits([Reply])
  .logic(async ({ triggerEvent, emit }) => {
    const { status, result } = triggerEvent.payload;
    const text = result ? `Done: ${Built.decode(result).payload.image}` : `The build ${status}.`;
    emit(Reply.make({ text }));
  });
// #endregion agents

const builder = Agent.of('builder')
  .listensTo([Build])
  .emits([Built])
  .logic(async ({ triggerEvent, emit }) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    emit(Built.make({ image: `shop:${triggerEvent.payload.version}` }));
  });

const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(assistant).subscribe(mainChannel).publishTo(mainChannel);
  registerAgent(reporter).subscribe(mainChannel).publishTo(mainChannel);
  registerAgent(builder).subscribe(mainChannel).publishTo(mainChannel);
});

// #region run
const app = await network.start();
const chat = { contextId: 'chat-1' };
const replies = app.events(chat, { events: [Reply] }); // of all runs, from now on
const turn = await app.start(Message.make({ text: '2.1' }), chat);

for await (const { payload, meta } of replies) {
  const isOfTurn = meta.runId === turn.runId;
  console.log(isOfTurn ? 'In this turn:' : 'Later:', payload.text);
  if (!isOfTurn) break;
}
await app.stop();
// #endregion run
