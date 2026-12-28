import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  type AgentNetworkStore,
  DependencyLayer,
  S,
  Tool,
} from '@m4trix/core';

// #region code
export const RefundWanted = AgentNetworkEvent.of('refund-wanted', S.Struct({ order: S.String }));
export const ApprovalRequested = AgentNetworkEvent.of(
  'approval-requested',
  S.Struct({ order: S.String, amount: S.Number }),
);
export const ApprovalGiven = AgentNetworkEvent.of(
  'approval-given',
  S.Struct({ approved: S.Boolean }),
);
export const RefundDone = AgentNetworkEvent.of('refund-done', S.Struct({ text: S.String }));

export const Orders = DependencyLayer.of({ name: 'Orders' }).define<{
  amountOf(order: string): Promise<number>;
}>();

export const orderAmount = Tool.of({ name: 'order_amount', description: 'What an order cost' })
  .dependsOn(Orders)
  .input(S.Struct({ order: S.String }))
  .output(S.Number)
  .define(({ input, layers }) => layers.Orders.amountOf(input.order));

export const clerk = Agent.of('clerk')
  .listensTo([RefundWanted])
  .emits([ApprovalRequested, RefundDone])
  .dependsOn(Orders)
  .logic(async ({ triggerEvent, layers, history, ask, emit }) => {
    if (await history.latest([RefundDone.name])) {
      emit(RefundDone.make({ text: 'One refund per conversation' }));
      return;
    }
    const { order } = triggerEvent.payload;
    const amount = await layers.Orders.amountOf(order);
    const { approved } = await ask(ApprovalRequested.make({ order, amount }), ApprovalGiven);
    emit(RefundDone.make({ text: approved ? `${amount} refunded` : 'Not refunded' }));
  });

export const createNetwork = (options: { store?: AgentNetworkStore } = {}) =>
  AgentNetwork.dependsOn(Orders).setup(({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(clerk).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(RefundDone);
  }, options);
// #endregion code
