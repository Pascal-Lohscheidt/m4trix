import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
const Reply = AgentNetworkEvent.of('reply', S.Struct({ text: S.String }));

// #region agent
const echo = Agent.of('echo')
  .listensTo([Message])
  .emits([Reply])
  .logic(async ({ history, emit }) => {
    const { events } = await history.context({ events: [Message] });
    emit(Reply.make({ text: events.map(({ payload }) => payload.text).join(' + ') }));
  });
// #endregion agent

const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(echo).subscribe(mainChannel).publishTo(mainChannel);
});

const app = await network.start();
const say = async (text: string, contextId?: string) =>
  console.log((await app.run(Message.make({ text }), { until: Reply, contextId })).text);

// #region run
await say('coffee', 'chat-1'); // coffee
await say('milk', 'chat-1'); // coffee + milk
await say('tea', 'chat-2'); // tea
await say('sugar'); // sugar
// #endregion run

const Ada = { id: 'u_ada' };
const Bob = { id: 'u_bob' };

// #region principal
const ada = await app.start(Message.make({ text: 'coffee' }), {
  contextId: 'chat-1',
  principal: Ada,
});
await ada.outcome();

const { events } = await app.history({ contextId: 'chat-1', principal: Bob }).context();
console.log(events.length); // 0: that is another chat-1
// #endregion principal

await app.deleteConversation({ contextId: 'chat-1', principal: Ada });
await app.stop();
