declare const payments: {
  charge(
    order: { order: string; amount: number },
    call: { idempotencyKey: string; signal: AbortSignal },
  ): Promise<{ id: string }>;
};
declare const bank: {
  send(order: { iban: string; amount: number }): Promise<{ id: string }>;
};

// #region payments
import { S, Tool } from '@m4trix/core';

/** This service knows a key again, and does not charge twice. */
export const charge = Tool.of({ name: 'charge', description: 'Charges the card for an order' })
  .input(S.Struct({ order: S.String, amount: S.Number }))
  .define(({ input, once }) =>
    once('charge', async ({ signal }) => {
      const { id } = await payments.charge(input, { idempotencyKey: input.order, signal });
      return { receipt: id };
    }),
  );

/** This bank takes no key. So nobody can tell whether the money is on its way already. */
export const transfer = Tool.of({ name: 'transfer', description: 'Sends money to an account' })
  .input(S.Struct({ iban: S.String, amount: S.Number }))
  .rerunAfterCrash(false)
  .define(({ input }) => bank.send(input));
// #endregion payments
