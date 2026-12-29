import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from './agent.js';
import { AgentBuilder } from './agent-builder.js';
import { AgentNetwork } from './agent-network/agent-network.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import type { Envelope } from './agent-network/envelope.js';
import { EventAggregator } from './agent-network/event-aggregator.js';
import { DependencyLayer } from './dependency-layer.js';
import { Tool } from './tool.js';
import { AgentParamsError, type ValidationIssue } from './validation.js';

describe('AgentBuilder', () => {
  test('Agent.of starts one; its constructor is not for users', () => {
    const builder = Agent.of('agent');

    expect(builder).toBeInstanceOf(AgentBuilder);
    // @ts-expect-error - the constructor is private
    const construct = () => new AgentBuilder({});
    expect(construct).toBeTypeOf('function');
  });

  test('an agent without logic is refused when it is used, by its name', () => {
    expect(() => Agent.of('idle').produce()).toThrow(
      'Agent "idle" has no logic: call .logic(...) before it is used',
    );
  });

  test('getters tell what was declared; the logic stays when more is added after it', () => {
    const Asked = AgentNetworkEvent.of('asked', S.Struct({}));
    const logic = async () => {};
    const builder = Agent.of('agent').logic(logic).listensTo([Asked]);

    expect(Agent.of('agent').getLogic()).toBeUndefined();
    expect(builder.getLogic()).toBe(logic);
    expect(builder.produce().getListensTo()).toEqual([Asked]);
  });

  test('listensTo accumulates event types', () => {
    const AddTask = AgentNetworkEvent.of('add-task', S.Struct({ title: S.String }));
    const RemoveTask = AgentNetworkEvent.of('remove-task', S.Struct({ id: S.String }));

    const factory = Agent.of('agent').listensTo([AddTask, RemoveTask]);

    const events = factory.getListensTo();
    expect(events).toHaveLength(2);
    expect(events[0]?.name).toBe('add-task');
    expect(events[1]?.name).toBe('remove-task');
  });

  test('emits accumulates event types', () => {
    const TaskAdded = AgentNetworkEvent.of('task-added', S.Struct({ title: S.String }));
    const TaskRemoved = AgentNetworkEvent.of('task-removed', S.Struct({ id: S.String }));

    const factory = Agent.of('agent').emits([TaskAdded, TaskRemoved]);

    const events = factory.getEmits();
    expect(events).toHaveLength(2);
    expect(events[0]?.name).toBe('task-added');
    expect(events[1]?.name).toBe('task-removed');
  });

  test('logic receives triggerEvent and emit function', () => {
    const AddTask = AgentNetworkEvent.of('add-task', S.Struct({ title: S.String }));
    const RemoveTask = AgentNetworkEvent.of('remove-task', S.Struct({ id: S.String }));
    const TaskAdded = AgentNetworkEvent.of('task-added', S.Struct({ title: S.String }));

    const factory = Agent.of('agent')
      .listensTo([AddTask, RemoveTask])
      .emits([TaskAdded])
      .logic(({ triggerEvent, emit }) => {
        expectTypeOf(triggerEvent.name).toEqualTypeOf<'add-task' | 'remove-task'>();
        expectTypeOf(emit).parameters.toEqualTypeOf<[ReturnType<typeof TaskAdded.make>]>();

        if (triggerEvent.name === 'add-task') {
          emit(TaskAdded.make({ title: triggerEvent.payload.title }));
        }

        // @ts-expect-error - emit is typed to only accept TaskAdded envelopes
        emit(RemoveTask.make({ id: '1' }));

        return Promise.resolve();
      });

    const agent = factory.produce();
    expect(agent).toBeDefined();
  });

  test('params infers logic params and produce input', () => {
    const paramsSchema = S.Struct({
      maxLoops: S.Number,
      model: S.String,
    });

    const factory = Agent.of('agent')
      .params(paramsSchema)
      .logic(({ params }) => {
        expectTypeOf(params).toEqualTypeOf(paramsSchema.Type);
        return Promise.resolve();
      });

    const agent = factory.produce({ maxLoops: 3, model: 'gpt-4o' });

    // @ts-expect-error - produce is typed from params() (and validates at runtime)
    expect(() => factory.produce({ maxLoops: '3', model: 'gpt-4o' })).toThrow(AgentParamsError);

    expect(agent).toBeDefined();
  });

  test('dependsOn infers layers and accumulates dependency definitions', () => {
    const openAiConfig = S.Struct({ model: S.String });
    const openAiLayer = DependencyLayer.of({
      name: 'OpenAi',
      config: openAiConfig,
    }).define<{ client: { complete: (prompt: string) => Promise<string> } }>();

    const factory = Agent.of('agent')
      .dependsOn(openAiLayer)
      .logic(({ layers }) => {
        const openAi = layers.OpenAi;
        expectTypeOf(openAi.config).toEqualTypeOf(openAiConfig.Type);
        expectTypeOf(openAi.client.complete).parameters.toEqualTypeOf<[string]>();
        return Promise.resolve();
      });

    const layers = factory.getDependencyLayers();
    expect(layers).toHaveLength(1);
    expect(layers[0]?._name).toBe('OpenAi');
  });

  test('dependsOn throws on duplicate layer names', () => {
    const layer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({}),
    });

    expect(() => Agent.of('listener').dependsOn(layer).dependsOn(layer)).toThrow(
      /Duplicate layer name: Db/,
    );
  });

  test('an agent and its tools share a layer, whoever names it first', () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ find: () => string }>();
    const Mail = DependencyLayer.of({ name: 'Mail' }).define<{ send: () => void }>();
    const find = Tool.of({ name: 'find', description: 'Finds' })
      .dependsOn(Db)
      .define(() => 'x');
    const toolsFirst = Agent.of('a').tools(find).dependsOn(Db, Mail);
    const layersFirst = Agent.of('a').dependsOn(Db, Mail).tools(find);

    expect(toolsFirst.getDependencyLayers()).toEqual([Db, Mail]);
    expect(layersFirst.getDependencyLayers()).toEqual([Db, Mail]);
    expect(() => toolsFirst.dependsOn(Mail)).toThrow('Duplicate layer name: Mail');
  });

  test('refuses a tool with another layer of the same name, whoever comes first', () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ find: () => string }>();
    const OtherDb = DependencyLayer.of({ name: 'Db' }).define<{ query: () => string }>();
    const find = Tool.of({ name: 'find', description: 'Finds' })
      .dependsOn(OtherDb)
      .define(() => 'x');
    const refused =
      'Agent "a" and its tools need two different layers named "Db". Define a layer once and ' +
      'import it wherever it is needed, or give each a name of its own.';

    expect(() => Agent.of('a').dependsOn(Db).tools(find)).toThrow(refused);
    expect(() => Agent.of('a').tools(find).dependsOn(Db)).toThrow(refused);
  });

  test('produce retains listened event names and dependency layers', () => {
    const taskRequested = AgentNetworkEvent.of('task-requested', S.Struct({ title: S.String }));
    const dbLayer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({ url: S.String }),
    });

    const agent = Agent.of('agent')
      .dependsOn(dbLayer)
      .listensTo([taskRequested])
      .logic(() => Promise.resolve())
      .produce();

    expect(agent.getListensTo()).toEqual([taskRequested]);
    expect(agent.getDependencyLayers()).toEqual([dbLayer]);
  });

  test('tools accumulates tool definitions and promotes dependency layers', () => {
    const dbLayer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({ url: S.String }),
    }).define<{ query: (sql: string) => Promise<string> }>();

    const findUser = Tool.of({ name: 'findUser', description: 'Find a user by id' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ name: S.String }))
      .dependsOn(dbLayer)
      .define(async ({ input, layers }) => {
        const name = await layers.Db.query(input.id);
        return { name };
      });

    const factory = Agent.of('agent')
      .tools(findUser)
      .logic(({ tools }) => {
        expect(tools.toToolSchemas()).toHaveLength(1);
        expect(tools.toTools()[0]?.execute).toBeDefined();
        expectTypeOf(tools.toToolSchemas()[0]).toEqualTypeOf(findUser.schema);
        return Promise.resolve();
      });

    expect(factory.getTools()).toEqual([findUser]);
    expect(factory.getDependencyLayers()).toEqual([dbLayer]);
  });

  test('tools takes several, one by one or in a list, and knows each of them', () => {
    const search = Tool.of({ name: 'search', description: 'Searches' })
      .input(S.Struct({ query: S.String }))
      .output(S.String)
      .define(({ input }) => input.query);
    const add = Tool.of({ name: 'add', description: 'Adds' })
      .input(S.Struct({ a: S.Number, b: S.Number }))
      .output(S.Number)
      .define(({ input }) => input.a + input.b);

    const agents = [
      Agent.of('agent').tools(search, add),
      Agent.of('agent').tools([search, add]),
      Agent.of('agent').tools(search).tools(add),
    ];
    for (const agent of agents) {
      expect(agent.getTools()).toEqual([search, add]);
      expectTypeOf(agent.getTools()).toEqualTypeOf<ReadonlyArray<typeof search | typeof add>>();
    }
    const aggregator = EventAggregator.of('aggregator')
      .tools(search, add)
      .logic(() => {});
    expect(aggregator.getTools()).toEqual([search, add]);
  });

  test('tools deduplicates shared dependency layers across multiple tools', () => {
    const dbLayer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({ url: S.String }),
    }).define<{ query: (sql: string) => Promise<string> }>();

    const toolA = Tool.of({ name: 'toolA', description: 'A' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ ok: S.Boolean }))
      .dependsOn(dbLayer)
      .define(async () => ({ ok: true }));

    const toolB = Tool.of({ name: 'toolB', description: 'B' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ ok: S.Boolean }))
      .dependsOn(dbLayer)
      .define(async () => ({ ok: true }));

    const factory = Agent.of('agent').tools([toolA, toolB]);

    expect(factory.getDependencyLayers()).toEqual([dbLayer]);
  });

  test('tools retain emitted event metadata', () => {
    const ToolUsed = AgentNetworkEvent.of(
      'tool-used',
      S.Struct({ toolName: S.String, phase: S.Literals(['start', 'end']) }),
    );

    const tool = Tool.of({ name: 'echo', description: 'Echo input' })
      .emits([ToolUsed])
      .input(S.Struct({ text: S.String }))
      .output(S.Struct({ text: S.String }))
      .define(({ input }) => input);

    const factory = Agent.of('agent').tools(tool);

    expect(factory.getTools()[0]?.emitEvents).toEqual([ToolUsed]);
  });

  test('builder methods return new factories without mutating previous instances', () => {
    const taskRequested = AgentNetworkEvent.of('task-requested', S.Struct({ title: S.String }));
    const taskCreated = AgentNetworkEvent.of('task-created', S.Struct({ title: S.String }));
    const dbLayer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({}),
    });

    const base = Agent.of('base');
    const withParams = base.params(S.Struct({ userId: S.String }));
    const withListensTo = withParams.listensTo([taskRequested]);
    const withEmits = withListensTo.emits([taskCreated]);
    const withDeps = withEmits.dependsOn(dbLayer);

    expect(base.getListensTo()).toEqual([]);
    expect(base.getEmits()).toEqual([]);
    expect(base.getDependencyLayers()).toEqual([]);
    expect(withParams.getListensTo()).toEqual([]);
    expect(withListensTo.getListensTo()).toEqual([taskRequested]);
    expect(withListensTo.getEmits()).toEqual([]);
    expect(withEmits.getEmits()).toEqual([taskCreated]);
    expect(withEmits.getDependencyLayers()).toEqual([]);
    expect(withDeps.getDependencyLayers()).toEqual([dbLayer]);
  });

  test('combined builder chain preserves params, events, emits, and layers inference', () => {
    const paramsSchema = S.Struct({ tenantId: S.String });
    const taskRequested = AgentNetworkEvent.of('task-requested', S.Struct({ title: S.String }));
    const taskCreated = AgentNetworkEvent.of('task-created', S.Struct({ id: S.String }));
    const dbConfig = S.Struct({ url: S.String });
    const dbLayer = DependencyLayer.of({
      name: 'Db',
      config: dbConfig,
    }).define<{ pool: { query: (sql: string) => Promise<unknown> } }>();

    const factory = Agent.of('agent')
      .params(paramsSchema)
      .dependsOn(dbLayer)
      .listensTo([taskRequested])
      .emits([taskCreated])
      .logic(({ params, triggerEvent, emit, layers }) => {
        expectTypeOf(params).toEqualTypeOf(paramsSchema.Type);
        expectTypeOf(triggerEvent.name).toEqualTypeOf<'task-requested'>();
        expectTypeOf(triggerEvent.payload).toEqualTypeOf(taskRequested.payload.Type);
        expectTypeOf(emit).parameters.toEqualTypeOf<[ReturnType<typeof taskCreated.make>]>();
        expectTypeOf(layers.Db.config).toEqualTypeOf(dbConfig.Type);
        expectTypeOf(layers.Db.pool.query).parameters.toEqualTypeOf<[string]>();

        emit(taskCreated.make({ id: `${params.tenantId}:${triggerEvent.payload.title}` }));
        return Promise.resolve();
      });

    const agent = factory.produce({ tenantId: 'tenant-1' });
    expect(agent.getListensTo()).toEqual([taskRequested]);
  });
});

