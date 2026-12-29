import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, test } from 'vitest';
import type { AnyToolDefinition } from './tool.js';
import { Tool, type ToolDefinition } from './tool.js';
import type { ToolSource } from './tool-source.js';
import { codeTool } from './tool-sources/code-tool.js';
import { type McpClient, mcpTools } from './tool-sources/mcp-tools.js';
import { toolSearch } from './tool-sources/tool-search.js';

const pay = Tool.of({ name: 'pay', description: 'Pays' }).input(S.Struct({ amount: S.Number }));

/** What a tool says of it: its definition, and the tool that an agent has, are to say the same. */
const rerunOf = (tool: AnyToolDefinition | ToolDefinition<never, unknown>) => {
  const { rerun, bind } = tool as unknown as Pick<ToolDefinition, 'rerun' | 'bind'>;
  expect(bind({ layers: {} }).rerun).toBe(rerun);
  return rerun;
};
const toolsOf = (source: ToolSource) =>
  source({ messages: [], signal: new AbortController().signal } as never);

describe('whether a tool runs again after a crash', () => {
  test('is left open by a tool that says nothing: it does, unless somebody approved the call', () => {
    expect(rerunOf(pay.define(() => 'paid'))).toBeUndefined();
  });

  test('is no for a tool with an approval, unless it says so itself, in whatever order', () => {
    expect(rerunOf(pay.needsApproval().define(() => 'paid'))).toBe(false);
    expect(rerunOf(pay.needsApproval(({ amount }) => amount > 5).define(() => 'paid'))).toBe(false);
    expect(
      rerunOf(
        pay
          .needsApproval()
          .rerun(true)
          .define(() => 'paid'),
      ),
    ).toBe(true);
    expect(
      rerunOf(
        pay
          .rerun(true)
          .needsApproval()
          .define(() => 'paid'),
      ),
    ).toBe(true);
  });

  test('is what the tool says, and keeps the types of its input and output', () => {
    const once = pay.rerun(false).define(({ input }) => {
      expectTypeOf(input).toEqualTypeOf<{ readonly amount: number }>();
      return { paid: input.amount };
    });
    expectTypeOf(once).toEqualTypeOf<
      ToolDefinition<{ readonly amount: number }, { paid: number }, never, never>
    >();
    expectTypeOf(once.rerun).toEqualTypeOf<boolean | undefined>();
    expect(rerunOf(once)).toBe(false);
    expect(
      rerunOf(
        pay
          .rerun(false)
          .rerun(true)
          .define(() => 'paid'),
      ),
    ).toBe(true);
  });

  test('can be said of a tool with a JSON Schema', () => {
    const options = {
      name: 'pay',
      description: 'Pays',
      parameters: { type: 'object' },
      execute: () => 'paid',
    };
    expect(rerunOf(Tool.fromJsonSchema(options))).toBeUndefined();
    expect(rerunOf(Tool.fromJsonSchema({ ...options, rerun: false }))).toBe(false);
    expect(rerunOf(Tool.fromJsonSchema({ ...options, needsApproval: () => true }))).toBe(false);
  });

  test('can be said of the tools of an MCP server, by the names that it gives them', async () => {
    const client = {
      listTools: async () => ({
        tools: ['pay', 'look'].map((name) => ({ name, inputSchema: { type: 'object' as const } })),
      }),
      callTool: async () => ({}),
    } satisfies McpClient;
    const source = mcpTools(client, { prefix: 'shop', rerun: (name) => name !== 'pay' });
    const tools = await toolsOf(source);
    expect(tools.map((tool) => [tool.schema.name, rerunOf(tool)])).toEqual([
      ['shop_pay', false],
      ['shop_look', true],
    ]);
    expect((await toolsOf(mcpTools(client))).map(rerunOf)).toEqual([undefined, undefined]);
  });

  test('is no for code that may call a tool that does not', async () => {
    const run = async () => 'done';
    const look = Tool.of({ name: 'look', description: 'Looks' }).define(() => 'seen');
    const once = pay.rerun(false).define(() => 'paid');
    expect((await toolsOf(codeTool({ tools: [look], run }))).map(rerunOf)).toEqual([undefined]);
    expect((await toolsOf(codeTool({ tools: [look, once], run }))).map(rerunOf)).toEqual([false]);
    // Behind one another, too.
    const behind = codeTool({ tools: [toolSearch({ tools: [once] })], run });
    expect((await toolsOf(behind)).map(rerunOf)).toEqual([false]);
    const harmless = codeTool({ tools: [toolSearch({ tools: [look] })], run });
    expect((await toolsOf(harmless)).map(rerunOf)).toEqual([undefined]);
  });
});
