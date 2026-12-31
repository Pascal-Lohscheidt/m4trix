import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vitest } from 'vitest';
import { Agent } from './agent.js';
import { AgentNetworkEvent } from './agent-network/agent-network-event.js';
import { DependencyLayer } from './dependency-layer.js';
import { AgentToolCollection, Tool, type ToolDefinition } from './tool.js';
import type { ToolModelError, ToolModelResult } from './tool-errors.js';
import {
  ToolDefinitionError,
  ToolExecutionError,
  ToolInputError,
  ToolOutputError,
  ToolTimeoutError,
} from './tool-errors.js';
import type { ToolResult } from './tool-result.js';
import type { RunTraceScope, TraceRunType } from './tracing/network-tracer.js';
import type { ValidationIssue } from './validation-issue.js';

describe('Tool', () => {
  test('creates tool definition with schema and dependency layers', () => {
    const dbLayer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({ url: S.String }),
    }).define<{ query: (sql: string) => Promise<string> }>();

    const findUser = Tool.of({ name: 'findUser', description: 'Find a user by id' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ name: S.String }))
      .dependsOn(dbLayer)
      .define(async ({ input, layers, toolCallId }) => {
        expectTypeOf(input).toEqualTypeOf({} as { readonly id: string });
        expectTypeOf(layers.Db.config).toEqualTypeOf({} as { readonly url: string });
        expectTypeOf(layers.Db.query).toEqualTypeOf(async (_sql: string): Promise<string> => '');
        expectTypeOf(toolCallId).toEqualTypeOf('' as string);
        const name = await layers.Db.query(input.id);
        return { name };
      });

    expect(findUser.schema.name).toBe('findUser');
    expect(findUser.schema.description).toBe('Find a user by id');
    expect(findUser.dependencyLayers).toEqual([dbLayer]);
  });

  test('bound tool decodes input and output', async () => {
    const query = vitest.fn(async () => 'Ada');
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

    const bound = findUser.bind({
      layers: {
        Db: {
          config: { url: 'memory' },
          query,
        },
      },
    });

    await expect(bound.execute({ id: 123 })).rejects.toThrow();
    await expect(bound.execute({ id: 'user-1' })).resolves.toEqual({ name: 'Ada' });
    expect(query).toHaveBeenCalledWith('user-1');
  });

  test('bound tool validates output', async () => {
    const tool = Tool.of({ name: 'badTool', description: 'Returns invalid output' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ name: S.String }))
      .define(() => ({ name: 123 }) as unknown as { name: string });

    await expect(tool.bind({ layers: {} }).execute({ id: 'user-1' })).rejects.toThrow();
  });

  test('bound tool receives injected emit as a side effect without changing output', async () => {
    const ToolUsed = AgentNetworkEvent.of(
      'tool-used',
      S.Struct({
        toolCallId: S.String,
        toolName: S.String,
        phase: S.Literals(['start', 'end']),
      }),
    );
    const emit = vitest.fn();
    const toolCallIds: string[] = [];

    const tool = Tool.of({ name: 'echo', description: 'Echo input' })
      .emits([ToolUsed])
      .input(S.Struct({ text: S.String }))
      .output(S.Struct({ text: S.String }))
      .define(({ input, emit, toolCallId }) => {
        toolCallIds.push(toolCallId);
        emit(ToolUsed.make({ toolCallId, toolName: 'echo', phase: 'start' }));
        return input;
      });

    const bound = tool.bind({ layers: {}, emit });

    await expect(bound.execute({ text: 'hello' })).resolves.toEqual({ text: 'hello' });
    await expect(bound.execute({ text: 'again' })).resolves.toEqual({ text: 'again' });
    expect(tool.emitEvents).toEqual([ToolUsed]);
    expect(toolCallIds).toHaveLength(2);
    expect(toolCallIds[0]).toEqual(expect.any(String));
    expect(toolCallIds[1]).toEqual(expect.any(String));
    expect(toolCallIds[0]).not.toBe(toolCallIds[1]);
    expect(emit).toHaveBeenNthCalledWith(1, {
      name: 'tool-used',
      payload: { toolCallId: toolCallIds[0], toolName: 'echo', phase: 'start' },
    });
    expect(emit).toHaveBeenNthCalledWith(2, {
      name: 'tool-used',
      payload: { toolCallId: toolCallIds[1], toolName: 'echo', phase: 'start' },
    });
  });

  test('bound tool receives injected ask', async () => {
    const ToolUsed = AgentNetworkEvent.of('tool-used', S.Struct({ text: S.String }));
    const ToolResult = AgentNetworkEvent.of('tool-result', S.Struct({ ok: S.Boolean }));
    const ask = vitest.fn(async () => ({ ok: true }));

    const tool = Tool.of({ name: 'echo', description: 'Echo input' })
      .emits([ToolUsed])
      .input(S.Struct({ text: S.String }))
      .output(S.Struct({ ok: S.Boolean }))
      .define(({ input, ask }) =>
        ask(ToolUsed.make({ text: input.text }), ToolResult, { timeout: '10 millis' }),
      );

    const bound = tool.bind({ layers: {}, ask });

    await expect(bound.execute({ text: 'hello' })).resolves.toEqual({ ok: true });
    expect(ask).toHaveBeenCalledWith(
      { name: 'tool-used', payload: { text: 'hello' } },
      ToolResult,
      { timeout: '10 millis' },
    );
  });

  test('ask rejects when the tool is unbound', async () => {
    const ToolUsed = AgentNetworkEvent.of('tool-used', S.Struct({ text: S.String }));
    const Done = AgentNetworkEvent.of('done', S.Struct({}));

    const tool = Tool.of({ name: 'echo', description: 'Echo input' })
      .emits([ToolUsed])
      .input(S.Struct({ text: S.String }))
      .output(S.Struct({ ok: S.Boolean }))
      .define(async ({ input, ask }) => {
        await ask(ToolUsed.make({ text: input.text }), Done);
        return { ok: true };
      });

    await expect(tool.bind({ layers: {} }).execute({ text: 'hello' })).rejects.toThrow(
      'ask is only available to a tool of an agent running in a network: in a test, pass `ask` to `bind`',
    );
  });

  test('what only the runtime passes is no option of bind', () => {
    const tool = Tool.of({ name: 'echo', description: 'Echo input' }).define(() => 'x');
    type Options = Parameters<typeof tool.bind>[0];
    expectTypeOf<Options>().toHaveProperty('ask');
    expectTypeOf<Options>().not.toHaveProperty('agentId');
    expectTypeOf<Options>().not.toHaveProperty('onInvalidEmit');
  });

  test('throws on duplicate layer names', () => {
    const layer = DependencyLayer.of({
      name: 'Db',
      config: S.Struct({}),
    });

    expect(() =>
      Tool.of({ name: 'findUser', description: 'Find a user by id' })
        .input(S.Struct({ id: S.String }))
        .output(S.Struct({ name: S.String }))
        .dependsOn(layer)
        .dependsOn(layer)
        .define(() => ({ name: 'Ada' })),
    ).toThrow(/Duplicate layer name: Db/);
  });
});

