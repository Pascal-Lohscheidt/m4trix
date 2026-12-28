import { DependencyLayer } from '@m4trix/core';

interface OrdersClient {
  find(id: string, signal: AbortSignal): Promise<{ total: number }>;
  refund(id: string): Promise<void>;
}
const Orders = DependencyLayer.of({ name: 'Orders' }).define<OrdersClient>();
declare const input: unknown;
declare const orders: OrdersClient;

// #region tool
import { AgentNetworkEvent, S, Tool } from '@m4trix/core';

const Refunding = AgentNetworkEvent.of('refunding', S.Struct({ id: S.String }), {
  transient: true,
});

export const refundOrder = Tool.of({
  name: 'refund_order',
  description: 'Refund an order. Use it only when the customer asked for it.',
})
  .input(S.Struct({ id: S.String.annotate({ description: 'For example A-1042' }) }))
  .output(S.Struct({ refunded: S.Number }))
  .dependsOn(Orders)
  .emits([Refunding])
  .timeout('10 seconds')
  .retry({ times: 2, backoff: { base: '200 millis' } })
  .needsApproval()
  .define(async ({ input, layers, emit, signal }) => {
    emit(Refunding.make({ id: input.id }));
    const { total } = await layers.Orders.find(input.id, signal);
    await layers.Orders.refund(input.id);
    return { refunded: total };
  });
// #endregion tool

// #region get
import { Agent } from '@m4trix/core';

const RefundWanted = AgentNetworkEvent.of('refund-wanted', S.Struct({ id: S.String }));

export const support = Agent.of('support')
  .listensTo([RefundWanted])
  .tools(refundOrder)
  .logic(async ({ triggerEvent, tools }) => {
    const { id } = triggerEvent.payload;
    const { refunded } = await tools.get(refundOrder).execute({ id }, { approved: true });
    console.log(`Refunded ${refunded}`);
  });
// #endregion get

// #region bind
const tool = refundOrder.bind({ layers: { Orders: Orders.make(orders) } });

if (await tool.needsApproval(input)) {
  // … ask somebody, and go on once they said yes …
}
const result = await tool.executeForModel(input, { approved: true });
console.log(result.ok ? result.output.refunded : result.error.message);
// #endregion bind
