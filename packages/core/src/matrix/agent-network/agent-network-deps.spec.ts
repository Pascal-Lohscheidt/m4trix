import { Effect, Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { DependencyLayer } from '../dependency-layer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName } from './channel.js';

describe('AgentNetwork dependency layers', () => {
  const pingEvent = AgentNetworkEvent.of('ping', S.Struct({ n: S.Number }));
  const pongEvent = AgentNetworkEvent.of('pong', S.Struct({ n: S.Number }));

  const openAiLayer = DependencyLayer.of({
    name: 'OpenAi',
    config: S.Struct({ model: S.String }),
  }).define<{
    client: { chat: { completions: { create: (opts: unknown) => Promise<unknown> } } };
  }>();

  const dbLayer = DependencyLayer.of({
    name: 'Db',
    config: S.Struct({}),
  }).define<{ pool: { query: (sql: string) => Promise<unknown> } }>();

  test('registers agent when network declares matching dependencies', () => {
    const agent = Agent.of('agent')
      .dependsOn(openAiLayer)
      .listensTo([pingEvent])
      .emits([pongEvent])
      .logic(async () => {});

    expect(() =>
      AgentNetwork.dependsOn(openAiLayer).setup(
        ({ mainChannel, registerAgent }) => {
          registerAgent(agent).subscribe(mainChannel);
        },
        // Only the dependency check matters here; the agent's emits go nowhere on purpose.
        { wiring: { ignore: ['agent-publishes-nowhere'] } },
      ),
    ).not.toThrow();
  });

  test('setup preserves dependency type inference', () => {
    const network = AgentNetwork.dependsOn(openAiLayer).setup(() => {});

    expectTypeOf(network).toEqualTypeOf<AgentNetwork<typeof openAiLayer>>();
  });

  test('dependsOn accumulates layers; two of one name are refused', () => {
    const network = AgentNetwork.dependsOn(openAiLayer)
      .dependsOn(dbLayer)
      .setup(() => {});

    expect(network.getDependencyLayers()).toEqual([openAiLayer, dbLayer]);
    expectTypeOf(network).toEqualTypeOf<AgentNetwork<typeof openAiLayer | typeof dbLayer>>();
    expect(() => AgentNetwork.dependsOn(dbLayer).dependsOn([dbLayer])).toThrow(
      'Duplicate layer name: Db',
    );
  });

  test('throws dependency mismatch when registering agent', () => {
    const agent = Agent.of('agent')
      .dependsOn(openAiLayer)
      .logic(async () => {});

    expect(() =>
      AgentNetwork.dependsOn(dbLayer).setup(({ mainChannel, registerAgent }) => {
        registerAgent(agent).subscribe(mainChannel);
      }),
    ).toThrow('Dependency mismatch for agent');
  });

  test('refuses an agent whose layer only has the same name', () => {
    const OtherDb = DependencyLayer.of({ name: 'Db' }).define<{ query: () => string }>();
    const agent = Agent.of('agent')
      .dependsOn(OtherDb)
      .logic(async () => {});

    expect(() =>
      AgentNetwork.dependsOn(dbLayer).setup(({ mainChannel, registerAgent }) => {
        registerAgent(agent).subscribe(mainChannel);
      }),
    ).toThrow('its layer "Db" is not the one that the network has by that name');
  });

  test('throws when run is missing required layer injection', async () => {
    const network = AgentNetwork.dependsOn(openAiLayer).setup(({ mainChannel, registerAgent }) => {
      const agent = Agent.of('agent')
        .dependsOn(openAiLayer)
        .listensTo([pingEvent])
        .logic(async () => {});
      registerAgent(agent).subscribe(mainChannel);
    });

    // @ts-expect-error - the network declares a layer
    expect(() => network.startScoped()).toThrow(
      'The network needs its layers: pass { layers } with OpenAi',
    );
    // @ts-expect-error - the network declares a layer
    await expect(network.start()).rejects.toThrow(
      'The network needs its layers: pass { layers } with OpenAi',
    );
  });

  test('injects layers into agent logic during run', async () => {
    const createSpy = vi.fn(async () => ({ choices: [{ message: { content: 'ok' } }] }));

    const agent = Agent.of('agent')
      .dependsOn(openAiLayer)
      .listensTo([pingEvent])
      .emits([pongEvent])
      .logic(async ({ layers, emit, triggerEvent }) => {
        expectTypeOf(layers.OpenAi.config.model).toEqualTypeOf<string>();
        await layers.OpenAi.client.chat.completions.create({
          model: layers.OpenAi.config.model,
          messages: [{ role: 'user', content: String(triggerEvent.payload.n) }],
        });
        emit({ name: 'pong', payload: { n: triggerEvent.payload.n + 1 } });
      });

    const network = AgentNetwork.dependsOn(openAiLayer).setup(({ mainChannel, registerAgent }) => {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    });
    const openAiInstance = openAiLayer.make({
      client: {
        chat: {
          completions: {
            create: createSpy,
          },
        },
      },
      config: { model: 'gpt-4o' },
    });
    const typeOnly = false as boolean;

    if (typeOnly) {
      network.startScoped({
        layers: {
          // @ts-expect-error - runtime layers must be constructed with layer.make(...)
          OpenAi: {
            client: {
              chat: {
                completions: {
                  create: createSpy,
                },
              },
            },
            config: { model: 'gpt-4o' },
          },
        },
      });
    }

    const program = network
      .startScoped({
        layers: {
          OpenAi: openAiInstance,
        },
      })
      .pipe(
        Effect.flatMap(({ plane }) =>
          Effect.gen(function* () {
            yield* Effect.sleep('10 millis');
            yield* plane.publish(ChannelName('main'), {
              name: 'ping',
              meta: { runId: 'run-1', contextId: 'ctx-1' },
              payload: { n: 1 },
            });
            yield* Effect.sleep('50 millis');
            return yield* Effect.promise(() =>
              plane.history({ runId: 'run-1', contextId: 'ctx-1' }).run(),
            );
          }),
        ),
      );

    const events = await Effect.runPromise(program.pipe(Effect.scoped));

    expect(createSpy).toHaveBeenCalledWith({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: '1' }],
    });
    expect(
      events.some((event) => event.name === 'pong' && (event.payload as { n: number }).n === 2),
    ).toBe(true);
  });

  test('network without dependencies still runs without layer injection', async () => {
    const agent = Agent.of('agent')
      .listensTo([pingEvent])
      .emits([pongEvent])
      .logic(async ({ emit, triggerEvent }) => {
        emit({ name: 'pong', payload: { n: triggerEvent.payload.n + 1 } });
      });

    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    });

    const program = network.startScoped().pipe(
      Effect.flatMap(({ plane }) =>
        Effect.gen(function* () {
          yield* Effect.sleep('10 millis');
          yield* plane.publish(ChannelName('main'), {
            name: 'ping',
            meta: { runId: 'run-1', contextId: 'ctx-1' },
            payload: { n: 3 },
          });
          yield* Effect.sleep('50 millis');
          return yield* Effect.promise(() =>
            plane.history({ runId: 'run-1', contextId: 'ctx-1' }).run(),
          );
        }),
      ),
    );

    const events = await Effect.runPromise(program.pipe(Effect.scoped));
    expect(
      events.some((event) => event.name === 'pong' && (event.payload as { n: number }).n === 4),
    ).toBe(true);
  });
});
