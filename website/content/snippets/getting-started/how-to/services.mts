// #region layer
import { Agent, AgentNetwork, AgentNetworkEvent, DependencyLayer, S } from '@m4trix/core';

type Order = { id: string; status: string };

/** What the agents need. Not yet how it is done. */
const Orders = DependencyLayer.of({ name: 'Orders' }).define<{
  find(id: string): Promise<Order | undefined>;
}>();
// #endregion layer

const Question = AgentNetworkEvent.of('order-question', S.Struct({ id: S.String }));
const Answer = AgentNetworkEvent.of('order-answer', S.Struct({ text: S.String }));

// #region layer

const orderAgent = Agent.of('orders')
  .listensTo([Question])
  .emits([Answer])
  .dependsOn(Orders)
  .logic(async ({ triggerEvent, layers, emit }) => {
    const order = await layers.Orders.find(triggerEvent.payload.id);
    emit(Answer.make({ text: order?.status ?? 'not found' }));
  });

export const network = AgentNetwork.dependsOn(Orders).setup(({ mainChannel, registerAgent }) => {
  registerAgent(orderAgent).subscribe(mainChannel).publishTo(mainChannel);
});
// #endregion layer

declare const database: { query(sql: string, params: unknown[]): Promise<Order[]> };

// #region make
class OrderTable {
  async find(id: string) {
    const [order] = await database.query('select id, status from orders where id = $1', [id]);
    return order;
  }
}

const app = await network.start({ layers: { Orders: Orders.make(new OrderTable()) } });
// #endregion make

// #region fake
const testApp = await network.start({
  layers: { Orders: Orders.make({ find: async (id) => ({ id, status: 'shipped' }) }) },
});
const { text } = await testApp.run(Question.make({ id: '1042' }), { until: Answer });
// #endregion fake

export { app, text };
