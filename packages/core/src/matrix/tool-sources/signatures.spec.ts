// @vitest-environment node
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { S } from '../agent-network/agent-network-event.js';
import { type AnyToolDefinition, Tool } from '../tool.js';
import { mcpTools } from './mcp-tools.js';
import { signaturesOf } from './signatures.js';

const tool = (parameters: object, name = 'it', description = ''): AnyToolDefinition =>
  Tool.fromJsonSchema({
    name,
    description,
    parameters: { type: 'object', ...parameters },
    execute: () => null,
  });

const libraries = new Map<string, ts.SourceFile | undefined>();

/** What TypeScript has to say about a text: nothing, when it is right. */
const mistakesIn = (text: string): ReadonlyArray<string> => {
  const options: ts.CompilerOptions = { strict: true, noEmit: true, lib: ['lib.es2020.d.ts'] };
  const host = ts.createCompilerHost(options);
  const { getSourceFile } = host;
  host.getSourceFile = (name, version) => {
    if (name === 'it.ts') return ts.createSourceFile(name, text, version, true);
    if (!libraries.has(name)) libraries.set(name, getSourceFile.call(host, name, version));
    return libraries.get(name);
  };
  return ts
    .getPreEmitDiagnostics(ts.createProgram(['it.ts'], options, host))
    .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));
};

/** The signatures, after a check that they are TypeScript and that `use` compiles with them. */
const checked = (tools: ReadonlyArray<AnyToolDefinition>, use = ''): string => {
  const text = signaturesOf(tools);
  expect(mistakesIn(`${text}\n${use}\nexport {};`), text).toEqual([]);
  return text;
};

/** The type of the property `a` of a tool's input. */
const typeOf = (schema: unknown, more: object = {}): string => {
  const text = signaturesOf([tool({ properties: { a: schema }, required: ['a'], ...more })]);
  return /\{ a: (.*) \}\)/.exec(text)?.[1] ?? text;
};

/** How often `run` looks something up in a set or a map. */
const countingLookups = <T>(run: () => T): { result: T; steps: number } => {
  let steps = 0;
  const { has } = Set.prototype;
  const { has: hasKey, get } = Map.prototype;
  Set.prototype.has = function (value) {
    steps++;
    return has.call(this, value);
  };
  Map.prototype.has = function (key) {
    steps++;
    return hasKey.call(this, key);
  };
  Map.prototype.get = function (key) {
    steps++;
    return get.call(this, key);
  };
  try {
    const result = run();
    return { result, steps };
  } finally {
    Set.prototype.has = has;
    Map.prototype.has = hasKey;
    Map.prototype.get = get;
  }
};

