// #region agent
import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Message = AgentNetworkEvent.of('message', S.Struct({ text: S.String }));
const Report = AgentNetworkEvent.of('report', S.Struct({ text: S.String }));

const shopper = Agent.of('shopper')
  .listensTo([Message])
  .emits([Report])
  .logic(async ({ triggerEvent, inbox, emit }) => {
    const wishes = [triggerEvent.payload.text];
    for (const wish of wishes) {
      await order(wish);
      // Between two steps: what has the user written meanwhile?
      for (const { payload } of inbox.take()) wishes.push(payload.text);
    }
    emit(Report.make({ text: `Ordered: ${wishes.join(', ')}` }));
  });
// #endregion agent

async function order(_wish: string) {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
  registerAgent(shopper).subscribe(mainChannel).publishTo(mainChannel);
});
const app = await network.start();

// #region run
const chat = { contextId: 'chat-1' };
const first = await app.start(Message.make({ text: 'coffee' }), chat);
const second = await app.start(Message.make({ text: 'milk' }), { ...chat, whenBusy: 'steer' });

console.log(second.runId === first.runId); // true: the shopper took it

for await (const { payload } of first.events([Report])) console.log(payload.text);
// Ordered: coffee, milk
// #endregion run
await app.stop();
