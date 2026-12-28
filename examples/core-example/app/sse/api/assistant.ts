import { LoopAgent, S, Tool } from '@m4trix/core';
import { model } from './model';

const Order = S.Struct({ id: S.String, book: S.String, price: S.Number, status: S.String });

/** Stands in for the database of the shop. */
const orders = new Map<string, typeof Order.Type>([
  ['1001', { id: '1001', book: 'A Wizard of Earthsea', price: 12, status: 'delivered' }],
  ['1002', { id: '1002', book: 'The Dispossessed', price: 18, status: 'on its way' }],
]);

function orderOf(id: string) {
  const order = orders.get(id);
  // The model gets the message, and can tell the user or try something else.
  if (!order) throw new Error(`There is no order ${id}`);
  return order;
}

const orderNumber = S.String.annotate({ description: 'The number of the order, such as 1001' });

const findOrder = Tool.of({ name: 'find_order', description: 'Looks up an order by its number' })
  .input(S.Struct({ id: orderNumber }))
  .output(Order)
  .define(({ input }) => orderOf(input.id));

const refundOrder = Tool.of({
  name: 'refund_order',
  description: 'Pays the price of an order back',
})
  .input(S.Struct({ id: orderNumber }))
  .output(Order)
  .needsApproval() // runs once the user has said yes; a function can say which calls need that
  .define(({ input }) => {
    const refunded = { ...orderOf(input.id), status: 'refunded' };
    orders.set(refunded.id, refunded);
    return refunded;
  });

export const assistant = LoopAgent.of('assistant', {
  model,
  system: 'You are the support agent of a book shop. The customer has the orders 1001 and 1002.',
  tools: [findOrder, refundOrder],
});
