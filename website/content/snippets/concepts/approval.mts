import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

const Refund = AgentNetworkEvent.of('refund', S.Struct({ order: S.String, amount: S.Number }));
const Done = AgentNetworkEvent.of('done', S.Struct({ text: S.String }));

// #region agent
const ApprovalNeeded = AgentNetworkEvent.of('approval-needed', S.Struct({ what: S.String }));
const Approval = AgentNetworkEvent.of('approval', S.Struct({ approved: S.Boolean }));

const refunds = Agent.of('refunds')
  .listensTo([Refund])
  .emits([ApprovalNeeded, Done])
  .logic(async ({ triggerEvent, ask, emit }) => {
    const { order, amount } = triggerEvent.payload;
    const { approved } = await ask(
      ApprovalNeeded.make({ what: `Refund ${amount} € for order ${order}` }),
      Approval,
    );
    emit(Done.make({ text: approved ? 'Refunded' : 'Declined' }));
  });
// #endregion agent

const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
  registerAgent(refunds).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Done);
});

const confirmInUi = async (_what: string) => true;

// #region reply
const app = await network.start({ maxDuration: '1 hour' });
const run = await app.start(Refund.make({ order: '1042', amount: 20 }));

for await (const event of run.events([ApprovalNeeded, Done])) {
  if (event.name === 'done') console.log(event.payload.text);
  else {
    const approved = await confirmInUi(event.payload.what);
    await app.reply(event.meta, Approval.make({ approved }));
  }
}
// #endregion reply

await app.stop();
