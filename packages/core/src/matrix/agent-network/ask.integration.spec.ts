import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent, type AgentContext } from '../agent.js';
import { Tool } from '../tool.js';
import { EmitValidationError } from '../validation.js';
import { AgentNetwork, type AgentNetworkSetupOptions, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { createInMemoryTransport } from './event-transport.js';
import { AskTimeoutError } from './replies.js';
import { AgentAbortedError } from './run-lifecycle.js';
import type { RunHandle } from './run-options.js';

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({ result: S.String }));
const Order = AgentNetworkEvent.of('order', S.Struct({ item: S.String }));
const Accepted = AgentNetworkEvent.of('accepted', S.Struct({ item: S.String, on: S.Date }));
const Rejected = AgentNetworkEvent.of('rejected', S.Struct({ item: S.String, why: S.String }));

const on = new Date('2026-01-01T00:00:00.000Z');

type Buyer = (
  ctx: Pick<
    AgentContext<
      unknown,
      { name: 'go'; meta: Envelope['meta']; payload: object },
      ReturnType<typeof Order.make> | ReturnType<typeof Done.make>
    >,
    'ask' | 'emit' | 'signal'
  >,
) => Promise<string>;

/** Runs `logic` in answer to `go`, and reports what it returns with `done`. */
const buyer = (logic: Buyer) =>
  Agent.of('buyer')
    .listensTo([Go])
    .emits([Order, Done])
    .logic(async (ctx) => ctx.emit(Done.make({ result: await logic(ctx) })));

/** Answers orders for apples with `accepted`, others with `rejected`. */
const shop = Agent.of('shop')
  .listensTo([Order])
  .emits([Accepted, Rejected], { reply: true })
  .logic(async ({ triggerEvent, emit }) => {
    const { item } = triggerEvent.payload;
    if (item === 'apple') emit(Accepted.make({ item, on }));
    else emit(Rejected.make({ item, why: 'sold out' }));
  });

const networkOf = (agents: AnyAgent[], options?: AgentNetworkSetupOptions) =>
  AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
  }, options);

/** What `logic` returns in a network with the shop. */
async function runBuyer(logic: Buyer): Promise<string> {
  const app = await networkOf([buyer(logic).produce(), shop.produce()]).start();
  try {
    return (await app.run(Go.make({}), { until: Done })).result;
  } finally {
    await app.stop();
  }
}

const next = async (run: RunHandle, name: string): Promise<Envelope> => {
  for await (const event of run.events()) if (event.name === name) return event;
  throw new Error(`the run ended without ${name}`);
};

