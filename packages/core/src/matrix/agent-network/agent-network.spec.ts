import { Effect, Queue, Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vitest } from 'vitest';
import { Agent } from '../agent.js';
import { DependencyLayer } from '../dependency-layer.js';
import { defineProxyKind } from '../io/proxy-consumer.js';
import type { NetworkMetric } from '../metrics.js';
import { consoleNetworkTracer, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentParamsError } from '../validation.js';
import { AgentNetwork, type RegistrableAgent } from './agent-network.js';
import type { EventMeta } from './agent-network-event.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName } from './channel.js';
import { EventAggregator } from './event-aggregator.js';
import type { Envelope } from './event-plane.js';
import { RunLifecycleEvent } from './run-lifecycle.js';

describe('AgentNetwork', () => {
  describe('setup - channels', () => {
    test('creates a main channel and additional channels', () => {
      const network = AgentNetwork.setup(({ createChannel }) => {
        createChannel('client');
      });

      expect(network.getChannels().size).toBe(2);
      expect(network.getMainChannel()?.name).toBe('main');
      expect(network.getChannels().has('client')).toBe(true);
    });

    test('channels can be configured with events and proxies', () => {
      const weatherSet = AgentNetworkEvent.of('weather-set', S.Struct({ temp: S.Number }));

      const network = AgentNetwork.setup(({ mainChannel }) => {
        const main = mainChannel
          .events([weatherSet])
          .proxy(defineProxyKind('queue').onChannel({ topic: 'main' }));

        expect(main.getEvents()).toHaveLength(1);
        expect(main.getEvents()[0]?.name).toBe('weather-set');
        expect(main.getProxies()).toEqual([
          {
            _tag: 'ProxyDef',
            kind: 'queue',
            config: { topic: 'main' },
            direction: 'outbound',
          },
        ]);
      });

      expect(network.getChannels().size).toBe(1);
    });

    test('sse proxy can be assigned to a channel', () => {
      const network = AgentNetwork.setup(({ createChannel, proxy }) => {
        const client = createChannel('client').proxy(proxy.sse());

        expect(client.getProxies()).toEqual([
          {
            _tag: 'ProxyDef',
            kind: 'sse',
            config: {},
            direction: 'outbound',
          },
        ]);
      });

      expect(network.getChannels().size).toBe(2);
    });
  });

  describe('setup - registerAgent', () => {
    test('registers a static agent with subscribe and publishTo', () => {
      const agent = Agent.of('agent')
        .logic(() => Promise.resolve())
        .produce();

      const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
        const main = mainChannel;
        const client = createChannel('client');

        registerAgent(agent).subscribe(main).publishTo(client);
      });

      const registrations = network.getAgentRegistrations();
      expect(registrations.size).toBe(1);

      const [reg] = [...registrations.values()];
      expect(reg!.subscribedTo).toHaveLength(1);
      expect(reg!.subscribedTo[0]!.name).toBe('main');
      expect(reg!.publishesTo).toHaveLength(1);
      expect(reg!.publishesTo[0]!.name).toBe('client');
    });

    test('supports subscribing to multiple channels', () => {
      const agent = Agent.of('agent')
        .logic(() => Promise.resolve())
        .produce();

      const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
        const main = mainChannel;
        const logs = createChannel('logs');

        registerAgent(agent).subscribe(main).subscribe(logs);
      });

      const [reg] = [...network.getAgentRegistrations().values()];
      expect(reg!.subscribedTo).toHaveLength(2);
      expect(reg!.subscribedTo.map((c) => c.name)).toEqual(['main', 'logs']);
    });

    test('defines store at setup time, shared across event planes', async () => {
      const evt = AgentNetworkEvent.of('ping', S.Struct({ n: S.Number }));
      const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
        const main = mainChannel;
        const client = createChannel('client');
        const agent = Agent.of('agent')
          .listensTo([evt])
          .emits([evt])
          .logic(async ({ triggerEvent, emit }) => {
            emit({
              name: 'ping',
              payload: { n: triggerEvent.payload.n + 1 },
            });
          })
          .produce();
        registerAgent(agent).subscribe(main).publishTo(client);
      });

      const store = network.getStore();
      expect(store).toBeDefined();
      expect(await store.readRun({ namespace: 'anonymous', contextId: 'ctx' }, 'run')).toEqual([]);

      const program = network.startScoped().pipe(
        Effect.flatMap(({ plane }) =>
          Effect.gen(function* () {
            yield* Effect.sleep('10 millis');
            yield* plane.publish(ChannelName('main'), {
              name: 'ping',
              meta: { runId: 'run-1', contextId: 'ctx-1' },
              payload: { n: 0 },
            });
            yield* Effect.sleep('50 millis');
            return { plane, store: network.getStore() };
          }),
        ),
      );

      const { plane, store: storeAfter } = await Effect.runPromise(program.pipe(Effect.scoped));

      expect(storeAfter).toBe(store);
      const events = await plane.history({ runId: 'run-1', contextId: 'ctx-1' }).run();
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events[0]).toMatchObject({ name: 'ping', payload: { n: 0 } });
    });
  });

  describe('setup - registerAgent with an aggregator', () => {
    test('registers an event aggregator with subscribe and publishTo', () => {
      const trigger = AgentNetworkEvent.of('trigger', S.Struct({ text: S.String }));
      const aggregated = AgentNetworkEvent.of('aggregated', S.Struct({ text: S.String }));
      const aggregator = EventAggregator.of('aggregator')
        .listensTo([trigger])
        .emits([aggregated])
        .logic(({ triggerEvent, emit }) => {
          emit(aggregated.make({ text: triggerEvent.payload.text }));
        });

      const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
        const main = mainChannel;
        const client = createChannel('client');

        registerAgent(aggregator).subscribe(main).publishTo(client);
      });

      const registrations = network.getAgentRegistrations();
      expect(registrations.size).toBe(1);

      const [reg] = [...registrations.values()];
      expect(reg!.subscribedTo).toHaveLength(1);
      expect(reg!.subscribedTo[0]!.name).toBe('main');
      expect(reg!.publishesTo).toHaveLength(1);
      expect(reg!.publishesTo[0]!.name).toBe('client');
    });
  });

  describe('setup - registerAgent with a builder', () => {
    const Asked = AgentNetworkEvent.of('asked', S.Struct({}));
    const Params = S.Struct({ model: S.String });

    test('takes a builder whose agent needs no params, and produces the agent', () => {
      const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('direct')
            .listensTo([Asked])
            .logic(async () => {}),
        ).subscribe(mainChannel);
        registerAgent(
          Agent.of('optional')
            .params(S.UndefinedOr(Params))
            .listensTo([Asked])
            .logic(async ({ params }) => {
              expectTypeOf(params).toEqualTypeOf<{ readonly model: string } | undefined>();
            }),
        ).subscribe(mainChannel);
      });

      expect([...network.getAgentRegistrations().keys()]).toEqual(['direct', 'optional']);
      expect(network.getAgentRegistrations().get('direct')?.agent).toBeInstanceOf(Agent);
    });

    test('a builder with params is a type error that says what to do, and an error at runtime', () => {
      const withParams = Agent.of('assistant')
        .params(Params)
        .listensTo([Asked])
        .logic(async () => {});

      AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(withParams.produce({ model: 'small' })).subscribe(mainChannel);
        type Expected = Parameters<typeof registerAgent<typeof withParams>>[0];
        expectTypeOf<Expected>().toExtend<'This agent takes params: pass agent.produce(params) to registerAgent'>();
      });
      expect(() =>
        AgentNetwork.setup(({ registerAgent }) => {
          // @ts-expect-error - This agent takes params: pass agent.produce(params) to registerAgent
          registerAgent(withParams);
        }),
      ).toThrow(AgentParamsError);
    });

    test('RegistrableAgent is the type to write down for an agent, whatever it is', async () => {
      const Said = AgentNetworkEvent.of('said', S.Struct({ by: S.String }));
      const greeter: RegistrableAgent = Agent.of('greeter')
        .listensTo([Asked])
        .emits([Said])
        .logic(({ emit }) => emit(Said.make({ by: 'greeter' })));
      const make = (name: string): RegistrableAgent =>
        Agent.of(name)
          .params(Params)
          .listensTo([Asked])
          .emits([Said])
          .logic(({ emit, params }) => emit(Said.make({ by: params.model })))
          .produce({ model: name });
      const agents: RegistrableAgent[] = [
        greeter,
        make('small'),
        EventAggregator.of('counter')
          .listensTo([Said])
          .logic(() => {}),
      ];
      const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(make('large')).subscribe(mainChannel).publishTo(mainChannel);
        for (const agent of agents) {
          registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
        }
      });
      const app = await network.start();
      const run = await app.start(Asked.make({}));
      const said = [];
      for await (const { payload } of run.events([Said])) {
        said.push(payload.by);
        if (said.length === 3) break;
      }
      await app.stop();

      expect(said.sort()).toEqual(['greeter', 'large', 'small']);
    });

    test('a list of different agents can be registered without a type for it', () => {
      const typed = Agent.of('typed')
        .listensTo([Asked])
        .logic(({ triggerEvent }) => {
          expectTypeOf(triggerEvent.name).toEqualTypeOf<'asked'>();
        });
      const withParams = Agent.of('assistant')
        .params(Params)
        .logic(() => {});
      const network = AgentNetwork.setup(({ registerAgent }) => {
        for (const agent of [
          typed,
          Agent.of('any').logic(() => {}),
          withParams.produce({ model: 'x' }),
        ]) {
          registerAgent(agent);
        }
      });
      expect([...network.getAgentRegistrations().keys()]).toEqual(['typed', 'any', 'assistant']);

      expect(() =>
        AgentNetwork.setup(({ registerAgent }) => {
          // @ts-expect-error - one of them takes params
          for (const agent of [typed, withParams]) registerAgent(agent);
        }),
      ).toThrow(AgentParamsError);
      // @ts-expect-error - it cannot be registered as it is
      const annotated: RegistrableAgent = withParams;
      // @ts-expect-error - not an agent at all
      const nothing: RegistrableAgent = { name: 'agent' };
      expect([annotated, nothing]).toHaveLength(2);
    });

    test('refuses a builder without logic, by its name', () => {
      expect(() =>
        AgentNetwork.setup(({ registerAgent }) => {
          registerAgent(Agent.of('idle').listensTo([Asked]));
        }),
      ).toThrow('Agent "idle" has no logic');
    });
  });

  describe('agent names', () => {
    const job = AgentNetworkEvent.of('job', S.Struct({}));
    const orphan = AgentNetworkEvent.of('orphan', S.Struct({}));
    const idle = async (): Promise<void> => {};

    test('two agents with one name are refused, saying how to rename one', () => {
      expect(() =>
        AgentNetwork.setup(({ mainChannel, registerAgent }) => {
          registerAgent(Agent.of('worker').logic(idle)).subscribe(mainChannel);
          registerAgent(Agent.of('worker').logic(idle)).subscribe(mainChannel);
        }),
      ).toThrow(
        'AgentNetwork.setup: two agents are named "worker", but names are unique in a network. ' +
          'Give each its own: Agent.of(name), or for a second instance of one agent ' +
          ".produce(params, { name: 'worker-2' })",
      );
    });

    test('one builder or agent registered twice is refused, saying to register it once', () => {
      const worker = Agent.of('worker').logic(idle);
      for (const agent of [worker, worker.produce()]) {
        expect(() =>
          AgentNetwork.setup(({ mainChannel, registerAgent }) => {
            registerAgent(agent).subscribe(mainChannel);
            registerAgent(agent).subscribe(mainChannel);
          }),
        ).toThrow(
          'AgentNetwork.setup: agent "worker" is registered twice. Register it once, with all ' +
            'its channels: registerAgent(agent).subscribe(a).subscribe(b)',
        );
      }
    });

    test('an aggregator and an agent cannot share a name either', () => {
      expect(() =>
        AgentNetwork.setup(({ registerAgent }) => {
          registerAgent(Agent.of('joiner').logic(idle));
          registerAgent(
            EventAggregator.of('joiner')
              .listensTo([job])
              .logic(() => {}),
          );
        }),
      ).toThrow('two agents are named "joiner"');
    });

    test('one instance registered twice is refused instead of losing its first channels', () => {
      const agent = Agent.of('agent').logic(idle).produce();

      expect(() =>
        AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
          registerAgent(agent).subscribe(mainChannel);
          registerAgent(agent).subscribe(createChannel('side'));
        }),
      ).toThrow(
        `AgentNetwork.setup: agent "${agent.getId()}" is registered twice. Register it once, with all its channels: registerAgent(agent).subscribe(a).subscribe(b)`,
      );
    });

    test('two instances of one factory with their own names both work', async () => {
      const seen: string[] = [];
      const worker = Agent.of('worker')
        .params(S.Struct({ tag: S.String }))
        .listensTo([job])
        .logic(async ({ params }) => {
          seen.push(params.tag);
        });
      const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(worker.produce({ tag: 'a' })).subscribe(mainChannel);
        registerAgent(worker.produce({ tag: 'b' }, { name: 'worker-b' })).subscribe(mainChannel);
      });

      expect([...network.getAgentRegistrations().keys()]).toEqual(['worker', 'worker-b']);
      await Effect.runPromise(
        Effect.gen(function* () {
          const { plane } = yield* network.startScoped();
          yield* plane.publish(
            ChannelName('main'),
            job.makeBound({ runId: 'r', contextId: 'c' }, {}),
          );
          yield* Effect.promise(() => vitest.waitFor(() => expect(seen).toHaveLength(2)));
        }).pipe(Effect.scoped),
      );
      expect([...seen].sort()).toEqual(['a', 'b']);
    });

    test('setup errors and wiring warnings show the name', () => {
      const db = DependencyLayer.of({ name: 'Db', config: S.Struct({}) });
      expect(() =>
        AgentNetwork.setup(({ registerAgent }) => {
          registerAgent(Agent.of('reader').dependsOn(db).logic(idle));
        }),
      ).toThrow('Dependency mismatch for agent reader');

      const network = AgentNetwork.setup(
        ({ mainChannel, registerAgent }) => {
          registerAgent(Agent.of('emitter').emits([orphan]).logic(idle)).subscribe(mainChannel);
        },
        { logger: { warn: () => {} } },
      );
      expect(network.validate().warnings).toEqual([
        expect.objectContaining({
          code: 'agent-publishes-nowhere',
          agentId: 'emitter',
          message: expect.stringContaining('agent "emitter"'),
        }),
      ]);
    });

    test.each([
      'fail',
      'continue',
    ] as const)('metrics, tracer hooks and the failure event carry the name (onAgentError: %s)', async (onAgentError) => {
      const metrics: NetworkMetric[] = [];
      const traced: string[] = [];
      const events: Envelope[] = [];
      const network = AgentNetwork.setup(
        ({ mainChannel, registerAgent }) => {
          registerAgent(
            Agent.of('failing')
              .listensTo([job])
              .logic(async ({ reportUsage }) => {
                reportUsage({ inputTokens: 1 });
                throw new Error('boom');
              }),
          ).subscribe(mainChannel);
        },
        {
          onAgentError,
          onMetric: (metric) => metrics.push(metric),
          networkTracer: {
            ...noopNetworkTracer,
            onAgentInvokeStart: (input) => {
              traced.push(input.agentId);
              return noopNetworkTracer.onAgentInvokeStart(input);
            },
            onUsage: async ({ agentId }) => {
              traced.push(agentId);
            },
          },
        },
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const { plane } = yield* network.startScoped();
          const main = yield* plane.subscribe(ChannelName('main'));
          yield* plane.publish(
            ChannelName('main'),
            job.makeBound({ runId: 'r', contextId: 'c' }, {}),
          );
          events.push(yield* Queue.take(main), yield* Queue.take(main));
        }).pipe(Effect.scoped),
      );

      expect(events[1]).toMatchObject({
        name: onAgentError === 'fail' ? RunLifecycleEvent.failed : RunLifecycleEvent.agentError,
        payload: { agentId: 'failing' },
      });
      expect(traced).toEqual(['failing', 'failing']);
      const byAgent = metrics.flatMap(({ name, attributes }) =>
        'agentId' in attributes ? [[name, attributes.agentId]] : [],
      );
      expect(byAgent).toEqual([
        ['m4trix.mailbox.depth', 'failing'],
        ['m4trix.agent.invocation.duration_ms', 'failing'],
      ]);
    });
  });

  describe('setup context', () => {
    test('offers channels, proxies, registration and endsOn (no spawner)', () => {
      let keys: string[] = [];
      AgentNetwork.setup((ctx) => {
        keys = Object.keys(ctx).sort();
        expectTypeOf(ctx).not.toHaveProperty('spawner');
      });

      expect(keys).toEqual(['createChannel', 'endsOn', 'mainChannel', 'proxy', 'registerAgent']);
      expectTypeOf<AgentNetwork>().not.toHaveProperty('getSpawnerRegistrations');
    });
  });

  describe('full setup - mirrors target API', () => {
    test('complete network definition with channels and agents', () => {
      const weather_set = AgentNetworkEvent.of('weather-set', S.Struct({ temp: S.Number }));
      const weather_forecast_created = AgentNetworkEvent.of(
        'weather-forecast-created',
        S.Struct({ forecast: S.String }),
      );

      const WeatherFactory = Agent.of('weather-factory')
        .listensTo([weather_set])
        .emits([weather_forecast_created])
        .logic(() => Promise.resolve());

      const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
        // 1) channels
        const main = mainChannel.events([weather_set, weather_forecast_created]);

        const client = createChannel('client')
          .events([weather_forecast_created])
          .proxy(proxy.sse());

        // 2) agents
        const weatherAgent = WeatherFactory;
        registerAgent(weatherAgent).subscribe(main).publishTo(client);
      });

      // Verify the full setup
      expect(network.getChannels().size).toBe(2);
      expect(network.getMainChannel()?.name).toBe('main');
      expect(network.getAgentRegistrations().size).toBe(1);
    });
  });

  describe('event plane integration', () => {
    test('agents subscribed to a channel are invoked when matching events are published', async () => {
      const weatherSet = AgentNetworkEvent.of('weather-set', S.Struct({ temp: S.Number }));
      const weatherForecast = AgentNetworkEvent.of(
        'weather-forecast-created',
        S.Struct({ forecast: S.String }),
      );

      const logicSpy = vitest.fn(
        async ({
          triggerEvent,
          emit,
        }: {
          triggerEvent: {
            name: string;
            meta: EventMeta;
            payload: { temp: number };
          };
          emit: (e: unknown) => void;
        }) => {
          emit({
            name: 'weather-forecast-created',
            payload: { forecast: `Temp was ${triggerEvent.payload.temp}` },
          });
        },
      );

      const WeatherAgent = Agent.of('weather-agent')
        .listensTo([weatherSet])
        .emits([weatherForecast])
        // biome-ignore lint/suspicious/noExplicitAny: needed for builder pattern
        .logic(logicSpy as any);

      const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
        const main = mainChannel;
        const client = createChannel('client');
        const agent = WeatherAgent.produce();
        registerAgent(agent).subscribe(main).publishTo(client);
      });

      const meta = { runId: 'test-run', contextId: 'test-context' } as const;

      const program = Effect.gen(function* () {
        const { plane } = yield* network.startScoped();
        const mainCh = network.getMainChannel()!;
        const clientCh = network.getChannels().get('client')!;

        yield* Effect.sleep('10 millis');

        const clientDequeue = yield* plane.subscribe(clientCh.name);
        yield* plane.publish(mainCh.name, {
          name: 'weather-set',
          meta,
          payload: { temp: 22 },
        });

        const emitted = yield* Queue.take(clientDequeue);
        return { emitted, logicSpy };
      });

      const { emitted, logicSpy: spy } = await Effect.runPromise(program.pipe(Effect.scoped));

      expect(emitted).toMatchObject({
        name: 'weather-forecast-created',
        payload: { forecast: 'Temp was 22' },
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          triggerEvent: expect.objectContaining({
            name: 'weather-set',
            payload: { temp: 22 },
          }),
        }),
      );
    });

    test('agents are NOT invoked when event does not match listensTo', async () => {
      const weatherSet = AgentNetworkEvent.of('weather-set', S.Struct({ temp: S.Number }));

      const logicSpy = vitest.fn().mockResolvedValue(undefined);

      const WeatherAgent = Agent.of('weather-agent').listensTo([weatherSet]).logic(logicSpy);

      const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
        const main = mainChannel;
        const client = createChannel('client');
        const agent = WeatherAgent.produce();
        registerAgent(agent).subscribe(main).publishTo(client);
      });

      const meta = { runId: 'test-run', contextId: 'test-context' } as const;

      const program = Effect.gen(function* () {
        const { plane } = yield* network.startScoped();
        const mainCh = network.getMainChannel()!;

        yield* Effect.sleep('10 millis');

        yield* plane.publish(mainCh.name, {
          name: 'other-event',
          meta,
          payload: { value: 'ignored' },
        });

        yield* Effect.sleep('20 millis');

        return logicSpy;
      });

      const spy = await Effect.runPromise(program.pipe(Effect.scoped));

      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('setup - tracing', () => {
    test('uses noop tracer by default', () => {
      const network = AgentNetwork.setup(() => {});
      expect(network.getNetworkTracer()).toBe(noopNetworkTracer);
      expect(network.getTracingLayer()).toBeUndefined();
    });

    test('opts into console tracing at setup time', () => {
      const network = AgentNetwork.setup(() => {}, { consoleTracing: true });
      expect(network.getNetworkTracer()).toBe(consoleNetworkTracer);
      expect(network.getTracingLayer()).toBeDefined();
    });

    test('allows custom networkTracer at setup time', () => {
      const customTracer = { ...noopNetworkTracer };
      const network = AgentNetwork.setup(() => {}, { networkTracer: customTracer });
      expect(network.getNetworkTracer()).toBe(customTracer);
    });
  });
});
