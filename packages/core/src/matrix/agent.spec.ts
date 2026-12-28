import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test, vitest } from 'vitest';
import { Agent } from './agent.js';
import { AgentFactory } from './agent-factory.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import { ContextFold } from './context/context-fold.js';
import { DependencyLayer } from './dependency-layer.js';
import { Tool } from './tool.js';

describe('Agent', () => {
  test('should invoke logic with params', async () => {
    const spy = vitest.fn();

    const paramsSchema = S.Struct({ maxLoops: S.Number });

    const agent = AgentFactory.run()
      .params(paramsSchema)
      .logic(({ params }) => {
        for (let i = 0; i < params.maxLoops; i++) {
          spy();
        }
        return Promise.resolve();
      })
      .produce({ maxLoops: 3 });

    await agent.invoke();

    expect(spy).toHaveBeenCalledTimes(3);
  });

  test('emit function is available in logic context', async () => {
    const emitSpy = vitest.fn();

    const TaskAdded = AgentNetworkEvent.of('task-added', S.Struct({ title: S.String }));

    const agent = AgentFactory.run()
      .emits([TaskAdded])
      .logic(({ emit }) => {
        emitSpy(emit);
        return Promise.resolve();
      })
      .produce({});

    await agent.invoke();

    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(typeof emitSpy.mock.calls[0][0]).toBe('function');
  });

  test('invoke accepts a triggerEvent', async () => {
    const triggerSpy = vitest.fn();

    const TaskRequested = AgentNetworkEvent.of('task-requested', S.Struct({ title: S.String }));

    const agent = AgentFactory.run()
      .listensTo([TaskRequested])
      .logic(({ triggerEvent }) => {
        triggerSpy(triggerEvent);
        return Promise.resolve();
      })
      .produce({});

    const event = TaskRequested.makeBound(
      { runId: 'run-1', contextId: 'ctx-1' },
      { title: 'Do stuff' },
    );
    await agent.invoke({ triggerEvent: event });

    expect(triggerSpy).toHaveBeenCalledWith(event);
  });

  test('invoke accepts a custom emit function', async () => {
    const customEmit = vitest.fn();

    const TaskAdded = AgentNetworkEvent.of('task-added', S.Struct({ title: S.String }));

    const agent = AgentFactory.run()
      .emits([TaskAdded])
      .logic(({ emit }) => {
        emit({
          name: 'task-added',
          payload: { title: 'hello' },
        });
        return Promise.resolve();
      })
      .produce({});

    await agent.invoke({ emit: customEmit });

    expect(customEmit).toHaveBeenCalledWith({
      name: 'task-added',
      payload: { title: 'hello' },
    });
  });

  test('invoke accepts a custom emitAndAwait function', async () => {
    const TaskAdded = AgentNetworkEvent.of('task-added', S.Struct({ title: S.String }));
    const reply = {
      name: 'task-done',
      meta: { runId: 'run-1', contextId: 'ctx-1', correlationId: 'corr-1' },
      payload: { ok: true },
    };
    const emitAndAwait = vitest.fn(async () => reply);
    const resultSpy = vitest.fn();

    const agent = AgentFactory.run()
      .emits([TaskAdded])
      .logic(async ({ emitAndAwait }) => {
        const result = await emitAndAwait(
          { name: 'task-added', payload: { title: 'hello' } },
          (event) => event.name === 'task-done',
          { timeout: '10 millis' },
        );
        resultSpy(result);
      })
      .produce({});

    await agent.invoke({ emitAndAwait });

    expect(emitAndAwait).toHaveBeenCalledWith(
      { name: 'task-added', payload: { title: 'hello' } },
      expect.any(Function),
      { timeout: '10 millis' },
    );
    expect(resultSpy).toHaveBeenCalledWith(reply);
  });

  test('default emitAndAwait rejects outside a running network', async () => {
    const TaskAdded = AgentNetworkEvent.of('task-added', S.Struct({ title: S.String }));
    const errorSpy = vitest.fn();

    const agent = AgentFactory.run()
      .emits([TaskAdded])
      .logic(async ({ emitAndAwait }) => {
        try {
          await emitAndAwait(
            { name: 'task-added', payload: { title: 'hello' } },
            (event) => event.name === 'task-done',
          );
        } catch (error) {
          errorSpy(error);
        }
      })
      .produce({});

    await agent.invoke();

    expect(errorSpy).toHaveBeenCalledWith(expect.any(Error));
    expect(errorSpy.mock.calls[0][0]).toMatchObject({
      message: 'emitAndAwait is only available when the agent is running in an event plane',
    });
  });

  test('invoke provides dependency-injected tool collection to logic', async () => {
    const dbLayer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({ url: S.String }),
    }).define<{ query: (sql: string) => Promise<string> }>();
    const query = vitest.fn(async () => 'Ada');
    const resultSpy = vitest.fn();

    const findUser = Tool.of({ name: 'findUser', description: 'Find a user by id' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ name: S.String }))
      .dependsOn(dbLayer)
      .define(async ({ input, layers }) => {
        const name = await layers.Db.query(input.id);
        return { name };
      });

    const agent = AgentFactory.run()
      .tools(findUser)
      .logic(async ({ tools }) => {
        expect(tools.toToolSchemas()).toEqual([findUser.schema]);
        const [tool] = tools.toTools();
        resultSpy(await tool?.execute({ id: 'user-1' }));
      })
      .produce({});

    await agent.invoke({
      layers: {
        Db: {
          config: { url: 'memory' },
          query,
        },
      },
    });

    expect(query).toHaveBeenCalledWith('user-1');
    expect(resultSpy).toHaveBeenCalledWith({ name: 'Ada' });
  });

  test('invoke injects its emit function into bound tools', async () => {
    const emit = vitest.fn();
    const ToolUsed = AgentNetworkEvent.of(
      'tool-used',
      S.Struct({
        toolCallId: S.String,
        toolName: S.String,
        phase: S.Literals(['start', 'end']),
      }),
    );

    const tool = Tool.of({ name: 'echo', description: 'Echo input' })
      .emits([ToolUsed])
      .input(S.Struct({ text: S.String }))
      .output(S.Struct({ text: S.String }))
      .define(({ input, emit, toolCallId }) => {
        emit(ToolUsed.make({ toolCallId, toolName: 'echo', phase: 'start' }));
        return input;
      });

    const agent = AgentFactory.run()
      .emits([ToolUsed])
      .tools(tool)
      .logic(async ({ tools }) => {
        const [boundTool] = tools.toTools();
        await boundTool?.execute({ text: 'hello' });
      })
      .produce({});

    await agent.invoke({ emit });

    expect(emit).toHaveBeenCalledWith({
      name: 'tool-used',
      payload: {
        toolCallId: expect.any(String),
        toolName: 'echo',
        phase: 'start',
      },
    });
  });

  describe('run controls', () => {
    test('logic ctx exposes signal, complete and fail', () => {
      AgentFactory.run().logic(async ({ signal, complete, fail }) => {
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
        expectTypeOf(complete).toEqualTypeOf<() => void>();
        expectTypeOf(fail).toEqualTypeOf<(error: unknown) => void>();
      });
    });

    test('standalone invoke passes the given signal to logic and bound tools', async () => {
      const seen: AbortSignal[] = [];
      const probe = Tool.of({ name: 'probe', description: 'Records its signal' })
        .input(S.Struct({}))
        .output(S.Struct({}))
        .define(({ signal }) => {
          seen.push(signal);
          return {};
        });
      const agent = AgentFactory.run()
        .tools(probe)
        .logic(async ({ signal, tools }) => {
          seen.push(signal);
          await tools.toTools()[0]?.execute({});
        })
        .produce({});
      const controller = new AbortController();

      await agent.invoke({ signal: controller.signal });

      expect(seen).toEqual([controller.signal, controller.signal]);
    });

    test('standalone invoke without a signal gets one that never aborts', async () => {
      let signal: AbortSignal | undefined;
      await AgentFactory.run()
        .logic(async (ctx) => {
          signal = ctx.signal;
          ctx.complete();
        })
        .produce({})
        .invoke();

      expect(signal?.aborted).toBe(false);
    });

    test('standalone fail() rejects the invocation with the error', async () => {
      const error = new Error('nope');
      const agent = AgentFactory.run()
        .logic(async ({ fail }) => {
          fail(error);
        })
        .produce({});

      await expect(agent.invoke()).rejects.toBe(error);
    });
  });
});

