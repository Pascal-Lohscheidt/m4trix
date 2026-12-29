import { Effect, Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { Agent } from './agent.js';
import { AgentNetwork } from './agent-network/agent-network.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import { EventAggregator } from './agent-network/event-aggregator.js';
import type { RunningNetwork } from './agent-network/running-network.js';
import {
  assertDependencyMatch,
  assertLayersProvided,
  DependencyLayer,
  type DependencyLayerDef,
  DependencyLayerInstanceTypeId,
  isDependencyLayerInstance,
  LayerName,
} from './dependency-layer.js';
import { Tool } from './tool.js';

describe('LayerName', () => {
  test('accepts valid PascalCase strings', () => {
    expect(LayerName('MyLayerFoo')).toBe('MyLayerFoo');
    expect(LayerName('A')).toBe('A');
    expect(LayerName('FooBar')).toBe('FooBar');
  });

  test('rejects invalid formats', () => {
    expect(() => LayerName('kebab-case')).toThrow();
    expect(() => LayerName('camelCase')).toThrow();
    expect(() => LayerName('')).toThrow();
    expect(() => LayerName('123')).toThrow();
  });
});

describe('DependencyLayer', () => {
  test('creates a dependency with name and config', () => {
    const dep = DependencyLayer.of({
      name: 'MyLayerFoo',
      config: S.Struct({ foo: S.String }),
    });

    expect(dep._tag).toBe('DependencyLayerDef');
    expect(dep._name).toBe('MyLayerFoo');
    expect(dep.config).toBeDefined();
  });

  test('decodeConfig validates and returns typed value', () => {
    const dep = DependencyLayer.of({
      name: 'MyLayerFoo',
      config: S.Struct({ foo: S.String }),
    });

    const result = Effect.runSync(dep.decodeConfig({ foo: 'bar' }));
    expect(result).toEqual({ foo: 'bar' });
  });

  test('decodeConfig throws on invalid input', () => {
    const dep = DependencyLayer.of({
      name: 'MyLayerFoo',
      config: S.Struct({ foo: S.String }),
    });

    expect(() => Effect.runSync(dep.decodeConfig({ foo: 123 }))).toThrow();
    expect(() => Effect.runSync(dep.decodeConfig({ wrongKey: 'x' }))).toThrow();
  });

  test('DepType with config property causes type error', () => {
    DependencyLayer.of({
      name: 'Ok',
      config: S.Struct({ x: S.Number }),
    });

    const badDep = DependencyLayer.of({
      name: 'Ok',
      config: S.Struct({ x: S.Number }),
    }).define<{ config: string }>();
    expectTypeOf(
      badDep,
    ).toEqualTypeOf<"DepType must not contain 'config' - it is reserved by the layer">();
  });

  test('make creates a typed layer instance and decodes config', () => {
    const OpenAi = DependencyLayer.of({
      name: 'OpenAi',
      config: S.Struct({ model: S.String }),
    }).define<{ client: { complete: (prompt: string) => Promise<string> } }>();

    const instance = OpenAi.make({
      config: { model: 'gpt-4o' },
      client: { complete: async (prompt) => prompt },
    });

    expect(instance.config).toEqual({ model: 'gpt-4o' });
    expectTypeOf(instance.client.complete).parameters.toEqualTypeOf<[string]>();
  });

  test('layer instances are branded under the m4trix symbol namespace', () => {
    const dep = DependencyLayer.of({
      name: 'MyLayerFoo',
      config: S.Struct({ foo: S.String }),
    }).define<{ ping: () => string }>();
    const instance = dep.make({ config: { foo: 'x' }, ping: () => 'pong' });

    expect(DependencyLayerInstanceTypeId).toBe(Symbol.for('m4trix/DependencyLayerInstance'));
    expect(isDependencyLayerInstance(instance)).toBe(true);
    expect(instance[DependencyLayerInstanceTypeId]).toEqual({ name: 'MyLayerFoo' });
    expect(isDependencyLayerInstance({ config: { foo: 'x' } })).toBe(false);
    expectTypeOf(dep).toMatchTypeOf<
      DependencyLayerDef<'MyLayerFoo', { ping: () => string }, S.Struct<{ foo: typeof S.String }>>
    >();
  });

  test('without config, neither make() nor the layer value has one', () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ query: (sql: string) => string }>();

    const db = Db.make({ query: (sql) => sql });

    expect(db.query('select 1')).toBe('select 1');
    expect('config' in db).toBe(false);
    // @ts-expect-error - there is no config
    expect(db.config).toBeUndefined();
    // @ts-expect-error - nor does make() take one
    Db.make({ query: (sql) => sql, config: {} });

    Agent.of('reader')
      .dependsOn(Db)
      .logic(async ({ layers }) => {
        expectTypeOf(layers.Db).toEqualTypeOf<{ query: (sql: string) => string }>();
      });
  });

  test('a layer without config is what it is made of: a client keeps its methods and its state', async () => {
    class Database {
      #reads = 0;
      find(id: string): string {
        this.#reads++;
        return `row ${id}`;
      }
      get reads(): number {
        return this.#reads;
      }
    }
    const Db = DependencyLayer.of({ name: 'Db' }).define<Database>();
    const Shout = DependencyLayer.of({ name: 'Shout' }).define<(text: string) => string>();
    const Asked = AgentNetworkEvent.of('asked', S.Struct({ id: S.String }));
    const Found = AgentNetworkEvent.of('found', S.Struct({ row: S.String }));
    const finder = Agent.of('finder')
      .listensTo([Asked])
      .emits([Found])
      .dependsOn(Db, Shout)
      .logic(async ({ triggerEvent, layers, emit }) => {
        emit(Found.make({ row: layers.Shout(layers.Db.find(triggerEvent.payload.id)) }));
      });
    const network = AgentNetwork.dependsOn(Db, Shout).setup(({ mainChannel, registerAgent }) => {
      registerAgent(finder).subscribe(mainChannel).publishTo(mainChannel);
    });
    const database = new Database();
    Object.freeze(database);

    const app = await network.start({
      layers: { Db: Db.make(database), Shout: Shout.make((text) => text.toUpperCase()) },
    });
    expect(await app.run(Asked.make({ id: 'a' }), { until: Found })).toEqual({ row: 'ROW A' });
    await app.stop();
    expect(database.reads).toBe(1);
  });

  test('a layer with config refuses what would lose its methods in the copy it is', () => {
    class Client {
      send = () => 'sent';
    }
    class Mailer extends Client {
      constructor(readonly config: { from: string }) {
        super();
      }
      mail(): string {
        return this.send();
      }
    }
    const config = S.Struct({ from: S.String });
    const Mail = DependencyLayer.of({ name: 'Mail', config }).define<{ mail(): string }>();
    const Plain = DependencyLayer.of({ name: 'Plain', config }).define<Client>();

    expect(() => Mail.make(new Mailer({ from: 'me' }))).toThrow(
      'DependencyLayer "Mail": a layer with config is a copy of what make() is given, and a copy ' +
        'of a Mailer has no "mail". Give it an object with what agents need, or leave out the ' +
        'config: then the layer is the Mailer itself.',
    );
    const copied = Plain.make(Object.assign(new Client(), { config: { from: 'me' } }));
    expect([copied.send(), copied.config]).toEqual(['sent', { from: 'me' }]);
  });

  test('a layer without config is a layer wherever one is taken', async () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ find: (id: string) => string }>();
    const Find = Tool.of({ name: 'find', description: 'Finds an entry' })
      .input(S.Struct({ id: S.String }))
      .output(S.String)
      .dependsOn(Db)
      .define(({ input, layers }) => layers.Db.find(input.id));
    const finder = Agent.of('finder')
      .tools(Find)
      .logic(async ({ layers }) => {
        expectTypeOf(layers.Db.find).toEqualTypeOf<(id: string) => string>();
      });
    const network = AgentNetwork.dependsOn(Db).setup(({ mainChannel, registerAgent }) => {
      registerAgent(finder).subscribe(mainChannel);
    });
    const def: DependencyLayerDef<string, unknown, S.Constraint> = Db;

    const app: RunningNetwork<typeof Db> = await network.start({
      layers: { Db: Db.make({ find: (id) => id }) },
    });
    await app.stop();
    expect(network.getDependencyLayers()).toEqual([def]);
  });

  test('an agent, a tool, an aggregator and a network take several, one by one or in a list', () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ find: (id: string) => string }>();
    const Shout = DependencyLayer.of({ name: 'Shout' }).define<(text: string) => string>();
    const Mail = DependencyLayer.of({
      name: 'Mail',
      config: S.Struct({ from: S.String }),
    }).define<{ send: () => void }>();
    const all = [Db, Shout, Mail];
    type All = ReadonlyArray<typeof Db | typeof Shout | typeof Mail>;

    const agents = [
      Agent.of('a').dependsOn(Db, Shout, Mail),
      Agent.of('a').dependsOn([Db, Shout, Mail]),
      Agent.of('a').dependsOn(Db, [Shout, Mail]),
      Agent.of('a').dependsOn(Db).dependsOn(Shout, Mail),
    ];
    for (const agent of agents) {
      expect(agent.getDependencyLayers()).toEqual(all);
      expectTypeOf(agent.getDependencyLayers()).toEqualTypeOf<All>();
    }

    const tool = Tool.of({ name: 'look_up', description: 'Looks up' })
      .input(S.Struct({}))
      .output(S.String)
      .dependsOn(Db, Shout, Mail)
      .define(({ layers }) => layers.Shout(layers.Db.find(layers.Mail.config.from)));
    expect(tool.dependencyLayers).toEqual(all);

    const aggregator = EventAggregator.of('b')
      .dependsOn(Db, Shout, Mail)
      .logic(({ layers }) => {
        expectTypeOf(layers.Shout).toEqualTypeOf<(text: string) => string>();
        expectTypeOf(layers.Mail.config).toEqualTypeOf<{ readonly from: string }>();
      });
    expect(aggregator.getDependencyLayers()).toEqual(all);

    const network = AgentNetwork.dependsOn(Db, Shout, Mail).setup(() => {});
    expect(network.getDependencyLayers()).toEqual(all);
    expectTypeOf(network).toEqualTypeOf<AgentNetwork<All[number]>>();
    // @ts-expect-error - not a layer
    expect(() => Agent.of('a').dependsOn(Db, 'Shout')).not.toThrow();
  });

  test('make rejects invalid config', () => {
    const OpenAi = DependencyLayer.of({
      name: 'OpenAi',
      config: S.Struct({ model: S.String }),
    }).define<{ client: object }>();

    expect(() =>
      OpenAi.make({
        config: { model: 123 },
        client: {},
      }),
    ).toThrow();
  });
});

