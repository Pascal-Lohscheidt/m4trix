import type { AgentNetworkStore, UsageReport } from '@m4trix/core';

type Call = { idempotencyKey: string; signal: AbortSignal };
declare const payments: {
  charge(order: { orderId: string; amount: number }, call: Call): Promise<{ id: string }>;
  refund(order: { orderId: string }, call: Call): Promise<{ id: string }>;
};
declare const mails: {
  send(mail: { to: string; text: string }, call: Call): Promise<unknown>;
};
declare const model: {
  write(prompt: string): Promise<{ text: string; usage: UsageReport }>;
};
declare function rolesOf(userId: string): Promise<string[]>;
declare const store: AgentNetworkStore;

// #region payment
import { Agent, AgentNetworkEvent, S } from '@m4trix/core';

const OrderPlaced = AgentNetworkEvent.of(
  'order-placed',
  S.Struct({ orderId: S.String, amount: S.Number }),
);
const OrderPaid = AgentNetworkEvent.of(
  'order-paid',
  S.Struct({ orderId: S.String, receipt: S.String }),
);

const cashier = Agent.of('cashier')
  .listensTo([OrderPlaced])
  .emits([OrderPaid])
  .logic(async ({ triggerEvent, once, emit }) => {
    const { orderId, amount } = triggerEvent.payload;
    const receipt = await once('charge', async ({ signal }) => {
      const idempotencyKey = `charge:${orderId}`; // one payment for this order, whoever asks
      const charge = await payments.charge({ orderId, amount }, { idempotencyKey, signal });
      return charge.id;
    });
    emit(OrderPaid.make({ orderId, receipt }));
  });
// #endregion payment

// #region start
import { AgentNetwork } from '@m4trix/core';

const network = AgentNetwork.setup(
  ({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(cashier).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(OrderPaid);
  },
  { store, name: 'shop' }, // one that several processes share, such as Postgres
);

export const app = await network.start({
  recovery: { principal: async (id) => ({ id, roles: await rolesOf(id) }) },
});
// #endregion start

// #region keep
export const teamApp = await network.start({
  recovery: {
    keep: ({ userId }) => ({ userId }), // stored with the run
    principal: async (id, { kept }) => {
      if (!kept) return { id }; // began before there was a `keep`
      const userId = String(kept.userId);
      return { id, userId, roles: await rolesOf(userId) };
    },
  },
});
// #endregion keep

// #region tool
import { Tool } from '@m4trix/core';

export const refund = Tool.of({ name: 'refund', description: 'Pays an order back.' })
  .input(S.Struct({ orderId: S.String }))
  .define(({ input, once }) =>
    once('refund', async ({ signal }) => {
      const idempotencyKey = `refund:${input.orderId}`;
      const { id } = await payments.refund(input, { idempotencyKey, signal });
      return { refundId: id };
    }),
  );
// #endregion tool

const LaunchReady = AgentNetworkEvent.of(
  'launch-ready',
  S.Struct({ product: S.String, readers: S.Array(S.String) }),
);
const LaunchTold = AgentNetworkEvent.of('launch-told', S.Struct({ text: S.String }));

// #region model
export const herald = Agent.of('herald')
  .listensTo([LaunchReady])
  .emits([LaunchTold])
  .logic(async ({ triggerEvent, once, reportUsage, emit }) => {
    const { product, readers } = triggerEvent.payload;
    const { text, usage } = await once('write', () => model.write(`Announce ${product}.`));
    reportUsage(usage); // outside of the function: once for each answer, also after a crash

    for (const to of readers) {
      await once(`mail:${to}`, async ({ idempotencyKey, signal }) => {
        await mails.send({ to, text }, { idempotencyKey, signal });
      });
    }
    emit(LaunchTold.make({ text }));
  });
// #endregion model

declare function transfer(order: { orderId: string; amount: number }): Promise<string>;

// #region fail
export const bank = Agent.of('bank')
  .listensTo([OrderPlaced])
  .emits([OrderPaid])
  .afterCrash('fail')
  .logic(async ({ triggerEvent, once, emit }) => {
    const { orderId, amount } = triggerEvent.payload;
    // This bank takes no key, so nobody can tell whether the money is on its way already.
    const receipt = await once('transfer', () => transfer({ orderId, amount }));
    emit(OrderPaid.make({ orderId, receipt }));
  });
// #endregion fail