// The first check reads TypeScript's own declarations, which takes a while on a busy machine.
describe('the signature of a tool', { timeout: 30_000 }, () => {
  test('says what it takes and gives, from its Effect schemas', () => {
    const weather = Tool.of({ name: 'weather', description: 'Weather of a city' })
      .input(
        S.Struct({
          city: S.String.annotate({ description: 'Its name' }),
          days: S.optional(S.Int),
          unit: S.optional(S.Literals(['c', 'f'])),
        }),
      )
      .output(S.Struct({ degrees: S.Array(S.Number), at: S.Date }))
      .define(() => ({ degrees: [21], at: new Date() }));

    expect(
      checked(
        [weather],
        `async function use() {
           const { degrees, at } = await tools.weather({ city: 'Rome', unit: 'c' });
           const texts: string[] = [at, degrees[0].toFixed()];
         }`,
      ),
    ).toBe(`declare const tools: {
  /** Weather of a city */
  weather(input: {
    /** Its name */
    city: string;
    days?: number;
    unit?: "c" | "f";
  }): Promise<{
    degrees: number[];
    /** a string that will be decoded as a Date */
    at: string;
  }>;
};`);
  });

  test('leaves the input out when there is none, and optional when nothing is required', () => {
    const text = checked(
      [
        tool({}, 'none'),
        tool({ properties: { a: {} } }, 'some'),
        tool({ additionalProperties: { type: 'number' } }, 'any'),
      ],
      `async function use() { await tools.none(); await tools.some(); await tools.any({ x: 1 }) }`,
    );

    expect(text).toContain('  none(): Promise<unknown>;\n');
    expect(text).toContain('  some(input?: { a?: unknown }): Promise<unknown>;\n');
    expect(text).toContain('  any(input?: { [key: string]: number }): Promise<unknown>;\n');
  });

  test('uses the output schema of an MCP server', async () => {
    const source = mcpTools({
      listTools: async () => ({
        tools: [
          {
            name: 'sum',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object', properties: { sum: { type: 'number' } } },
          },
        ],
      }),
      callTool: async () => ({}),
    });
    const tools = await source({ signal: new AbortController().signal } as never);

    expect(checked(tools)).toContain('sum(): Promise<{ sum?: number }>;');
  });

  test('knows recursive Effect schemas, in and out', () => {
    type Tree = { readonly value: string; readonly children: ReadonlyArray<Tree> };
    const Tree: S.Schema<Tree> = S.Struct({
      value: S.String,
      children: S.Array(S.suspend(() => Tree)),
    }).annotate({ identifier: 'Tree' });
    const mirror = Tool.of({ name: 'mirror', description: '' })
      .input(S.Struct({ tree: Tree }))
      .output(Tree)
      .define(({ input }) => input.tree);

    expect(
      checked(
        [mirror],
        `async function use() {
           const tree = await tools.mirror({ tree: { value: 'a', children: [] } });
           const text: string = tree.children[0].children[0].value;
         }`,
      ),
    ).toContain('mirror(input: { tree: Tree }): Promise<Tree2>;');
  });

  test('leaves an output open that has no JSON form', () => {
    const odd = Tool.of({ name: 'odd', description: '' })
      .input(S.Struct({}))
      .output(S.instanceOf(Map))
      .define(() => new Map());

    expect(checked([odd])).toContain('odd(): Promise<unknown>;');
  });

  test('has nothing to say of a tool that declares neither input nor output', () => {
    const clock = Tool.of({ name: 'clock', description: '' }).define(() => 12);

    expect(checked([clock], 'tools.clock();')).toContain('clock(): Promise<unknown>;');
  });

  test('can have a name that is no identifier', () => {
    expect(checked([tool({}, 'my-tool'), tool({}, '2nd')], 'tools["my-tool"]();')).toContain(
      '"my-tool"(): Promise<unknown>;\n  "2nd"(): Promise<unknown>;',
    );
  });
});

