import { type Schema as AiSchema, asSchema, generateText, jsonSchema, type ToolSet } from 'ai';
import { MockLanguageModelV2 } from 'ai/test';
import * as aiNext from 'ai-v6';
import * as aiNextTest from 'ai-v6/test';
import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { AgentToolCollection, Tool } from './tool.js';
import { ToolDefinitionError } from './tool-errors.js';
import {
  type AiSdkTool,
  type AnthropicTool,
  type OpenAIFunctionTool,
  type ToolJsonSchema,
  toAiSdkTools,
  toAnthropicTools,
  toOpenAITools,
} from './tool-formatters.js';

const defineWithInput = <I extends S.Constraint>(input: I, name = 'probe') =>
  Tool.of({ name, description: `${name} tool` })
    .input(input)
    .output(S.Struct({ ok: S.Boolean }))
    .define(() => ({ ok: true }));

describe('tool JSON Schema', () => {
  test('struct with descriptions, optional fields and arrays', () => {
    const tool = Tool.of({ name: 'search', description: 'Search the web' })
      .input(
        S.Struct({
          query: S.String.annotate({ description: 'Search query' }),
          limit: S.optional(S.Number),
          tags: S.Array(S.String),
        }).annotate({ description: 'Search arguments' }),
      )
      .output(S.Struct({ hits: S.Number }))
      .define(() => ({ hits: 0 }));

    expect(tool.toJsonSchema()).toEqual({
      name: 'search',
      description: 'Search the web',
      parameters: {
        type: 'object',
        description: 'Search arguments',
        required: ['query', 'tags'],
        properties: {
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'number' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    });
  });

  test('literals and enums become JSON Schema enums', () => {
    const tool = defineWithInput(
      S.Struct({
        order: S.Literals(['asc', 'desc']),
        level: S.Enum({ Low: 'low', High: 'high' }),
      }),
    );

    expect(tool.toJsonSchema().parameters.properties).toEqual({
      order: { type: 'string', enum: ['asc', 'desc'] },
      level: {
        anyOf: [
          { type: 'string', title: 'Low', enum: ['low'] },
          { type: 'string', title: 'High', enum: ['high'] },
        ],
      },
    });
  });

  test('strips $schema and inlines $ref/$defs of nested identified structs', () => {
    const Address = S.Struct({ city: S.String }).annotate({
      identifier: 'Address',
      description: 'Postal address',
    });
    const tool = defineWithInput(
      S.Struct({ home: Address, work: S.optional(Address), count: S.NumberFromString }),
    );
    const { parameters } = tool.toJsonSchema();

    expect(parameters).not.toHaveProperty('$schema');
    expect(parameters).not.toHaveProperty('$defs');
    expect(JSON.stringify(parameters)).not.toContain('$ref');
    expect(parameters.properties).toEqual({
      home: {
        type: 'object',
        description: 'Postal address',
        required: ['city'],
        properties: { city: { type: 'string' } },
        additionalProperties: false,
      },
      work: {
        type: 'object',
        description: 'Postal address',
        required: ['city'],
        properties: { city: { type: 'string' } },
        additionalProperties: false,
      },
      // Transformations are described by their encoded (wire) side, which is what a model sends.
      count: { type: 'string', description: 'a string that will be decoded as a number' },
    });
  });

  test('inlines a root $ref so the parameters are a plain object schema', () => {
    const tool = defineWithInput(S.Struct({ id: S.String }).annotate({ identifier: 'Root' }));

    expect(tool.toJsonSchema().parameters).toEqual({
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    });
  });

  test('keeps $defs only for recursive schemas', () => {
    interface Category {
      readonly name: string;
      readonly children: ReadonlyArray<Category>;
    }
    const Category: S.Schema<Category> = S.Struct({
      name: S.String,
      children: S.Array(S.suspend((): S.Schema<Category> => Category)),
    }).annotate({ identifier: 'Category' });
    const tool = defineWithInput(S.Struct({ root: Category, label: S.String }));

    expect(tool.toJsonSchema().parameters).toEqual({
      type: 'object',
      required: ['root', 'label'],
      properties: { root: { $ref: '#/$defs/Category' }, label: { type: 'string' } },
      additionalProperties: false,
      $defs: {
        Category: {
          type: 'object',
          required: ['name', 'children'],
          properties: {
            name: { type: 'string' },
            children: { type: 'array', items: { $ref: '#/$defs/Category' } },
          },
          additionalProperties: false,
        },
      },
    });
  });

  test('an empty struct says it takes no fields, wherever it is, and keeps its description', () => {
    const empty = { type: 'object', required: [], properties: {}, additionalProperties: false };
    const Options = S.Struct({}).annotate({ description: 'Nothing yet' });

    expect(defineWithInput(S.Struct({})).toJsonSchema().parameters).toEqual(empty);
    expect(
      defineWithInput(S.Struct({ options: Options })).toJsonSchema().parameters.properties,
    ).toEqual({ options: { ...empty, description: 'Nothing yet' } });
  });

  test('an open object spells out that it takes any field', () => {
    const { properties } = defineWithInput(
      S.Struct({ extra: S.Record(S.String, S.Unknown) }),
    ).toJsonSchema().parameters;

    expect(properties).toEqual({
      extra: { type: 'object', required: [], properties: {}, additionalProperties: {} },
    });
  });

  test('a struct with open fields says so itself: no provider takes `allOf` at the root', () => {
    const parametersOf = (rest: S.Record.Key, value: S.Constraint) =>
      defineWithInput(
        S.StructWithRest(S.Struct({ id: S.String }), [S.Record(rest, value)]),
      ).toJsonSchema().parameters;
    const id = { type: 'string' };

    expect(parametersOf(S.String, S.Unknown)).toEqual({
      type: 'object',
      required: ['id'],
      properties: { id },
      additionalProperties: {},
    });
    expect(parametersOf(S.String, S.String).additionalProperties).toEqual({ type: 'string' });
    expect(parametersOf(S.TemplateLiteral(['x-', S.String]), S.Number)).toMatchObject({
      patternProperties: { '^x-[\\s\\S]*?$': { type: 'number' } },
      additionalProperties: false,
    });
  });

  test('checks are told in place, the last description wins; only a second pattern needs `allOf`', () => {
    const name = S.String.annotate({ description: 'A name' }).check(S.isMinLength(2));
    const parameters = defineWithInput(
      S.Struct({
        name: name.annotate({ description: 'Their name' }),
        code: S.String.check(S.isPattern(/^x/), S.isPattern(/y$/)).annotate({
          description: 'Their code',
        }),
        slug: S.String.check(
          S.makeFilterGroup([S.isPattern(/^x/), S.isMinLength(5)], { description: 'A slug' }),
          S.isPattern(/y$/),
        ),
      })
        .annotate({ description: 'Who' })
        .check(S.isMinProperties(1))
        .annotate({ description: 'Whom' }),
    ).toJsonSchema().parameters;

    expect(parameters).toEqual({
      type: 'object',
      description: 'Whom',
      minProperties: 1,
      required: ['name', 'code', 'slug'],
      properties: {
        name: { type: 'string', description: 'Their name', minLength: 2 },
        code: {
          type: 'string',
          description: 'Their code',
          pattern: '^x',
          allOf: [{ pattern: 'y$' }],
        },
        slug: {
          type: 'string',
          description: 'A slug',
          pattern: 'y$',
          minLength: 5,
          allOf: [{ pattern: '^x' }],
        },
      },
      additionalProperties: false,
    });
  });

  test('a non-empty array is a list with a minimum; a tuple names its items', () => {
    const { properties } = defineWithInput(
      S.Struct({ some: S.NonEmptyArray(S.String), pair: S.Tuple([S.String, S.Number]) }),
    ).toJsonSchema().parameters;

    expect(properties).toEqual({
      some: { type: 'array', items: { type: 'string' }, minItems: 1 },
      pair: {
        type: 'array',
        prefixItems: [{ type: 'string' }, { type: 'number' }],
        minItems: 2,
        maxItems: 2,
      },
    });
  });

  test('throws ToolDefinitionError at define() for schemas without a JSON Schema', () => {
    const define = () => defineWithInput(S.Struct({ at: S.instanceOf(Date) }), 'schedule');

    expect(define).toThrow(ToolDefinitionError);
    expect(define).toThrow(/Tool "schedule": input schema cannot be converted to JSON Schema/);
  });

  test('throws ToolDefinitionError at define() for non-object input schemas', () => {
    expect(() => defineWithInput(S.String, 'plain')).toThrow(ToolDefinitionError);
    expect(() => defineWithInput(S.String, 'plain')).toThrow(
      /Tool "plain": input schema must be an object schema/,
    );
    expect(() =>
      defineWithInput(S.Union([S.Struct({ a: S.String }), S.Struct({ b: S.Number })]), 'either'),
    ).toThrow(/Tool "either": input schema must be an object schema/);
  });

  test('AgentToolCollection#toJsonSchemas lists every tool', () => {
    const a = defineWithInput(S.Struct({ a: S.String }), 'toolA');
    const b = defineWithInput(S.Struct({}), 'toolB');
    const collection = new AgentToolCollection([a, b], {}, () => {});

    expect(collection.toJsonSchemas()).toEqual([a.toJsonSchema(), b.toJsonSchema()]);
    expect(collection.toJsonSchemas()[1]).toEqual({
      name: 'toolB',
      description: 'toolB tool',
      parameters: { type: 'object', required: [], properties: {}, additionalProperties: false },
    });
    expectTypeOf(collection.toJsonSchemas()).toEqualTypeOf<ReadonlyArray<ToolJsonSchema>>();
    expectTypeOf(a.toJsonSchema()).toEqualTypeOf<ToolJsonSchema>();
  });
});

describe('a tool without .input()', () => {
  const clock = Tool.of({ name: 'clock', description: 'The time' }).define(() => 12);
  const collection = new AgentToolCollection([clock], {}, () => {});
  // Also what the strict modes of providers take: no other fields, and all fields required.
  const parameters = { type: 'object', required: [], properties: {}, additionalProperties: false };

  test('every formatter says that it takes nothing', () => {
    expect(clock.toJsonSchema()).toEqual({ name: 'clock', description: 'The time', parameters });
    expect(collection.toOpenAI()).toEqual([
      { type: 'function', function: { name: 'clock', description: 'The time', parameters } },
    ]);
    expect(collection.toAnthropic()).toEqual([
      { name: 'clock', description: 'The time', input_schema: parameters },
    ]);
    const { inputSchema } = collection.toAiSdk({ jsonSchema }).clock as AiSdkTool<
      AiSchema<unknown>
    >;
    expect(asSchema(inputSchema).jsonSchema).toEqual(parameters);
  });

  test('is the same as one with an empty struct, in front of a model', () => {
    const empty = Tool.of({ name: 'clock', description: 'The time' })
      .input(S.Struct({}))
      .define(() => 12);
    expect(clock.toJsonSchema()).toEqual(empty.toJsonSchema());
  });
});

describe('provider formatters', () => {
  const weather = Tool.of({ name: 'getWeather', description: 'Current weather for a city' })
    .input(S.Struct({ city: S.String.annotate({ description: 'City name' }) }))
    .output(S.Struct({ celsius: S.Number }))
    .define(({ input }) => ({ celsius: input.city.length }));
  const parameters = {
    type: 'object',
    required: ['city'],
    properties: { city: { type: 'string', description: 'City name' } },
    additionalProperties: false,
  };
  const collection = new AgentToolCollection([weather], {}, () => {});

  test('toOpenAI produces Chat Completions function tools', () => {
    const expected = [
      {
        type: 'function',
        function: { name: 'getWeather', description: 'Current weather for a city', parameters },
      },
    ];
    expect(collection.toOpenAI()).toEqual(expected);
    expect(toOpenAITools([weather])).toEqual(expected);
    expectTypeOf(collection.toOpenAI()).toEqualTypeOf<Array<OpenAIFunctionTool>>();
    expectTypeOf(toOpenAITools([weather])).toEqualTypeOf<Array<OpenAIFunctionTool>>();
  });

  test('toAnthropic produces Messages API custom tools', () => {
    const expected = [
      { name: 'getWeather', description: 'Current weather for a city', input_schema: parameters },
    ];
    expect(collection.toAnthropic()).toEqual(expected);
    expect(toAnthropicTools([weather])).toEqual(expected);
    expectTypeOf(collection.toAnthropic()).toEqualTypeOf<Array<AnthropicTool>>();
  });

  test('formatters return fresh copies callers may mutate', () => {
    const [first] = collection.toOpenAI();
    if (first) first.function.parameters.required = [];
    expect(collection.toOpenAI()[0]?.function.parameters.required).toEqual(['city']);
  });

  test('toAiSdk produces a ToolSet of the AI SDK, keyed by tool name', async () => {
    const tools = collection.toAiSdk({ jsonSchema });
    const toolSet: ToolSet = tools;

    expect(Object.keys(toolSet)).toEqual(['getWeather']);
    const tool = tools.getWeather as AiSdkTool<AiSchema<unknown>>;
    expect(tool.description).toBe('Current weather for a city');
    expect(asSchema(tool.inputSchema).jsonSchema).toEqual(parameters);
    await expect(tool.execute({ city: 'Paris' }, { toolCallId: 'call-1' })).resolves.toEqual({
      celsius: 5,
    });
    expectTypeOf(tools).toEqualTypeOf<Record<string, AiSdkTool<AiSchema<unknown>>>>();
    expect(Object.keys(toAiSdkTools(collection.toTools(), { jsonSchema }))).toEqual(['getWeather']);
  });

  describe('toAiSdk works with generateText, which calls the tools itself', () => {
    const wants = (city: unknown) =>
      ({
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'getWeather',
        input: JSON.stringify({ city }),
      }) as const;
    const warnings: [] = [];
    const tokens = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const step = { finishReason: 'tool-calls', usage: tokens, warnings } as const;
    const stepNext = {
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings,
    } as const;

    /** What one step of the SDK says the tool gave, and what the model was told of it. */
    const versions = {
      'AI SDK 5': async (city: unknown) => {
        const model = new MockLanguageModelV2({
          doGenerate: async () => ({ content: [wants(city)], ...step }),
        });
        const tools = collection.toAiSdk({ jsonSchema });
        const { content } = await generateText({ model, tools, prompt: 'Weather?' });
        return { told: model.doGenerateCalls[0]?.tools, content };
      },
      'AI SDK 6': async (city: unknown) => {
        const model = new aiNextTest.MockLanguageModelV3({
          doGenerate: async () => ({ content: [wants(city)], ...stepNext }),
        });
        const tools = collection.toAiSdk({ jsonSchema: aiNext.jsonSchema });
        const { content } = await aiNext.generateText({ model, tools, prompt: 'Weather?' });
        return { told: model.doGenerateCalls[0]?.tools, content };
      },
    };

    test.each(Object.entries(versions))('%s', async (_, generate) => {
      const { told, content } = await generate('Paris');

      expect(told).toMatchObject([
        {
          name: 'getWeather',
          description: 'Current weather for a city',
          inputSchema: parameters,
        },
      ]);
      expect(content).toContainEqual(
        expect.objectContaining({ type: 'tool-result', output: { celsius: 5 } }),
      );
      expect((await generate(42)).content).toContainEqual(
        expect.objectContaining({
          type: 'tool-error',
          error: expect.objectContaining({ _tag: 'ToolInputError' }),
        }),
      );
    });
  });

  test('toAiSdk execute forwards the AI SDK toolCallId and abortSignal to the tool', async () => {
    const controller = new AbortController();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe = Tool.of({ name: 'probe', description: 'Records its call' })
      .input(S.Struct({}))
      .output(S.Struct({ toolCallId: S.String, abortedBefore: S.Boolean, abortedAfter: S.Boolean }))
      .define(async ({ toolCallId, signal }) => {
        const abortedBefore = signal.aborted;
        await gate;
        return { toolCallId, abortedBefore, abortedAfter: signal.aborted };
      });
    const tools = new AgentToolCollection([probe], {}, () => {}).toAiSdk({ jsonSchema });

    const pending = tools.probe?.execute(
      {},
      { toolCallId: 'call-7', abortSignal: controller.signal },
    );
    controller.abort();
    release();

    await expect(pending).resolves.toEqual({
      toolCallId: 'call-7',
      abortedBefore: false,
      abortedAfter: true,
    });
  });

  test('toAiSdk execute rejects with the typed tool error the AI SDK feeds back to the model', async () => {
    const tools = collection.toAiSdk({ jsonSchema });
    await expect(
      tools.getWeather?.execute({ city: 42 }, { toolCallId: 'call-2' }),
    ).rejects.toMatchObject({ _tag: 'ToolInputError' });
  });
});