describe('Tool without .input() or .output()', () => {
  const nothing = S.Struct({});
  type Nothing = typeof nothing.Type;
  const clock = Tool.of({ name: 'clock', description: 'The time' }).define(({ input }) => {
    expectTypeOf(input).toEqualTypeOf<Nothing>();
    return { now: 12, received: input };
  });

  test('takes no input: its function gets an empty object, whatever a model sends', async () => {
    const bound = clock.bind({ layers: {} });

    for (const sent of [{}, null, undefined, { query: 'x' }, 'text', []]) {
      expect(await bound.execute(sent)).toEqual({ now: 12, received: {} });
    }
    // The schema agrees with the tool: a loop asks it whether a call can run.
    expect(S.is(clock.schema.input)({})).toBe(true);
    expect(await bound.needsApproval(null)).toBe(false);
  });

  test('its rule for approvals gets that input too', async () => {
    const rule = vitest.fn((_input: object) => true);
    const guarded = Tool.of({ name: 'reset', description: 'Resets' })
      .needsApproval(rule)
      .define(() => 'done');

    expect(await guarded.bind({ layers: {} }).needsApproval(null)).toBe(true);
    expect(rule).toHaveBeenCalledWith({}, expect.anything());
  });

  test('a field of the input that is not there does not compile', () => {
    Tool.of({ name: 'typo', description: 'Forgot .input()' }).define(({ input }) => {
      // @ts-expect-error the tool declares no input
      return input.query;
    });
  });

  test('the output is typed as what the function returns', async () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ find(id: string): Promise<User> }>();
    type User = { id: string; tags: string[]; seen?: Date };
    const findUser = Tool.of({ name: 'findUser', description: 'Finds a user' })
      .input(S.Struct({ id: S.String }))
      .dependsOn(Db)
      .define(async ({ input, layers }) => {
        const user = await layers.Db.find(input.id);
        return user.tags.length > 0 ? user : { error: `No tags on ${input.id}` };
      });
    const log = Tool.of({ name: 'log', description: 'Logs' })
      .input(S.Struct({ text: S.String }))
      .define(({ input }) => {
        expectTypeOf(input).toEqualTypeOf<{ readonly text: string }>();
      });

    expectTypeOf(findUser).toEqualTypeOf<
      ToolDefinition<{ readonly id: string }, User | { error: string }, typeof Db>
    >();
    expectTypeOf(log).toEqualTypeOf<ToolDefinition<{ readonly text: string }, void>>();
    expectTypeOf(clock).toEqualTypeOf<
      ToolDefinition<Nothing, { now: number; received: Nothing }>
    >();

    const user: User = { id: 'u1', tags: ['a'], seen: new Date(0) };
    const bound = findUser.bind({ layers: { Db: { find: async () => user } } });
    // Passed on as it is, not a copy of it.
    expect(await bound.execute({ id: 'u1' })).toBe(user);
    expect(await log.bind({ layers: {} }).execute({ text: 'hi' })).toBeUndefined();
  });

  test('a declared output still says what the function may return', () => {
    const Order = S.Struct({ status: S.Literals(['open', 'done']) });
    const status = Tool.of({ name: 'status', description: 'Status' }).output(Order);

    expectTypeOf(status.define(() => ({ status: 'open' }))).toEqualTypeOf<
      ToolDefinition<Nothing, typeof Order.Type>
    >();
    // The function's context types what TypeScript could not infer by itself.
    status.define(() => new Promise((resolve) => resolve({ status: 'open' })));
    // @ts-expect-error not one of the literals
    status.define(() => ({ status: 'closed' }));
    // @ts-expect-error a field is missing
    status.define(async () => ({}));
  });

  test('works in a function that is generic over the output', async () => {
    const cached = <T>(name: string, output: S.Schema<T>, read: () => T | Promise<T>) => {
      const tool = Tool.of({ name, description: 'Cached' }).output(output).define(read);
      const typed: ToolDefinition<Nothing, T> = tool;
      return typed;
    };
    const tool = cached('size', S.Number, () => 3);

    expectTypeOf(tool).toEqualTypeOf<ToolDefinition<Nothing, number>>();
    expect(await tool.bind({ layers: {} }).execute({})).toBe(3);
  });

  test.each([
    ['a Map', () => ({ found: [new Map()] }), 'found[0]', /a Map/],
    ['a class instance', () => new (class Point {})(), '', /a Point/],
    ['a bigint', () => ({ cents: 5n }), 'cents', /a bigint/],
  ])('refuses to return what JSON cannot hold: %s', async (_name, run, path, message) => {
    const bound = Tool.of({ name: 'odd', description: 'Odd' }).define(run).bind({ layers: {} });

    const error = await bound.execute({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolOutputError);
    expect((error as ToolOutputError).issues).toEqual([
      { path, message: expect.stringMatching(message) },
    ]);
    expect(await bound.executeForModel({})).toMatchObject({
      ok: false,
      error: { kind: 'invalid_output' },
    });
  });
});