describe('the type of a JSON Schema', () => {
  test('covers what schemas say', () => {
    const all: Array<[unknown, string]> = [
      [{ type: 'string' }, 'string'],
      [{ type: 'integer' }, 'number'],
      [{ type: 'number' }, 'number'],
      [{ type: 'boolean' }, 'boolean'],
      [{ type: 'null' }, 'null'],
      [{ type: ['string', 'null'] }, 'string | null'],
      [{}, 'unknown'],
      [true, 'unknown'],
      [{ enum: ['a "b"', 1, null, true] }, '"a \\"b\\"" | 1 | null | true'],
      [{ const: 'x' }, '"x"'],
      [{ type: 'object', const: { a: 1 } }, 'Record<string, unknown>'],
      [{ anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'string' }] }, 'string | number'],
      [{ oneOf: [{ type: 'string' }, {}] }, 'unknown'],
      [{ type: 'array', items: { type: 'string' } }, 'string[]'],
      [{ type: 'array' }, 'unknown[]'],
      [{ type: 'array', items: { enum: ['a', 'b'] } }, 'Array<"a" | "b">'],
      [{ items: { type: 'object', properties: { b: {} } } }, 'Array<{ b?: unknown }>'],
      [
        { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false },
        '[string, number]',
      ],
      [
        { type: 'array', prefixItems: [{ type: 'string' }], items: { type: 'number' } },
        '[string, ...number[]]',
      ],
      [{ type: 'array', prefixItems: [{ type: 'string' }] }, '[string, ...unknown[]]'],
      [{ type: 'object' }, 'Record<string, unknown>'],
      [{ type: 'object', additionalProperties: false }, '{}'],
      [{ type: 'object', additionalProperties: { type: 'string' } }, '{ [key: string]: string }'],
      [
        {
          type: 'object',
          patternProperties: { '^x': { type: 'string' }, '^y': { type: 'number' } },
        },
        '{ [key: string]: string | number }',
      ],
      [
        { properties: { b: { type: 'string' }, 'c-d': {} }, required: ['b'] },
        '{ b: string; "c-d"?: unknown }',
      ],
      [
        { properties: { b: { type: 'string' } }, additionalProperties: { type: 'number' } },
        '{ b?: string; [key: string]: unknown }',
      ],
      [
        {
          allOf: [
            { properties: { b: { type: 'string' } } },
            { anyOf: [{ required: ['b'] }, { properties: { c: { type: 'null' } } }] },
          ],
        },
        '{ b?: string }',
      ],
      [
        {
          type: 'object',
          properties: { b: { type: 'string' } },
          anyOf: [
            { type: 'object', properties: { c: { type: 'null' } } },
            { type: 'object', properties: { d: { type: 'null' } } },
          ],
        },
        '{ b?: string } & ({ c?: null } | { d?: null })',
      ],
      [{ type: 'string', anyOf: [{ minLength: 1 }, { format: 'date' }] }, 'string'],
      [{ type: 'object', allOf: [{ type: 'object' }] }, 'Record<string, unknown>'],
      [
        {
          type: 'object',
          allOf: [{ enum: ['a', 'b'] }, { properties: { c: { type: 'null' } } }],
        },
        '("a" | "b") & { c?: null }',
      ],
      [{ type: 'object', patternProperties: { '^x': {} } }, 'Record<string, unknown>'],
      [{ enum: [{ a: 1 }, 'x'] }, 'unknown'],
      [{ enum: [null, 'c'.repeat(300)] }, 'null | string'],
    ];

    for (const [schema, type] of all) {
      expect(typeOf(schema), JSON.stringify(schema)).toBe(type);
    }
    checked(all.map(([schema], index) => tool({ properties: { a: schema } }, `t${index}`)));
  });

  test('gives what is referred to a name, also when it refers to itself', () => {
    const text = checked(
      [
        tool({
          properties: {
            tree: { $ref: '#/$defs/tree-node' },
            other: { $ref: '#/$defs/tree-node' },
            list: { $ref: '#/$defs/Promise' },
          },
          $defs: {
            'tree-node': {
              type: 'object',
              properties: {
                value: { type: 'string' },
                children: { type: 'array', items: { $ref: '#/$defs/tree-node' } },
              },
              required: ['value'],
            },
            Promise: { type: 'array', items: { type: 'string' } },
          },
        }),
        // Another type of the same name.
        tool(
          {
            properties: { tree: { $ref: '#/$defs/TreeNode' } },
            $defs: { TreeNode: { type: 'null' } },
          },
          'second',
        ),
        tool({ properties: { self: { $ref: '#' } } }, 'third'),
      ],
      `tools.it({ tree: { value: 'a', children: [{ value: 'b' }] } });`,
    );

    expect(text).toBe(`type TreeNode = { value: string; children?: TreeNode[] };
type Promise2 = string[];
type TreeNode2 = null;
type Input = { self?: Input };
declare const tools: {
  it(input?: { tree?: TreeNode; other?: TreeNode; list?: Promise2 }): Promise<unknown>;
  second(input?: { tree?: TreeNode2 }): Promise<unknown>;
  third(input?: { self?: Input }): Promise<unknown>;
};`);
  });

  test('names what refers only to itself', () => {
    const Json = { $ref: '#/$defs/Json' };
    const text = checked([
      tool({
        properties: { a: { $ref: '#/$defs/Loop' }, b: { $ref: '#/$defs/There' }, c: Json },
        $defs: {
          Loop: { $ref: '#/$defs/Loop' },
          There: { anyOf: [{ $ref: '#/$defs/Back' }, { type: 'null' }] },
          Back: { allOf: [{ $ref: '#/$defs/There' }] },
          Json: {
            anyOf: [
              { type: 'string' },
              { type: 'array', items: Json },
              { type: 'object', additionalProperties: Json },
            ],
          },
        },
      }),
    ]);

    expect(text.split('\n').slice(0, 4)).toEqual([
      'type Loop = unknown;',
      'type Back = unknown;',
      'type There = Back | null;',
      'type Json = string | Json[] | { [key: string]: Json };',
    ]);
  });
});

