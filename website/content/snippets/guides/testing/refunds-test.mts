// #region agent
import { ANONYMOUS_NAMESPACE, createInMemoryNetworkStore, RunEndedError } from '@m4trix/core';
import { afterAll, expect, test, vi } from 'vitest';
import {
  ApprovalGiven,
  ApprovalRequested,
  clerk,
  createNetwork,
  Orders,
  orderAmount,
  RefundDone,
  RefundWanted,
} from './refunds';

const layers = { Orders: Orders.make({ amountOf: async () => 40 }) };

test('the clerk refunds what was approved', async () => {
  const emit = vi.fn();
  const ask = vi.fn(async () => ({ approved: true })); // the payload of the reply

  await clerk.produce().invoke({
    triggerEvent: RefundWanted.makeBound({}, { order: '17' }),
    layers,
    emit,
    ask,
  });

  expect(ask).toHaveBeenCalledWith(
    ApprovalRequested.make({ order: '17', amount: 40 }),
    ApprovalGiven,
    undefined, // the options of `ask`: the clerk passes none
  );
  expect(emit).toHaveBeenCalledWith(RefundDone.make({ text: '40 refunded' }));
});
// #endregion agent

// #region network
const network = createNetwork();
const app = await network.start({ layers });
afterAll(() => app.stop());

test('a refund waits for its approval', async () => {
  const run = await app.start(RefundWanted.make({ order: '17' }));

  const texts: string[] = [];
  for await (const event of run.events([ApprovalRequested, RefundDone])) {
    if (event.name === 'approval-requested') {
      await app.reply(event.meta, ApprovalGiven.make({ approved: false }));
    } else {
      texts.push(event.payload.text);
    }
  }

  expect(texts).toEqual(['Not refunded']);
  expect(await run.outcome()).toMatchObject({ status: 'completed' });
});
// #endregion network

// #region wiring
test('the network is wired as it should be', () => {
  expect(network.validate()).toEqual({ errors: [], warnings: [] });
});
// #endregion wiring

// #region failure
test('an order that cannot be read fails the run', async () => {
  const broken = await createNetwork().start({
    layers: { Orders: Orders.make({ amountOf: () => Promise.reject(new Error('No database')) }) },
  });

  const answer = broken.run(RefundWanted.make({ order: '17' }), { until: RefundDone });

  await expect(answer).rejects.toBeInstanceOf(RunEndedError);
  await expect(answer).rejects.toMatchObject({
    outcome: {
      status: 'failed',
      payload: { agentId: 'clerk', error: { kind: 'agent-error', message: 'No database' } },
    },
  });
  await broken.stop();
});
// #endregion failure

// #region tool
test('the tool reads the amount', async () => {
  const tool = orderAmount.bind({ layers });

  expect(await tool.execute({ order: '17' })).toBe(40);
});
// #endregion tool

// #region store
test('a conversation that had its refund gets no second one', async () => {
  const store = createInMemoryNetworkStore();
  await store.append(
    { namespace: ANONYMOUS_NAMESPACE, contextId: 'chat-1' },
    RefundDone.makeBound({ contextId: 'chat-1', eventId: 'event-1' }, { text: '40 refunded' }),
  );
  const later = await createNetwork({ store }).start({ layers });

  const { text } = await later.run(RefundWanted.make({ order: '18' }), {
    until: RefundDone,
    contextId: 'chat-1',
  });

  expect(text).toBe('One refund per conversation');
  await later.stop();
});
// #endregion store