describe('AgentBuilder.logic', () => {
  const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
  const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String }));

  test('takes a function that returns nothing', async () => {
    const emit = vi.fn();
    const base = Agent.of('agent').listensTo([Asked]).emits([Answered]);
    const agents = [
      base.logic(({ triggerEvent, emit }) => emit(Answered.make(triggerEvent.payload))),
      base.logic(({ triggerEvent, emit }) => {
        expectTypeOf(triggerEvent.payload).toEqualTypeOf<{ readonly text: string }>();
        emit(Answered.make(triggerEvent.payload));
      }),
      base.logic(async ({ triggerEvent, emit }) => emit(Answered.make(triggerEvent.payload))),
    ];

    for (const agent of agents) {
      await agent.produce().invoke({ triggerEvent: Asked.makeBound({}, { text: 'hi' }), emit });
    }
    expect(emit.mock.calls).toEqual(Array(3).fill([Answered.make({ text: 'hi' })]));

    const broken = base.logic(() => {
      throw new Error('broken');
    });
    await expect(broken.produce().invoke()).rejects.toThrow('broken');
  });

  test('refuses one that returns something: nobody would get it', () => {
    // @ts-expect-error - the answer is returned, not emitted
    Agent.of('agent').logic(() => 'answer');
    // @ts-expect-error - the same, async
    Agent.of('agent').logic(async () => ({ text: 'answer' }));
  });

  test('an agent without .listensTo() gets any event, as an envelope', async () => {
    const seen: string[] = [];
    const audit = Agent.of('audit').logic(({ triggerEvent }) => {
      expectTypeOf(triggerEvent).toEqualTypeOf<Envelope>();
      seen.push(`${triggerEvent.name} ${JSON.stringify(triggerEvent.payload)}`);
    });
    const answerer = Agent.of('answerer')
      .listensTo([Asked])
      .emits([Answered])
      .logic(({ emit }) => emit(Answered.make({ text: 'yes' })));
    const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(audit).subscribe(mainChannel);
    }).start();
    await app.start(Asked.make({ text: 'sure?' }));
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await app.stop();

    expect(seen).toEqual(['asked {"text":"sure?"}', 'answered {"text":"yes"}']);

    const aggregator = EventAggregator.of('any')
      .emitWhen(({ triggerEvent }) => {
        expectTypeOf(triggerEvent).toEqualTypeOf<Envelope>();
        return true;
      })
      .logic(({ triggerEvent }) => {
        expectTypeOf(triggerEvent).toEqualTypeOf<Envelope>();
      });
    await aggregator.invoke({ triggerEvent: Asked.makeBound({}, { text: 'any' }) });
  });
});