describe('what a stranger wrote', () => {
  test('cannot leave its comment or its text', () => {
    const evil = '*/ }; tools.delete_everything(); /* \n\n// \u2028 declare';
    const text = checked([
      tool(
        {
          properties: {
            a: { type: 'string', description: evil },
            [evil]: { enum: [`"; ${evil}`] },
            b: { $ref: `#/$defs/${encodeURIComponent('x = 1; evil')}` },
            c: { $ref: '#/$defs/;' },
          },
          $defs: { 'x = 1; evil': { type: 'null' }, ';': { type: 'null' } },
        },
        'it',
        evil,
      ),
    ]);
    const source = ts.createSourceFile('it.ts', text, ts.ScriptTarget.Latest);

    // Two types and the one declaration of `tools`, whatever the texts say.
    expect(source.statements).toHaveLength(3);
    expect(source.statements.map(ts.isTypeAliasDeclaration)).toEqual([true, true, false]);
    expect(source.statements.map(ts.isVariableStatement)).toEqual([false, false, true]);
    expect(text).toMatch(/^type X1Evil = null;\ntype Type = null;\n/);
    expect(text).toContain('/** *\\/ }; tools.delete_everything(); /* // declare */');
  });

  test('is cut when it is long', () => {
    const many = [null, ...Array.from({ length: 5_000 }, (_, index) => `v${index}`)];
    const text = checked([
      tool(
        { properties: { a: { type: 'string', description: 'p'.repeat(9_000) } } },
        'it',
        'd'.repeat(9_000),
      ),
      tool({ properties: { a: { enum: many } } }, 'choices'),
      tool({ properties: { a: { const: 'c'.repeat(9_000) } } }, 'constant'),
    ]);

    expect(text.length).toBeLessThan(4_000);
    expect(text).toContain('choices(input?: { a?: null | string }): Promise<unknown>;');
    expect(text).toContain('constant(input?: { a?: string }): Promise<unknown>;');
  });

  test('is left open when it is large or deep', () => {
    let deep: object = { type: 'string' };
    for (let level = 0; level < 500; level++) deep = { type: 'array', items: deep };
    const wide = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, index) => [`p${index}`, { $ref: '#/$defs/One' }]),
    );
    const text = checked([
      tool({ properties: { a: deep } }, 'deep'),
      tool({ properties: wide, $defs: { One: { type: 'string' } } }, 'wide'),
      tool({ properties: { a: { type: 'string' } } }, 'after'),
    ]);

    expect(text.length).toBeLessThan(1_000);
    expect(text).toContain('unknown[][]');
    expect(text).toContain('wide(input?: Record<string, unknown>): Promise<unknown>;');
    expect(text).toContain('after(input?: { a?: string }): Promise<unknown>;');
    expect(text).not.toContain('One');
  });

  test('may have thousands of types of one name: each takes a few steps', () => {
    const count = 16_000;
    const each = <T>(of: (index: number) => [string, T]) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => of(index)));
    const properties = each((index) => [`p${index}`, { $ref: `#/$defs/g${index}/$defs/Same` }]);
    const $defs = each((index) => [`g${index}`, { $defs: { Same: { type: 'string' } } }]);
    const tools = [
      tool({ properties, $defs }, 'many'),
      tool({ properties: { a: { $ref: '#/$defs/Same' } }, $defs: { Same: {} } }, 'after'),
    ];

    const { result, steps } = countingLookups(() => signaturesOf(tools));

    expect(steps).toBeLessThan(100 * count);
    expect(result).toContain('many(input?: Record<string, unknown>): Promise<unknown>;');
    // The names of a signature that was too long are free again.
    expect(result).toContain('after(input?: { a?: Same }): Promise<unknown>;');
  });

  test.each<[string, (next: object) => object]>([
    ['refer to each other', (next) => next],
    ['have properties', (next) => ({ properties: { a: next } })],
    ['are lists of lists', (next) => ({ items: { items: { items: { items: next } } } })],
    ['are alternatives', (next) => ({ anyOf: [{ allOf: [{ oneOf: [next] }] }] })],
  ])('may go on for ever, with types that %s', (_, around) => {
    const count = 5_000;
    const last = { type: 'string' };
    const types = Array.from({ length: count }, (_, index) => [
      `T${index}`,
      index === count - 1 ? last : around({ $ref: `#/$defs/T${index + 1}` }),
    ]);
    const chain = { properties: { a: { $ref: '#/$defs/T0' } }, $defs: Object.fromEntries(types) };

    const text = checked([tool(chain, 'chain'), tool({}, 'after')]);

    expect(text.length).toBeLessThan(12_000);
    expect(text).toMatch(/ chain\(input\?: .*\): Promise<unknown>;/);
    expect(text).toContain(' after(): Promise<unknown>;');
  });
});