describe('agent names', () => {
  const Asked = AgentNetworkEvent.of('asked', S.Struct({ question: S.String }));
  const Answered = AgentNetworkEvent.of('answered', S.Struct({ answer: S.String }));
  const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/;

  test('Agent.of(name) builds an agent whose id is its name', () => {
    const agent = Agent.of('answerer')
      .listensTo([Asked])
      .emits([Answered])
      .concurrency(2)
      .logic(async () => {})
      .produce({});

    expect(agent.getId()).toBe('answerer');
    expect(agent.getName()).toBe('answerer');
    expect(agent.getListensTo()).toEqual(['asked']);
    expect(agent.getConcurrency()).toBe(2);
  });

  test('AgentFactory.run() still builds unnamed agents, each with its own id', () => {
    const factory = AgentFactory.run().logic(async () => {});
    const [a, b] = [factory.produce({}), factory.produce({})];

    expect(a.getId()).toMatch(new RegExp(`^agent-${UUID.source}$`));
    expect(b.getId()).not.toBe(a.getId());
    expect(a.getName()).toBeUndefined();
  });

  test('every builder step keeps the name', () => {
    const layer = DependencyLayer.of({ name: 'Db', config: S.Struct({}) });
    const tool = Tool.of({ name: 'noop', description: 'Does nothing' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(() => ({}));
    const agent = Agent.of('kept')
      .params(S.Struct({ n: S.Number }))
      .listensTo([Asked])
      .emits([Answered])
      .dependsOn(layer)
      .tools(tool)
      .folds([
        ContextFold.of('count')
          .initial(() => 0)
          .on(Asked, (n) => n + 1),
      ])
      .concurrency(1)
      .logic(async () => {})
      .produce({ n: 1 });

    expect(agent.getName()).toBe('kept');
  });

  test('produce(params, { name }) names (or renames) one instance', () => {
    const named = Agent.of('worker').logic(async () => {});
    const unnamed = AgentFactory.run().logic(async () => {});

    expect(named.produce({}, { name: 'worker-2' }).getId()).toBe('worker-2');
    expect(named.produce({}, {}).getId()).toBe('worker');
    expect(named.produce({}).getId()).toBe('worker');
    expect(unnamed.produce({}, { name: 'late' }).getName()).toBe('late');
  });

  test.each([
    '',
    'two words',
    'a.b',
    'ümlaut',
    'x'.repeat(65),
  ])('refuses the name %j, naming it and the rule', (name) => {
    const message = `name must match ^[a-zA-Z0-9_-]{1,64}$ (letters, digits, underscores and dashes), got ${JSON.stringify(name)}`;
    expect(() => Agent.of(name)).toThrow(`Agent.of: ${message}`);
    expect(() =>
      AgentFactory.run()
        .logic(async () => {})
        .produce({}, { name }),
    ).toThrow(`Agent: ${message}`);
  });

  test('a missing name (untyped callers) is refused too', () => {
    // @ts-expect-error - the name is required
    expect(() => Agent.of()).toThrow('Agent.of: name must match');
    expect(Agent.of('A_b-9'.padEnd(64, 'x'))).toBeInstanceOf(AgentFactory);
  });

  test('an invalid emit names the agent', async () => {
    const agent = Agent.of('answerer')
      .logic(async ({ emit }) => {
        emit({ name: 'nope', payload: {} } as never);
      })
      .produce({});

    await expect(agent.invoke()).rejects.toMatchObject({
      agentId: 'answerer',
      message: expect.stringContaining('"answerer"'),
    });
  });

  test('types: Agent.of returns the builder AgentFactory.run() returns', () => {
    expectTypeOf(Agent.of).parameters.toEqualTypeOf<[name: string]>();
    expectTypeOf(Agent.of('a')).toEqualTypeOf(AgentFactory.run());
    const factory = Agent.of('a').params(S.Struct({ n: S.Number }));
    expectTypeOf(factory.produce).parameters.toEqualTypeOf<
      [params: { readonly n: number }, options?: { name?: string }]
    >();
    expectTypeOf(
      factory
        .logic(async () => {})
        .produce({ n: 1 })
        .getName(),
    ).toEqualTypeOf<string | undefined>();
  });
});