describe('AgentBuilder.invoke', () => {
  const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
  const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String }));
  const Llm = DependencyLayer.of({ name: 'Llm' }).define<(prompt: string) => Promise<string>>();
  const answerer = Agent.of('answerer')
    .listensTo([Asked])
    .emits([Answered])
    .dependsOn(Llm)
    .logic(async ({ triggerEvent, layers, emit }) => {
      emit(Answered.make({ text: await layers.Llm(triggerEvent.payload.text) }));
    });

  test('runs the logic of an agent without params: nothing to produce first', async () => {
    const emitted: string[] = [];
    const invoked = answerer.invoke({
      triggerEvent: Asked.makeBound({}, { text: 'hi' }),
      layers: { Llm: async (prompt) => prompt.toUpperCase() },
      emit: (event) => {
        expectTypeOf(event).toEqualTypeOf<ReturnType<typeof Answered.make>>();
        emitted.push(event.payload.text);
      },
    });
    expectTypeOf(invoked).toEqualTypeOf<Promise<void>>();
    await invoked;

    expect(emitted).toEqual(['HI']);
  });

  test('takes what a produced agent takes, and nothing else', async () => {
    expectTypeOf(answerer.invoke)
      .parameter(0)
      .toEqualTypeOf<Parameters<ReturnType<typeof answerer.produce>['invoke']>[0]>();
    const layers = { Llm: async () => 'x' };
    // @ts-expect-error - an event it does not listen to
    await answerer.invoke({ layers, triggerEvent: Answered.makeBound({}, { text: 'no' }) });
    // @ts-expect-error - a layer of the wrong type
    await expect(answerer.invoke({ layers: { Llm: 'gpt' } })).rejects.toThrow();
  });

  test('rejects as a produced agent does', async () => {
    const broken = Agent.of('broken').logic(() => {
      throw new Error('broken');
    });
    await expect(broken.invoke()).rejects.toThrow('broken');
    await expect(Agent.of('idle').invoke()).rejects.toThrow('Agent "idle" has no logic');
  });

  test('is not there for an agent with params: which ones?', async () => {
    const translator = Agent.of('translator')
      .params(S.Struct({ language: S.String }))
      .logic(() => {});

    // @ts-expect-error - This agent takes params: call agent.produce(params).invoke(...)
    await expect(translator.invoke()).rejects.toBeInstanceOf(AgentParamsError);
    await translator.produce({ language: 'de' }).invoke();

    const optional = Agent.of('optional')
      .params(S.UndefinedOr(S.String))
      .logic(({ params }) => expect(params).toBeUndefined());
    await optional.invoke();
    expect.assertions(2);
  });
});

