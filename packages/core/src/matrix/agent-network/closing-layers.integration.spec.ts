/** What was made with `close` is closed when the last app that has it stops. */
import { Effect, Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { DependencyLayer } from '../dependency-layer.js';
import { registerSSEStream } from '../io/index.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String }));

/** Like a pool of connections: an instance of a class, and closing it twice is an error. */
class Pool {
  isOpen = true;
  constructor(
    readonly name: string,
    readonly log: string[] = [],
  ) {}
  async find(text: string) {
    if (!this.isOpen) throw new Error(`${this.name} is closed`);
    this.log.push(`${this.name}: ${text}`);
    return text;
  }
  async end() {
    if (!this.isOpen) throw new Error(`${this.name} was closed before`);
    this.isOpen = false;
    this.log.push(`${this.name} closed`);
  }
}
const Db = DependencyLayer.of({ name: 'Db' }).define<Pool>();
const Mail = DependencyLayer.of({ name: 'Mail' }).define<Pool>();
const close = (pool: Pool) => pool.end();

const answerer = Agent.of('answerer')
  .listensTo([Asked])
  .emits([Answered])
  .dependsOn(Db, Mail)
  .logic(async ({ layers, triggerEvent, emit, signal }) => {
    const { text } = triggerEvent.payload;
    if (text === 'wait') {
      await layers.Db.find('began');
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    }
    await layers.Mail.find(text);
    emit(Answered.make({ text: await layers.Db.find(text) }));
  });
const createNetwork = (options?: AgentNetworkSetupOptions) =>
  AgentNetwork.dependsOn(Db, Mail).setup(({ mainChannel, proxy, registerAgent }) => {
    mainChannel.proxy(proxy.sse());
    registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
  }, options);
const ask = (text: string) => Asked.make({ text });

afterEach(() => {
  vi.useRealTimers();
});

describe('app.stop', () => {
  test('closes the layers made with `close`, the last one first, and no other', async () => {
    const log: string[] = [];
    const kept = new Pool('kept', log);
    const layers = {
      Db: Db.make(new Pool('db', log), { close }),
      Mail: Mail.make(new Pool('mail', log), { close }),
    };
    const app = await createNetwork().start({ layers });
    expect(await app.run(ask('Hi'), { until: Answered })).toEqual({ text: 'Hi' });
    await Promise.all([app.stop(), app.stop()]);
    expect(log).toEqual(['mail: Hi', 'db: Hi', 'mail closed', 'db closed']);

    const other = await createNetwork().start({
      layers: { ...layers, Db: Db.make(kept), Mail: Mail.make(kept) },
    });
    await other.stop();
    expect(kept.isOpen).toBe(true);
  });

  test.each([
    ['cancelled', {}],
    ['handed over', { store: createInMemoryNetworkStore({ durable: true }), name: 'office' }],
  ])('closes them after the last run was %s, and its agent is done', async (_, options) => {
    const log: string[] = [];
    const app = await createNetwork(options).start({
      layers: {
        Db: Db.make(new Pool('db', log), { close }),
        Mail: Mail.make(new Pool('mail', log), { close }),
      },
    });
    const run = await app.start(ask('wait'));
    run.outcome().catch(() => {});
    await vi.waitFor(() => expect(log).toEqual(['db: began']));
    await app.stop();
    // It still had them after its `signal` was aborted.
    expect(log).toEqual(['db: began', 'mail: wait', 'db: wait', 'mail closed', 'db closed']);
  });

  test('one object that is two layers is closed once', async () => {
    const both = new Pool('both');
    const app = await createNetwork().start({
      layers: { Db: Db.make(both, { close }), Mail: Mail.make(both, { close }) },
    });
    await app.stop();
    expect(both.log).toEqual(['both closed']);
  });

  test('a layer that two apps have is closed with the second one', async () => {
    const shared = new Pool('shared');
    const layers = { Db: Db.make(shared, { close }), Mail: Mail.make(new Pool('mail')) };
    const one = await createNetwork().start({ layers });
    const two = await createNetwork().start({
      layers: { ...layers, Db: Db.make(shared, { close }) },
    });
    await one.stop();
    expect(await two.run(ask('Hi'), { until: Answered })).toEqual({ text: 'Hi' });
    await two.stop();
    expect(shared.log).toEqual(['shared: Hi', 'shared closed']);
  });

  test('says which one could not be closed, and closes the others', async () => {
    const error = vi.fn();
    const db = new Pool('db');
    const boom = new Error('The line is dead');
    const app = await createNetwork({ logger: { warn: () => {}, error } }).start({
      layers: {
        Db: Db.make(db, { close }),
        Mail: Mail.make(new Pool('mail'), {
          close: () => {
            throw boom;
          },
        }),
      },
    });
    await app.stop();
    expect(error.mock.calls).toEqual([['[m4trix] could not close the layer "Mail"', boom]]);
    expect(db.isOpen).toBe(false);
  });

  test('waits for 5 seconds at most', async () => {
    const warn = vi.fn();
    const app = await createNetwork({ logger: { warn } }).start({
      layers: {
        Db: Db.make(new Pool('db')),
        Mail: Mail.make(new Pool('mail'), { close: () => new Promise(() => {}) }),
      },
    });
    vi.useFakeTimers();
    const stopped = vi.fn();
    const stopping = app.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(stopped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await stopping;
    expect(warn.mock.calls).toEqual([
      ['[m4trix] stopped before all layers were closed: that takes too long'],
    ]);
  });
});

test('a closed layer starts no other app, until it is made again', async () => {
  const pool = new Pool('db');
  const layers = { Db: Db.make(pool, { close }), Mail: Mail.make(new Pool('mail')) };
  const network = createNetwork();
  await (await network.start({ layers })).stop();
  await expect(network.start({ layers })).rejects.toThrow(
    'The layer "Db" is closed: the app that had it was stopped. Make a new one for each app, or ' +
      'leave out `close` and close it yourself.',
  );
  expect(() => network.expose(registerSSEStream({ layers }))).toThrow('The layer "Db" is closed');

  const again = Db.make(new Pool('new'), { close });
  await (await network.start({ layers: { ...layers, Db: again } })).stop();
  pool.isOpen = true;
  const reopened = await network.start({ layers: { ...layers, Db: Db.make(pool, { close }) } });
  await reopened.stop();
  expect(pool.log).toEqual(['db closed', 'db closed']);
});

test('the scope of `startScoped` closes them too', async () => {
  const db = new Pool('db');
  const layers = { Db: Db.make(db, { close }), Mail: Mail.make(new Pool('mail')) };
  await Effect.runPromise(
    Effect.scoped(
      Effect.map(createNetwork().startScoped({ layers }), () => expect(db.isOpen).toBe(true)),
    ),
  );
  expect(db.isOpen).toBe(false);
});

test('a layer with config is closed as agents get it', async () => {
  const Llm = DependencyLayer.of({
    name: 'Llm',
    config: S.Struct({ model: S.String }),
  }).define<{ client: Pool }>();
  const client = new Pool('client');
  const seen: string[] = [];
  const Llms = Llm.make(
    { client, config: { model: 'small' } },
    {
      close: (llm) => {
        expectTypeOf(llm.config.model).toEqualTypeOf<string>();
        expectTypeOf(llm.client).toEqualTypeOf<Pool>();
        seen.push(llm.config.model);
        return llm.client.end();
      },
    },
  );
  const app = await AgentNetwork.dependsOn(Llm)
    .setup(() => {})
    .start({ layers: { Llm: Llms } });
  await app.stop();
  expect([seen, client.isOpen]).toEqual([['small'], false]);
  // @ts-expect-error - it gets the pool
  Db.make(new Pool('db'), { close: (pool: { stop(): void }) => pool.stop() });
});