describe('assertDependencyMatch', () => {
  const openAiLayer = DependencyLayer.of({
    name: 'OpenAi',
    config: S.Struct({ model: S.String }),
  });

  const dbLayer = DependencyLayer.of({
    name: 'Db',
    config: S.Struct({}),
  });

  test('passes when agent dependencies are declared by the network', () => {
    expect(() =>
      assertDependencyMatch({
        agentId: 'agent-1',
        agentLayers: [openAiLayer],
        networkLayers: [openAiLayer, dbLayer],
      }),
    ).not.toThrow();
  });

  test('throws when the network has another layer of that name', () => {
    const agentLayers = [DependencyLayer.of({ name: 'Db', config: S.Struct({}) })];
    const networkLayers = [openAiLayer, dbLayer];
    expect(() => assertDependencyMatch({ agentId: 'agent-1', agentLayers, networkLayers })).toThrow(
      'Dependency mismatch for agent agent-1: its layer "Db" is not the one that the network has ' +
        'by that name. Define a layer once and import it wherever it is needed, or give each a ' +
        'name of its own.',
    );
  });

  test('throws when agent requires layers missing from the network', () => {
    expect(() =>
      assertDependencyMatch({
        agentId: 'agent-1',
        agentLayers: [openAiLayer],
        networkLayers: [dbLayer],
      }),
    ).toThrow(
      'Dependency mismatch for agent agent-1: missing network layer(s): OpenAi. Declare them ' +
        'with AgentNetwork.dependsOn(…)',
    );
  });
});