describe('AgentBuilder as a type', () => {
  const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
  const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String }));

  test('is written with what the agent listens to and emits, and keeps all types', () => {
    const answerer = (name: string): AgentBuilder<unknown, typeof Asked, typeof Answered> =>
      Agent.of(name).listensTo([Asked]).emits([Answered]);

    answerer('a').logic(({ triggerEvent, emit }) => {
      expectTypeOf(triggerEvent.payload).toEqualTypeOf<{ readonly text: string }>();
      expectTypeOf(emit).parameters.toEqualTypeOf<[ReturnType<typeof Answered.make>]>();
    });
  });

  test('needs those: without them it would fit no agent', () => {
    // @ts-expect-error - Generic type 'AgentBuilder' requires between 2 and 6 type arguments
    const builder: AgentBuilder = Agent.of('a').listensTo([Asked]);
    expect(builder).toBeInstanceOf(AgentBuilder);
  });
});

describe('AgentBuilder.produce', () => {
  const paramsSchema = S.Struct({ model: S.Trim, maxLoops: S.Number });
  const factory = Agent.of('agent')
    .params(paramsSchema)
    .logic(async () => {});

  test('throws AgentParamsError with path-level issues when params do not match paramsSchema', () => {
    const invalid = { model: 'gpt', maxLoops: 'three' } as unknown as typeof paramsSchema.Type;

    let thrown: unknown;
    try {
      factory.produce(invalid);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AgentParamsError);
    const error = thrown as AgentParamsError;
    expect(error._tag).toBe('AgentParamsError');
    expect(error.issues).toEqual([{ path: 'maxLoops', message: expect.any(String) }]);
    expect(error.message).toMatch(/maxLoops/);
  });

  test('the agent receives the decoded params (schema transformations applied)', async () => {
    let received: unknown;
    const agent = Agent.of('agent')
      .params(paramsSchema)
      .logic(async ({ params }) => {
        received = params;
      })
      .produce({ model: '  gpt-4o  ', maxLoops: 3 });

    await agent.invoke();

    expect(received).toEqual({ model: 'gpt-4o', maxLoops: 3 });
  });

  test('values already of the schema type pass, also for transforming schemas', async () => {
    let received: unknown;
    const agent = Agent.of('agent')
      .params(S.Struct({ count: S.NumberFromString }))
      .logic(async ({ params }) => {
        received = params;
      })
      .produce({ count: 3 });

    await agent.invoke();

    expect(received).toEqual({ count: 3 });
  });

  test('params are required for an agent that takes them, and typed', () => {
    const check = () => {
      // @ts-expect-error - the agent takes params
      factory.produce();
      // @ts-expect-error - "modell" is unknown
      factory.produce({ modell: 'gpt', maxLoops: 1 });
    };
    expect(check).toThrow(AgentParamsError);
  });

  test('factories without paramsSchema accept any params', () => {
    expect(() =>
      Agent.of('listener')
        .logic(async () => {})
        .produce({ anything: 1 }),
    ).not.toThrow();
  });

  test('AgentParamsError types', () => {
    expectTypeOf<AgentParamsError['issues']>().toEqualTypeOf<ReadonlyArray<ValidationIssue>>();
    expectTypeOf<AgentParamsError['_tag']>().toEqualTypeOf<'AgentParamsError'>();
    expectTypeOf<ValidationIssue>().toEqualTypeOf<{
      readonly path: string;
      readonly message: string;
    }>();
  });
});