describe('AgentToolCollection', () => {
  test('exposes raw schemas and dependency-injected tools', async () => {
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

    const collection = new AgentToolCollection<typeof findUser, typeof dbLayer, never>(
      [findUser],
      {
        Db: {
          config: { url: 'memory' },
          query: async () => 'Ada',
        },
      },
      () => {},
    );

    expect(collection.toToolSchemas()).toEqual([findUser.schema]);
    await expect(collection.toTools()[0]?.execute({ id: 'user-1' })).resolves.toEqual({
      name: 'Ada',
    });
    expectTypeOf(collection.toToolSchemas()[0]).toEqualTypeOf(findUser.schema);
  });

  test('ToolDefinition type captures executable tool shape', () => {
    const tool = Tool.of({ name: 'echo', description: 'Echo input' })
      .input(S.Struct({ text: S.String }))
      .output(S.Struct({ text: S.String }))
      .define(({ input }) => input);

    const definition: ToolDefinition<{ text: string }, { text: string }, never> = tool;
    expect(definition.schema.name).toBe('echo');
  });
});

describe('Tool run controls', () => {
  test('execution ctx exposes signal and complete', () => {
    Tool.of({ name: 'typed', description: 'Typed run controls' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(({ signal, complete }) => {
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
        expectTypeOf(complete).toEqualTypeOf<() => void>();
        return {};
      });
  });

  test('bound tool receives the bound signal and complete', async () => {
    const complete = vitest.fn();
    const controller = new AbortController();
    const seen: AbortSignal[] = [];
    const tool = Tool.of({ name: 'finish', description: 'Completes the run' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(({ signal, complete: done }) => {
        seen.push(signal);
        done();
        return {};
      });

    await tool.bind({ layers: {}, signal: controller.signal, complete }).execute({});

    expect(seen).toEqual([controller.signal]);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  test('unbound tool gets a signal that never aborts and a no-op complete', async () => {
    let signal: AbortSignal | undefined;
    const tool = Tool.of({ name: 'standalone', description: 'No run' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define((ctx) => {
        signal = ctx.signal;
        ctx.complete();
        return {};
      });

    await expect(tool.bind({ layers: {} }).execute({})).resolves.toEqual({});
    expect(signal?.aborted).toBe(false);
  });

  test('AgentToolCollection threads run controls into its tools', async () => {
    const controller = new AbortController();
    let signal: AbortSignal | undefined;
    const tool = Tool.of({ name: 'probe', description: 'Records its signal' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define((ctx) => {
        signal = ctx.signal;
        return {};
      });
    const collection = new AgentToolCollection([tool], {}, () => {}, undefined, {
      signal: controller.signal,
    });

    await collection.toTools()[0]?.execute({});

    expect(signal).toBe(controller.signal);
  });
});

describe('Tool name validation', () => {
  test.each([
    'findUser',
    'find_user',
    'find-user',
    'a',
    'A1_b-2',
    'x'.repeat(64),
  ])('accepts provider-safe name %s', (name) => {
    expect(() => Tool.of({ name, description: 'ok' })).not.toThrow();
  });

  test.each([
    '',
    'find user',
    'find.user',
    'tool/name',
    'naïve',
    'x'.repeat(65),
  ])('rejects invalid name %j at Tool.of() time', (name) => {
    expect(() => Tool.of({ name, description: 'bad' })).toThrow(ToolDefinitionError);
    expect(() => Tool.of({ name, description: 'bad' })).toThrow(
      /must match \^\[a-zA-Z0-9_-\]\{1,64\}\$/,
    );
  });
});

describe('Tool typed errors', () => {
  const lookup = vitest.fn((_: { user: { id: string } }) => ({ name: 'Ada' }));
  const findUser = Tool.of({ name: 'findUser', description: 'Find a user' })
    .input(S.Struct({ user: S.Struct({ id: S.String }), tags: S.Array(S.String), limit: S.Number }))
    .output(S.Struct({ name: S.String }))
    .define(({ input }) => lookup(input));

  test('execute rejects invalid input with ToolInputError and path-level issues', async () => {
    lookup.mockClear();
    const error = await findUser
      .bind({ layers: {} })
      .execute({ user: { id: 1 }, tags: ['a', 2] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolInputError);
    const inputError = error as ToolInputError;
    expect(inputError._tag).toBe('ToolInputError');
    expect(inputError.toolName).toBe('findUser');
    expect(inputError.issues).toEqual([
      { path: 'user.id', message: 'Expected string' },
      { path: 'tags[1]', message: 'Expected string' },
      { path: 'limit', message: 'Missing key' },
    ]);
    expect(inputError.message).toBe(
      'Invalid input for tool "findUser":\n' +
        '- user.id: Expected string\n' +
        '- tags[1]: Expected string\n' +
        '- limit: Missing key',
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  test('a root-level input issue has an empty path', async () => {
    const error = await findUser
      .bind({ layers: {} })
      .execute('not an object')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolInputError);
    expect((error as ToolInputError).issues).toEqual([{ path: '', message: 'Expected object' }]);
    expect((error as ToolInputError).message).toContain('- (root): Expected');
  });

  test('execute rejects output that fails its schema with ToolOutputError', async () => {
    const broken = Tool.of({ name: 'broken', description: 'Returns invalid output' })
      .input(S.Struct({}))
      .output(S.Struct({ name: S.String }))
      .define(() => ({ name: 123 }) as unknown as { name: string });

    const error = await broken
      .bind({ layers: {} })
      .execute({})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolOutputError);
    expect((error as ToolOutputError)._tag).toBe('ToolOutputError');
    expect((error as ToolOutputError).issues).toEqual([
      { path: 'name', message: 'Expected string' },
    ]);
    expect((error as ToolOutputError).message).toMatch(
      /^Tool "broken" returned output that does not match its output schema/,
    );
  });

  test('execute wraps a thrown error in ToolExecutionError preserving the cause', async () => {
    const cause = new Error('database is down');
    const failing = Tool.of({ name: 'failing', description: 'Throws' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(() => {
        throw cause;
      });

    const error = await failing
      .bind({ layers: {} })
      .execute({})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolExecutionError);
    const executionError = error as ToolExecutionError;
    expect(executionError._tag).toBe('ToolExecutionError');
    expect(executionError.cause).toBe(cause);
    expect(executionError.attempts).toBe(1);
    expect(executionError.message).toBe('Tool "failing" failed: database is down');
  });

  test('a rejected promise and a non-Error throw are wrapped too', async () => {
    const rejecting = Tool.of({ name: 'rejecting', description: 'Rejects with a string' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(async () => Promise.reject('quota exceeded'));

    const error = await rejecting
      .bind({ layers: {} })
      .execute({})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolExecutionError);
    expect((error as ToolExecutionError).cause).toBe('quota exceeded');
    expect((error as ToolExecutionError).message).toBe('Tool "rejecting" failed: quota exceeded');
  });

  test('error classes are typed and tagged', () => {
    expectTypeOf<ToolInputError['_tag']>().toEqualTypeOf<'ToolInputError'>();
    expectTypeOf<ToolOutputError['_tag']>().toEqualTypeOf<'ToolOutputError'>();
    expectTypeOf<ToolExecutionError['_tag']>().toEqualTypeOf<'ToolExecutionError'>();
    expectTypeOf<ToolDefinitionError['_tag']>().toEqualTypeOf<'ToolDefinitionError'>();
    expectTypeOf<ToolInputError['issues']>().toEqualTypeOf<ReadonlyArray<ValidationIssue>>();
    expectTypeOf<ToolOutputError['issues']>().toEqualTypeOf<ReadonlyArray<ValidationIssue>>();
    expectTypeOf<ToolModelError['issues']>().toEqualTypeOf<
      ReadonlyArray<ValidationIssue> | undefined
    >();
    expectTypeOf<ToolExecutionError['cause']>().toEqualTypeOf<unknown>();
    expectTypeOf<ToolInputError>().toExtend<Error>();
  });
});

describe('Tool executeForModel', () => {
  const greet = Tool.of({ name: 'greet', description: 'Greets someone' })
    .input(S.Struct({ name: S.String }))
    .output(S.Struct({ greeting: S.String }))
    .define(({ input }) => {
      if (input.name === 'crash') throw new Error('greeter crashed');
      if (input.name === 'bug') return { greeting: 42 } as unknown as { greeting: string };
      return { greeting: `Hello ${input.name}` };
    });
  const bound = greet.bind({ layers: {} });

  test('returns ok with the decoded output', async () => {
    await expect(bound.executeForModel({ name: 'Ada' })).resolves.toEqual({
      ok: true,
      output: { greeting: 'Hello Ada' },
    });
  });

  test('returns invalid_input with issues the model can fix', async () => {
    await expect(bound.executeForModel({ name: 7 })).resolves.toEqual({
      ok: false,
      error: {
        kind: 'invalid_input',
        message: 'Invalid input for tool "greet":\n- name: Expected string',
        issues: [{ path: 'name', message: 'Expected string' }],
      },
    });
  });

  test('returns execution_error with what the tool threw only, never a stack trace', async () => {
    const result = await bound.executeForModel({ name: 'crash' });

    // The model knows which tool it called; the error for your code says it.
    expect(result).toEqual({
      ok: false,
      error: { kind: 'execution_error', message: 'greeter crashed', errorName: 'Error' },
    });
    expect(JSON.stringify(result)).not.toMatch(/\n\s+at /);
    await expect(bound.execute({ name: 'crash' })).rejects.toThrow(
      'Tool "greet" failed: greeter crashed',
    );
  });

  test('an error without a message is no empty result', async () => {
    const silent = Tool.of({ name: 'silent', description: 'Throws nothing to read' }).define(() => {
      throw new Error();
    });

    expect(await silent.bind({ layers: {} }).executeForModel({})).toEqual({
      ok: false,
      error: {
        kind: 'execution_error',
        message: 'The tool failed and did not say why',
        errorName: 'Error',
      },
    });
  });

  test('returns invalid_output without exposing the offending values', async () => {
    const result = await bound.executeForModel({ name: 'bug' });

    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'invalid_output',
        message:
          'Tool "greet" returned an invalid result. This is a bug in the tool, not in your ' +
          'input; retrying with different arguments will not help.',
        errorName: 'ToolOutputError',
      },
    });
  });

  test('propagates cancellation instead of returning a model result', async () => {
    const controller = new AbortController();
    const reason = new Error('run cancelled');
    const slow = Tool.of({ name: 'slow', description: 'Waits for abort' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(
        ({ signal }) =>
          new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      );
    const run = slow.bind({ layers: {}, signal: controller.signal });

    const pending = run.executeForModel({});
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    await expect(run.execute({})).rejects.toBe(reason);
    await expect(run.executeForModel({})).rejects.toBe(reason);
  });

  test('cancellation wins even when the abort reason is itself a tool error', async () => {
    const controller = new AbortController();
    const reason = new ToolExecutionError('upstream', new Error('sibling tool failed'));
    const tool = Tool.of({ name: 'waits', description: 'Waits for abort' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(
        ({ signal }) =>
          new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
          }),
      );

    const pending = tool.bind({ layers: {}, signal: controller.signal }).executeForModel({});
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  test('a per-call signal cancels the call the same way', async () => {
    const controller = new AbortController();
    controller.abort('stop');
    const run = vitest.fn(() => ({}));
    const tool = Tool.of({ name: 'noop', description: 'Does nothing' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .define(run);

    await expect(
      tool.bind({ layers: {} }).executeForModel({}, { signal: controller.signal }),
    ).rejects.toBe('stop');
    expect(run).not.toHaveBeenCalled();
  });

  test('result type is a discriminated union over the output type', async () => {
    const result = await bound.executeForModel({ name: 'Ada' });

    expectTypeOf(result).toEqualTypeOf<ToolModelResult<{ readonly greeting: string }>>();
    if (result.ok) {
      expectTypeOf(result.output).toEqualTypeOf<{ readonly greeting: string }>();
    } else {
      expectTypeOf(result.error.kind).toEqualTypeOf<
        'invalid_input' | 'execution_error' | 'timeout' | 'invalid_output'
      >();
      expectTypeOf(result.error.message).toEqualTypeOf<string>();
      expectTypeOf(result.error.issues).toEqualTypeOf<
        ReadonlyArray<{ readonly path: string; readonly message: string }> | undefined
      >();
    }
  });
});

describe('Tool.result', () => {
  const png = new Uint8Array([137, 80, 78, 71]);
  const shoot = Tool.of({ name: 'shoot', description: 'Takes a picture of a page' })
    .input(S.Struct({ url: S.String }))
    .output(S.Struct({ width: S.Number, height: S.Number }));
  const size = { width: 800, height: 600 };
  const picture = { type: 'file', mediaType: 'image/png', data: png } as const;

  test('shows the model something else than what the code gets', async () => {
    const { scope, spans } = fakeTraceScope();
    const bound = shoot
      .define(async () =>
        Tool.result({ output: size, content: [{ type: 'text', text: '800 × 600' }, picture] }),
      )
      .bind({ layers: {}, tracing: scope });

    await expect(bound.execute({ url: '/' })).resolves.toEqual(size);
    await expect(bound.executeForModel({ url: '/' })).resolves.toEqual({
      ok: true,
      output: size,
      content: [
        { type: 'text', text: '800 × 600' },
        { type: 'file', mediaType: 'image/png', data: 'iVBORw==' },
      ],
    });
    // A trace is no place for files.
    const ends = [{ output: size, error: undefined }];
    expect(spans).toMatchObject([{ ends }, { ends }]);
  });

  test('is only the output when there is nothing in its content', async () => {
    const bound = shoot
      .define(() => Tool.result({ output: size, content: [] }))
      .bind({ layers: {} });

    await expect(bound.executeForModel({ url: '/' })).resolves.toEqual({ ok: true, output: size });
  });

  test('has its output checked as any other', async () => {
    const bound = shoot
      .define(() => Tool.result({ output: { width: '800' } as never, content: [picture] }))
      .bind({ layers: {} });

    await expect(bound.execute({ url: '/' })).rejects.toBeInstanceOf(ToolOutputError);
    await expect(bound.executeForModel({ url: '/' })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'invalid_output' },
    });
  });

  test('says what is wrong with its content', async () => {
    const bound = shoot
      .define(() =>
        Tool.result({ output: size, content: [{ ...picture, data: 'https://example.com/a.png' }] }),
      )
      .bind({ layers: {} });

    await expect(bound.execute({ url: '/' })).rejects.toMatchObject({
      name: 'ToolOutputError',
      issues: [{ path: 'content[0].data', message: expect.stringContaining('got a URL') }],
    });
  });

  test('may come from a tool with a JSON Schema, and from a retried or timed one', async () => {
    const parameters = { type: 'object', properties: {} } as const;
    const json = Tool.fromJsonSchema({
      name: 'shoot',
      description: 'Takes a picture',
      parameters,
      execute: () => Tool.result({ output: 'ok', content: [picture] }),
    });
    let calls = 0;
    const retried = shoot
      .retry({ times: 1 })
      .timeout('1 second')
      .define(() => {
        if (++calls === 1) throw new Error('busy');
        return Tool.result({ output: size, content: [picture] });
      });

    for (const tool of [json, retried]) {
      await expect(tool.bind({ layers: {} }).executeForModel({ url: '/' })).resolves.toMatchObject({
        ok: true,
        content: [{ type: 'file', data: 'iVBORw==' }],
      });
    }
  });

  test('has the type of its output, and nothing of its content', () => {
    const declared = shoot.define(() => Tool.result({ output: size, content: [picture] }));
    type Size = { readonly width: number; readonly height: number };
    expectTypeOf(declared.bind({ layers: {} }).execute).returns.resolves.toEqualTypeOf<Size>();
    expectTypeOf(Tool.result({ output: 1, content: [] })).toEqualTypeOf<ToolResult<number>>();

    const open = Tool.of({ name: 'open', description: 'Has no .output()' });
    const content = [picture];
    const executeOf = <T>(tool: ToolDefinition<unknown, T>) => tool.bind({ layers: {} }).execute;
    const free = open.define(async () => Tool.result({ output: 'ok', content }));
    expectTypeOf(executeOf(free)).returns.resolves.toEqualTypeOf<string>();
    const some = open.define(() => (png.length > 4 ? Tool.result({ output: 1, content }) : 2));
    expectTypeOf(executeOf(some)).returns.resolves.toEqualTypeOf<number>();
    // Objects that only look like one are outputs, as they always were.
    const alike = open.define(() => ({ output: 1, content }));
    expectTypeOf(executeOf(alike)).returns.resolves.toEqualTypeOf<{
      output: number;
      content: Array<typeof picture>;
    }>();
    const half = open.define(async () => ({ output: 1, ok: true }));
    expectTypeOf(executeOf(half)).returns.resolves.toEqualTypeOf<{ output: number; ok: boolean }>();

    // One way with a file, one without.
    shoot.define(({ input }) =>
      input.url === '/' ? Tool.result({ output: size, content: [picture] }) : size,
    );
    // @ts-expect-error the output is not the declared one
    shoot.define(() => Tool.result({ output: { width: '800' }, content: [] }));
    // @ts-expect-error a file needs its media type
    Tool.result({ output: 1, content: [{ type: 'file', data: png }] });
    // @ts-expect-error without content, return the output itself
    Tool.result({ output: 1 });
  });
});

describe('Tool timeout', () => {
  test('rejects with ToolTimeoutError and aborts the tool signal', async () => {
    const runController = new AbortController();
    let toolSignal: AbortSignal | undefined;
    const waits = Tool.of({ name: 'waits', description: 'Waits until aborted' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .timeout('20 millis')
      .define(({ signal }) => {
        toolSignal = signal;
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      });

    const error = await waits
      .bind({ layers: {}, signal: runController.signal })
      .execute({})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolTimeoutError);
    expect((error as ToolTimeoutError)._tag).toBe('ToolTimeoutError');
    expect((error as ToolTimeoutError).toolName).toBe('waits');
    expect((error as ToolTimeoutError).timeoutMs).toBe(20);
    expect((error as ToolTimeoutError).message).toBe('Tool "waits" timed out after 20ms');
    expect(toolSignal?.aborted).toBe(true);
    expect(toolSignal?.reason).toBe(error);
    // The timeout aborts only this call, never the calling run.
    expect(runController.signal.aborted).toBe(false);
  });

  test('times out a tool that ignores its signal', async () => {
    const hangs = Tool.of({ name: 'hangs', description: 'Never settles' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .timeout(15)
      .define(() => new Promise<never>(() => {}));

    await expect(hangs.bind({ layers: {} }).execute({})).rejects.toBeInstanceOf(ToolTimeoutError);
    await expect(hangs.bind({ layers: {} }).executeForModel({})).resolves.toEqual({
      ok: false,
      error: { kind: 'timeout', message: 'Tool "hangs" timed out after 15ms' },
    });
  });

  test('a tool finishing in time is unaffected', async () => {
    const fast = Tool.of({ name: 'fast', description: 'Answers at once' })
      .input(S.Struct({}))
      .output(S.Struct({ ok: S.Boolean }))
      .timeout('1 second')
      .define(() => ({ ok: true }));

    await expect(fast.bind({ layers: {} }).execute({})).resolves.toEqual({ ok: true });
  });

  test.each([0, -5, Number.NaN])('rejects a non-positive timeout %s at definition', (ms) => {
    expect(() => Tool.of({ name: 'bad', description: 'Bad timeout' }).timeout(ms)).toThrow(
      ToolDefinitionError,
    );
  });

  test('timeout() preserves the builder generics', () => {
    const builder = Tool.of({ name: 'typed', description: 'Typed' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ ok: S.Boolean }));

    expectTypeOf(builder.timeout('1 second')).toEqualTypeOf(builder);
    expectTypeOf<ToolTimeoutError['_tag']>().toEqualTypeOf<'ToolTimeoutError'>();
  });
});

describe('Tool retry', () => {
  afterEach(() => {
    vitest.useRealTimers();
  });

  const flaky = (failures: number, onCall?: (call: number) => void) => {
    let calls = 0;
    const toolCallIds: string[] = [];
    const tool = Tool.of({ name: 'flaky', description: 'Fails a few times' })
      .input(S.Struct({}))
      .output(S.Struct({ calls: S.Number }))
      .retry({ times: 2 })
      .define(({ toolCallId }) => {
        calls += 1;
        toolCallIds.push(toolCallId);
        onCall?.(calls);
        if (calls <= failures) throw new Error(`failure ${calls}`);
        return { calls };
      });
    return { tool, calls: () => calls, toolCallIds };
  };

  test('retries execution errors and succeeds within the budget', async () => {
    const { tool, calls, toolCallIds } = flaky(2);

    await expect(tool.bind({ layers: {} }).execute({})).resolves.toEqual({ calls: 3 });
    expect(calls()).toBe(3);
    expect(new Set(toolCallIds).size).toBe(1);
  });

  test('gives up after times + 1 attempts with the last cause', async () => {
    const { tool, calls } = flaky(10);

    const error = await tool
      .bind({ layers: {} })
      .execute({})
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolExecutionError);
    expect((error as ToolExecutionError).attempts).toBe(3);
    expect(((error as ToolExecutionError).cause as Error).message).toBe('failure 3');
    expect(calls()).toBe(3);
  });

  test('never retries invalid input or invalid output', async () => {
    let calls = 0;
    const tool = Tool.of({ name: 'buggy', description: 'Returns invalid output' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ name: S.String }))
      .retry({ times: 3 })
      .define(() => {
        calls += 1;
        return { name: 1 } as unknown as { name: string };
      });
    const bound = tool.bind({ layers: {} });

    await expect(bound.execute({ id: 1 })).rejects.toBeInstanceOf(ToolInputError);
    expect(calls).toBe(0);
    await expect(bound.execute({ id: 'a' })).rejects.toBeInstanceOf(ToolOutputError);
    expect(calls).toBe(1);
  });

  test('never retries a timed-out attempt', async () => {
    let calls = 0;
    const tool = Tool.of({ name: 'slow', description: 'Hangs' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .timeout(10)
      .retry({ times: 3 })
      .define(() => {
        calls += 1;
        return new Promise<never>(() => {});
      });

    await expect(tool.bind({ layers: {} }).execute({})).rejects.toBeInstanceOf(ToolTimeoutError);
    expect(calls).toBe(1);
  });

  test('stops retrying once the signal is aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('run ended');
    const { tool, calls } = flaky(10, () => controller.abort(reason));

    await expect(tool.bind({ layers: {}, signal: controller.signal }).execute({})).rejects.toBe(
      reason,
    );
    expect(calls()).toBe(1);
  });

  test('waits an exponential backoff between attempts', async () => {
    vitest.useFakeTimers();
    let calls = 0;
    const tool = Tool.of({ name: 'backoff', description: 'Fails twice' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .retry({ times: 2, backoff: { base: '100 millis', factor: 2 } })
      .define(() => {
        calls += 1;
        if (calls < 3) throw new Error('not yet');
        return {};
      });

    const pending = tool.bind({ layers: {} }).execute({});
    await vitest.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vitest.advanceTimersByTimeAsync(99);
    expect(calls).toBe(1);
    await vitest.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await vitest.advanceTimersByTimeAsync(199);
    expect(calls).toBe(2);
    await vitest.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);
    await expect(pending).resolves.toEqual({});
  });

  test('backoff delays are capped by max', async () => {
    vitest.useFakeTimers();
    let calls = 0;
    const tool = Tool.of({ name: 'capped', description: 'Fails twice' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .retry({ times: 2, backoff: { base: '100 millis', factor: 10, max: '150 millis' } })
      .define(() => {
        calls += 1;
        if (calls < 3) throw new Error('not yet');
        return {};
      });

    const pending = tool.bind({ layers: {} }).execute({});
    await vitest.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    await vitest.advanceTimersByTimeAsync(150);
    expect(calls).toBe(3);
    await expect(pending).resolves.toEqual({});
  });

  test('a backoff longer than a timer can wait is as long as one can', async () => {
    vitest.useFakeTimers();
    let calls = 0;
    const tool = Tool.of({ name: 'patient', description: 'Fails once' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .retry({ times: 1, backoff: { base: '30 days' } })
      .define(() => {
        calls += 1;
        if (calls < 2) throw new Error('not yet');
        return {};
      });

    const pending = tool.bind({ layers: {} }).execute({});
    await vitest.advanceTimersByTimeAsync(24 * 24 * 60 * 60 * 1_000);
    expect(calls).toBe(1);
    await vitest.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    await expect(pending).resolves.toEqual({});
  });

  test('an abort during the backoff wait cancels immediately', async () => {
    vitest.useFakeTimers();
    const controller = new AbortController();
    let calls = 0;
    const tool = Tool.of({ name: 'waiting', description: 'Always fails' })
      .input(S.Struct({}))
      .output(S.Struct({}))
      .retry({ times: 5, backoff: { base: '1 second' } })
      .define(() => {
        calls += 1;
        throw new Error('nope');
      });

    const pending = tool
      .bind({ layers: {}, signal: controller.signal })
      .execute({})
      .catch((e: unknown) => e);
    await vitest.advanceTimersByTimeAsync(10);
    controller.abort('stop');

    await expect(pending).resolves.toBe('stop');
    expect(calls).toBe(1);
  });

  test.each([-1, 1.5, Number.NaN])('rejects invalid times %s at definition', (times) => {
    expect(() => Tool.of({ name: 'bad', description: 'Bad retry' }).retry({ times })).toThrow(
      ToolDefinitionError,
    );
  });

  test('retry() preserves the builder generics', () => {
    const builder = Tool.of({ name: 'typed', description: 'Typed' })
      .input(S.Struct({ id: S.String }))
      .output(S.Struct({ ok: S.Boolean }));

    expectTypeOf(builder.retry({ times: 1 })).toEqualTypeOf(builder);
    expectTypeOf(builder.retry({ times: 1 }).timeout('1 second')).toEqualTypeOf(builder);
  });

  test.each([
    'soon',
    Number.NaN,
    { seconds: Number.NaN },
  ])('takes no backoff that is no duration: %j', (wrong) => {
    const tool = Tool.of({ name: 'bad', description: 'Bad backoff' });
    const [base, max] = ['1 second' as const, wrong as '1 second'];

    expect(() => tool.retry({ times: 1, backoff: { base: max } })).toThrow('backoff base');
    expect(() => tool.retry({ times: 1, backoff: { base, max } })).toThrow('backoff max');
    expect(() => tool.timeout(max)).toThrow('timeout must be a positive, finite duration');
  });
});

type RecordedSpan = {
  type: TraceRunType;
  name: string;
  input: unknown;
  ends: Array<{ output: unknown; error: Error | undefined }>;
};

function fakeTraceScope(): { scope: RunTraceScope; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const scope: RunTraceScope = {
    runId: 'run-1',
    contextId: 'ctx-1',
    startRun: (type, name, input) => {
      const span: RecordedSpan = { type, name, input, ends: [] };
      spans.push(span);
      return {
        runId: `span-${spans.length}`,
        end: async (output, error) => {
          span.ends.push({ output, error });
        },
      };
    },
    flush: async () => {},
  };
  return { scope, spans };
}

describe('Tool tracing', () => {
  const divide = Tool.of({ name: 'divide', description: 'Divides two numbers' })
    .input(S.Struct({ a: S.Number, b: S.Number }))
    .output(S.Struct({ result: S.Number }))
    .define(({ input }) => {
      if (input.b === 0) throw new Error('division by zero');
      return { result: input.a / input.b };
    });

  test('opens a tool span with the raw input and ends it with the output', async () => {
    const { scope, spans } = fakeTraceScope();

    await divide.bind({ layers: {}, tracing: scope }).execute({ a: 6, b: 3 });

    expect(spans).toEqual([
      {
        type: 'tool',
        name: 'divide',
        input: { a: 6, b: 3 },
        ends: [{ output: { result: 2 }, error: undefined }],
      },
    ]);
  });

  test('ends the span with the typed error on failure', async () => {
    const { scope, spans } = fakeTraceScope();
    const bound = divide.bind({ layers: {}, tracing: scope });

    await expect(bound.execute({ a: 1, b: 0 })).rejects.toBeInstanceOf(ToolExecutionError);
    await bound.executeForModel({ a: 'x', b: 0 });

    expect(spans).toHaveLength(2);
    expect(spans[0]?.ends).toEqual([{ output: undefined, error: expect.any(ToolExecutionError) }]);
    expect(spans[1]?.input).toEqual({ a: 'x', b: 0 });
    expect(spans[1]?.ends).toEqual([{ output: undefined, error: expect.any(ToolInputError) }]);
  });

  test('a failing tracer never fails the tool', async () => {
    const throwingScope: RunTraceScope = {
      runId: 'run-1',
      contextId: 'ctx-1',
      startRun: () => {
        throw new Error('tracer down');
      },
      flush: async () => {},
    };
    const rejectingScope: RunTraceScope = {
      ...throwingScope,
      startRun: () => ({ runId: 'span', end: () => Promise.reject(new Error('export failed')) }),
    };

    await expect(
      divide.bind({ layers: {}, tracing: throwingScope }).execute({ a: 4, b: 2 }),
    ).resolves.toEqual({ result: 2 });
    await expect(
      divide.bind({ layers: {}, tracing: rejectingScope }).execute({ a: 4, b: 2 }),
    ).resolves.toEqual({ result: 2 });
  });

  test('AgentToolCollection threads its tracing scope into the tools', async () => {
    const { scope, spans } = fakeTraceScope();
    const collection = new AgentToolCollection([divide], {}, () => {}, undefined, {
      tracing: scope,
    });

    await collection.toTools()[0]?.execute({ a: 9, b: 3 });

    expect(spans.map((span) => [span.type, span.name])).toEqual([['tool', 'divide']]);
  });

  test('tools called in agent logic are traced under the invocation scope', async () => {
    const { scope, spans } = fakeTraceScope();
    const agent = Agent.of('agent')
      .tools(divide)
      .logic(async ({ tools }) => {
        await tools.toTools()[0]?.execute({ a: 8, b: 2 });
      })
      .produce();

    await agent.invoke({ tracing: scope });

    expect(spans).toEqual([
      {
        type: 'tool',
        name: 'divide',
        input: { a: 8, b: 2 },
        ends: [{ output: { result: 4 }, error: undefined }],
      },
    ]);
  });
});