describe('ask', () => {
  test('one reply definition: resolves with its payload, as the value agents get', async () => {
    const result = await runBuyer(async ({ ask }) => {
      const accepted = await ask(Order.make({ item: 'apple' }), Accepted);

      expect(accepted).toEqual({ item: 'apple', on });
      expectTypeOf(accepted).toEqualTypeOf<{ readonly item: string; readonly on: Date }>();
      return accepted.on.toISOString();
    });

    expect(result).toBe('2026-01-01T00:00:00.000Z');
  });

  test('several: resolves with the first of them, narrowed by its name', async () => {
    const result = await runBuyer(async ({ ask }) => {
      const reply = await ask(Order.make({ item: 'pear' }), [Accepted, Rejected]);

      expectTypeOf(reply.name).toEqualTypeOf<'accepted' | 'rejected'>();
      if (reply.name === 'accepted') {
        expectTypeOf(reply.payload.on).toEqualTypeOf<Date>();
        return 'accepted';
      }
      expectTypeOf(reply.payload.why).toEqualTypeOf<string>();
      return `${reply.meta.agentId}: ${reply.payload.why}`;
    });

    expect(result).toBe('shop: sold out');
  });

  test('each ask gets its own answer, however the answers are ordered', async () => {
    const slowShop = Agent.of('slow-shop')
      .listensTo([Order])
      .emits([Accepted], { reply: true })
      .logic(async ({ triggerEvent, emit }) => {
        const { item } = triggerEvent.payload;
        emit(Accepted.make({ item: `${item} (slow)`, on }));
      });
    const answers = await runBuyer(async ({ ask }) => {
      const items = ['a', 'apple', 'b', 'apple', 'c'];
      const replies = await Promise.all(
        items.map((item) => ask(Order.make({ item }), [Accepted, Rejected])),
      );
      return replies.map((reply) => reply.payload.item).join();
    });
    expect(answers).toBe('a,apple,b,apple,c');

    // The first one wins; a second answer to the same request changes nothing.
    const app = await networkOf([
      buyer(async ({ ask }) => (await ask(Order.make({ item: 'apple' }), Accepted)).item).produce(),
      shop.produce(),
      slowShop.produce(),
    ]).start();
    expect((await app.run(Go.make({}), { until: Done })).result).toMatch(/^apple( \(slow\))?$/);
    await app.stop();
  });

  test('where decides instead of the correlation, on typed events of the run', async () => {
    const network = networkOf([
      buyer(async ({ ask }) => {
        const { on: delivered } = await ask(Order.make({ item: 'x' }), Accepted, {
          where: (event) => {
            expectTypeOf(event.payload.on).toEqualTypeOf<Date>();
            return event.payload.item === 'x' && event.payload.on > on;
          },
        });
        return delivered.toISOString();
      }).produce(),
    ]);
    const app = await network.start();
    const run = await app.start(Go.make({}), { runId: 'r' });
    const other = await app.start(Go.make({}), { runId: 'other' });
    await Promise.all([next(run, 'order'), next(other, 'order')]);
    const later = new Date('2026-02-02T00:00:00.000Z');

    // A webhook knows the run it is for, not the request: no correlation.
    await app.reply({ runId: 'other' }, Accepted.make({ item: 'x', on: later }));
    await app.reply({ runId: 'r' }, Accepted.make({ item: 'y', on: later }));
    await app.reply({ runId: 'r' }, Accepted.make({ item: 'x', on }));
    await app.reply({ runId: 'r' }, Accepted.make({ item: 'x', on: new Date('2026-03-03') }));

    expect((await next(run, 'done')).payload).toEqual({ result: '2026-03-03T00:00:00.000Z' });
    expect((await next(other, 'done')).payload).toEqual({ result: '2026-02-02T00:00:00.000Z' });
    await app.stop();
  });

  test('without the correlation of the request, an event is no answer', async () => {
    const network = networkOf([
      buyer(async ({ ask }) => (await ask(Order.make({ item: 'x' }), Accepted)).item).produce(),
    ]);
    const app = await network.start();
    const run = await app.start(Go.make({}));
    const { meta } = await next(run, 'order');

    await app.reply({ runId: run.runId }, Accepted.make({ item: 'stray', on }));
    await app.reply(
      { runId: run.runId, correlationId: 'other' },
      Accepted.make({ item: 'stray', on }),
    );
    await app.reply(meta, Accepted.make({ item: 'mine', on }));

    expect((await next(run, 'done')).payload).toEqual({ result: 'mine' });
    await app.stop();
  });

  test('planes that share a transport: an answer is one of the same run and principal', async () => {
    const network = networkOf(
      [buyer(async ({ ask }) => (await ask(Order.make({ item: 'x' }), Accepted)).item).produce()],
      { transport: createInMemoryTransport() },
    );
    const [app, other] = [await network.start(), await network.start()];
    const run = await app.start(Go.make({}), { principal: { id: 'eve' } });
    const theirs = await other.start(Go.make({}), { principal: { id: 'mallory' } });
    const { meta } = await next(run, 'order');
    await next(theirs, 'order');

    // Same correlation id, from another run and principal.
    await other.reply(
      { runId: theirs.runId, correlationId: meta.correlationId },
      Accepted.make({ item: 'forged', on }),
      { principal: { id: 'mallory' } },
    );
    await app.reply(meta, Accepted.make({ item: 'real', on }), { principal: { id: 'eve' } });

    expect((await next(run, 'done')).payload).toEqual({ result: 'real' });
    await app.stop();
    await other.stop();
  });

  test('timeout: rejects with AskTimeoutError, which names the request', async () => {
    const result = await runBuyer(async ({ ask }) => {
      const error = await ask(Order.make({ item: 'x' }), Done, { timeout: '10 millis' }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(AskTimeoutError);
      expect(error).toMatchObject({ _tag: 'AskTimeoutError', eventName: 'order' });
      return String(error);
    });

    expect(result).toBe('AskTimeoutError: No reply to "order" within 10 millis');
    expect(new AskTimeoutError('order', 1500)).toHaveProperty(
      'message',
      'No reply to "order" within 1s 500ms',
    );
  });

  test('without a timeout the run bounds it: at its end the ask rejects with AgentAbortedError', async () => {
    const rejected = vi.fn();
    const network = networkOf([
      buyer(async ({ ask }) => {
        await ask(Order.make({ item: 'x' }), Accepted).catch(rejected);
        return '';
      }).produce(),
    ]);
    const app = await network.start();
    const run = await app.start(Go.make({}));
    await next(run, 'order');
    await run.cancel();
    await app.stop();

    expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(AgentAbortedError));
  });

  test('the request must be declared: a type error, and an invalid emit at runtime', async () => {
    const Other = AgentNetworkEvent.of('other', S.Struct({}));
    const agent = Agent.of('asker')
      .listensTo([Go])
      .emits([Order])
      .logic(async ({ ask }) => {
        // @ts-expect-error - "other" is not among the agent's emits
        await ask(Other.make({}), Accepted);
      });
    const app = await networkOf([agent.produce()]).start();
    const outcome = await (await app.start(Go.make({}))).outcome();
    await app.stop();

    expect(outcome).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'invalid-emit', event: 'other' } },
      error: expect.any(EmitValidationError),
    });
  });

  test('an empty list of answers is refused: none would come', async () => {
    const result = await runBuyer(async ({ ask }) => {
      const error = await ask(Order.make({ item: 'x' }), []).catch((e: unknown) => e);
      return String(error);
    });

    expect(result).toBe('Error: ask: name at least one event to wait for');
  });

  test('is published in order with the emits around it, by the agent', async () => {
    const network = networkOf([
      Agent.of('buyer')
        .listensTo([Go])
        .emits([Order, Done])
        .logic(async ({ ask, emit }) => {
          emit(Order.make({ item: 'first' }));
          const second = ask(Order.make({ item: 'apple' }), Accepted);
          emit(Order.make({ item: 'third' }));
          await second;
          emit(Done.make({ result: '' }));
        })
        .produce(),
      shop.produce(),
    ]);
    const app = await network.start();
    const run = await app.start(Go.make({}));
    await next(run, 'done');
    await app.stop();

    const orders: Envelope[] = [];
    for await (const order of run.events([Order])) orders.push(order);
    expect(orders.map((order) => (order.payload as { item: string }).item)).toEqual([
      'first',
      'apple',
      'third',
    ]);
    expect(orders.map((order) => order.meta.agentId)).toEqual(['buyer', 'buyer', 'buyer']);
  });

  test('tools ask too, for the events they declare', async () => {
    const order = Tool.of({ name: 'order', description: 'Orders an item' })
      .input(S.Struct({ item: S.String }))
      .output(S.String)
      .emits([Order])
      .define(async ({ input, ask }) => {
        const reply = await ask(Order.make(input), [Accepted, Rejected]);
        // @ts-expect-error - "done" is not among the tool's emits
        const undeclared = () => ask(Done.make({ result: '' }), Accepted);
        expect(undeclared).toBeTypeOf('function');
        return reply.name;
      });
    const app = await networkOf([
      Agent.of('buyer')
        .listensTo([Go])
        .emits([Done])
        .tools(order)
        .logic(async ({ tools, emit }) => {
          const results = await Promise.all(
            ['apple', 'pear'].map((item) => tools.toTools()[0]?.execute({ item })),
          );
          emit(Done.make({ result: results.join() }));
        })
        .produce(),
      shop.produce(),
    ]).start();
    const run = await app.start(Go.make({}));

    expect((await next(run, 'done')).payload).toEqual({ result: 'accepted,rejected' });
    expect((await next(run, 'order')).meta.agentId).toBe('buyer');
    await app.stop();
  });
});