describe('assertLayersProvided', () => {
  const openAiLayer = DependencyLayer.of({
    name: 'OpenAi',
    config: S.Struct({ model: S.String }),
  }).define<{ client: object }>();

  test('passes when no network dependencies are declared', () => {
    expect(() => assertLayersProvided([], undefined)).not.toThrow();
  });

  test('throws when layers are required but not injected', () => {
    expect(() => assertLayersProvided([openAiLayer], undefined)).toThrow(
      'The network needs its layers: pass { layers } with OpenAi',
    );
  });

  test('throws when injected layers are incomplete', () => {
    expect(() => assertLayersProvided([openAiLayer], {})).toThrow(
      'Missing injected layer(s): OpenAi',
    );
  });

  test('throws when injected layer is not an instance', () => {
    expect(() =>
      assertLayersProvided([openAiLayer], {
        OpenAi: { client: {}, config: { model: 'gpt-4o' } },
      }),
    ).toThrow('Invalid injected layer instance(s): OpenAi');
  });

  test('takes what a layer without config is made of, but not nothing', () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<object>();

    expect(() => assertLayersProvided([Db], { Db: Db.make({}) })).not.toThrow();
    expect(() => assertLayersProvided([Db], { Db: undefined })).toThrow(
      'Missing injected layer(s): Db',
    );
  });

  test('passes when all declared layer instances are injected', () => {
    expect(() =>
      assertLayersProvided([openAiLayer], {
        OpenAi: openAiLayer.make({ client: {}, config: { model: 'gpt-4o' } }),
      }),
    ).not.toThrow();
  });
});
