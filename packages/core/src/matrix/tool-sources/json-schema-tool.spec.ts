// @vitest-environment node
import { describe, expect, expectTypeOf, test } from 'vitest';
import { type BoundTool, Tool } from '../tool.js';
import { ToolApprovalError, ToolDefinitionError, ToolInputError } from '../tool-errors.js';

/** A tool described by `parameters` that returns its input; what `execute` gets and refuses. */
const echo = (parameters: Record<string, unknown>) => {
  const tool = Tool.fromJsonSchema({
    name: 'echo',
    description: 'Returns its input',
    parameters,
    execute: ({ input }) => input,
  }).bind({ layers: {} });
  return {
    ...tool,
    /** The issues of an input as `path: message` lines; `undefined` when it is accepted. */
    issuesOf: (input: unknown) =>
      tool.execute(input).then(
        () => undefined,
        (error: ToolInputError) => error.issues.map(({ path }) => path),
      ),
  };
};

const object = (properties: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...more,
});

describe('Tool.fromJsonSchema', () => {
  test('runs with the input of the model, and a model is told the schema as it was given', async () => {
    const parameters = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { city: { type: 'string', description: 'City', 'x-ui': 'select' } },
      required: ['city'],
      oneOf: [{ required: ['city'] }],
    };
    const weather = Tool.fromJsonSchema({
      name: 'weather',
      description: 'Weather of a city',
      parameters,
      execute: async ({ input, signal, toolCallId }) => {
        expectTypeOf(input).toEqualTypeOf<Record<string, unknown>>();
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
        return { city: input.city, toolCallId };
      },
    });
    const bound = weather.bind({ layers: {} });

    expect(weather.toJsonSchema()).toEqual({
      name: 'weather',
      description: 'Weather of a city',
      parameters,
    });
    expect(bound.toJsonSchema()).toEqual(weather.toJsonSchema());
    expect(await bound.execute({ city: 'Ulm' }, { toolCallId: 'c1' })).toEqual({
      city: 'Ulm',
      toolCallId: 'c1',
    });
    expectTypeOf(bound).toEqualTypeOf<
      BoundTool<Record<string, unknown>, { city: unknown; toolCallId: string }>
    >();
  });

  test('keeps its own copy of the schema', () => {
    const parameters = object({ a: { type: 'string' } });
    const tool = Tool.fromJsonSchema({
      name: 'copy',
      description: '',
      parameters,
      execute: () => null,
    });

    parameters.properties = {};
    tool.toJsonSchema().parameters.properties = {};

    expect(tool.toJsonSchema().parameters.properties).toEqual({ a: { type: 'string' } });
  });

  test('refuses an input that does not match, with the path of every mistake', async () => {
    const tool = echo(
      object(
        {
          user: object({ id: { type: 'integer', minimum: 1 } }, { required: ['id'] }),
          tags: { type: 'array', items: { enum: ['a', 'b'] }, maxItems: 2 },
        },
        { required: ['user', 'tags'] },
      ),
    );

    await expect(tool.execute({ user: { id: 0 }, tags: ['a', 'x'] })).rejects.toBeInstanceOf(
      ToolInputError,
    );
    expect(await tool.issuesOf({ user: { id: 0 }, tags: ['a', 'x'] })).toEqual([
      'user.id',
      'tags[1]',
    ]);
    expect(await tool.issuesOf({ user: {} })).toEqual(['user.id', 'tags']);
    expect(await tool.issuesOf('text')).toEqual(['']);
    expect(await tool.issuesOf({ user: { id: 7 }, tags: ['a', 'b'] })).toBeUndefined();
    expect(await tool.executeForModel({ user: { id: 1 } })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_input', issues: [{ path: 'tags' }] },
    });
  });

  test('keeps fields the schema leaves open, drops those it closes, and null for an absent one', async () => {
    const open = echo(object({ a: { type: 'string' } }));
    const closed = echo(object({ a: { type: 'string' } }, { additionalProperties: false }));

    expect(await open.execute({ a: 'x', b: { c: [1] } })).toEqual({ a: 'x', b: { c: [1] } });
    expect(await closed.execute({ a: 'x', b: 1 })).toEqual({ a: 'x' });
    expect(await open.execute({ a: null })).toEqual({});
  });

  test('checks references, also recursive ones and those of older drafts', async () => {
    const node = object(
      { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/$defs/Node' } } },
      { required: ['name'] },
    );
    const tree = echo(object({ root: { $ref: '#/$defs/Node' } }, { $defs: { Node: node } }));
    const draft7 = echo(
      object(
        { at: { $ref: '#/definitions/Place' } },
        { definitions: { Place: object({ x: { type: 'number' } }) } },
      ),
    );

    expect(
      await tree.issuesOf({ root: { name: 'a', children: [{ name: 'b' }, { name: 3 }] } }),
    ).toEqual(['root.children[1].name']);
    expect(await draft7.issuesOf({ at: { x: 'east' } })).toEqual(['at.x']);
  });

  test('does not check what no check can be derived from, and checks the rest', async () => {
    const tool = echo(
      object(
        {
          count: { type: 'integer' },
          code: { type: 'string', pattern: '^[A-Z]+$' },
          odd: { not: { type: 'string' } },
          self: { $ref: '#' },
          // biome-ignore lint/suspicious/noThenProperty: a keyword of JSON Schema
          when: { if: { type: 'string' }, then: { minLength: 3 } },
          shape: { enum: [{ a: 1 }, 'b'] },
          one: {
            oneOf: [
              { type: 'string', pattern: 'a' },
              { type: 'string', pattern: 'b' },
            ],
          },
        },
        { dependentRequired: { count: ['code'] } },
      ),
    );

    expect(
      await tool.issuesOf({
        count: 1,
        code: 'lower',
        odd: 'text',
        self: 3,
        when: 'x',
        shape: 7,
        one: 'ab',
      }),
    ).toBeUndefined();
    expect(await tool.issuesOf({ count: 1.5, one: 3 })).toEqual(['count', 'one']);
  });

  test('takes any object when no check can be derived at all', async () => {
    // Two unions that Effect cannot put into one.
    const either = (a: string, b: string) => ({
      anyOf: [object({}, { required: [a] }), object({}, { required: [b] })],
    });
    const tool = echo({ type: 'object', allOf: [either('a', 'b'), either('c', 'd')] });

    expect(await tool.execute({ x: 1 })).toEqual({ x: 1 });
    expect(await tool.issuesOf([])).toEqual(['']);
  });

  test('checks what is left when one property cannot be checked', async () => {
    const either = (a: string, b: string) => ({
      anyOf: [object({}, { required: [a] }), object({}, { required: [b] })],
    });
    const tool = echo(
      object(
        { odd: { allOf: [either('a', 'b'), either('c', 'd')] }, count: { type: 'number' } },
        { required: ['count'], additionalProperties: false },
      ),
    );

    expect(await tool.issuesOf({ odd: 7, count: 1 })).toBeUndefined();
    expect(await tool.issuesOf({ odd: 7 })).toEqual(['count']);
    expect(await tool.issuesOf({ count: 'x' })).toEqual(['count']);
  });

  test('checks `oneOf` next to `allOf`', async () => {
    const tool = echo(
      object({
        size: {
          type: 'number',
          allOf: [{ minimum: 1 }],
          oneOf: [{ maximum: 5 }, { minimum: 10 }],
        },
      }),
    );

    expect(await tool.issuesOf({ size: 3 })).toBeUndefined();
    expect(await tool.issuesOf({ size: 0 })).toContain('size');
    expect(await tool.issuesOf({ size: 7 })).toContain('size');
  });

  test('never runs a pattern of the schema: one could take forever', async () => {
    const tool = echo(
      object(
        { a: { type: 'string', pattern: '^(a+)+$' } },
        { patternProperties: { '^(x+)+$': { type: 'number' } } },
      ),
    );

    const input = { a: `${'a'.repeat(50)}!`, [`${'x'.repeat(50)}!`]: 'text' };

    expect(await tool.execute(input)).toEqual(input);
  });

  test('refuses what cannot be a tool when it is defined', () => {
    const define = (name: string, parameters: unknown) => () =>
      Tool.fromJsonSchema({
        name,
        description: '',
        parameters: parameters as Record<string, unknown>,
        execute: () => null,
      });
    const loop: Record<string, unknown> = { type: 'object' };
    loop.self = loop;

    expect(define('no spaces', { type: 'object' })).toThrow(ToolDefinitionError);
    expect(define('text', { type: 'string' })).toThrow(
      'Tool "text": the root of its parameters must have the type "object", as LLM providers require; got "string"',
    );
    expect(define('nothing', undefined)).toThrow(ToolDefinitionError);
    expect(define('nothing', null)).toThrow(/must have the type "object"/);
    expect(define('loop', loop)).toThrow(/Tool "loop": its parameters are not JSON/);
  });

  test('may need an approval, like any tool', async () => {
    const refund = Tool.fromJsonSchema({
      name: 'refund',
      description: 'Gives money back',
      parameters: object({ amount: { type: 'number' } }),
      needsApproval: (input, { principal }) => Number(input.amount) > 100 && !principal,
      execute: () => 'done',
    });
    const bound = refund.bind({ layers: {} });

    expect(await bound.needsApproval({ amount: 5 })).toBe(false);
    expect(await bound.execute({ amount: 5 })).toBe('done');
    expect(await bound.needsApproval({ amount: 500 })).toBe(true);
    await expect(bound.execute({ amount: 500 })).rejects.toBeInstanceOf(ToolApprovalError);
    const forAnn = refund.bind({ layers: {}, principal: { id: 'ann' } });
    expect(await forAnn.execute({ amount: 500 })).toBe('done');
  });

  test.each([
    true,
    false,
  ])('may say so for every call: needsApproval: %s', async (needsApproval) => {
    const ping = Tool.fromJsonSchema({
      name: 'ping',
      description: 'Pings',
      parameters: object({}),
      needsApproval,
      execute: () => 'pong',
    });
    expect(await ping.bind({ layers: {} }).needsApproval({})).toBe(needsApproval);
  });

  test('stops with the call', async () => {
    const stop = new AbortController();
    const reason = new Error('stopped');
    const tool = Tool.fromJsonSchema({
      name: 'slow',
      description: '',
      parameters: { type: 'object' },
      execute: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('gave up')));
          stop.abort(reason);
        }),
    }).bind({ layers: {}, signal: stop.signal });

    await expect(tool.executeForModel({})).rejects.toBe(reason);
  });
});
