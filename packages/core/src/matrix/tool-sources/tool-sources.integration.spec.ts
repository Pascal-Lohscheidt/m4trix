// @vitest-environment node
/** Every tool source at work in a network: a request comes in, an agent loops over a model. */
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, test } from 'vitest';
import { type ScriptedTurn, scriptedModel } from '../../testing/index.js';
import {
  AgentFactory,
  AgentNetwork,
  AgentNetworkEvent,
  codeTool,
  complete,
  type ModelMessage,
  type ModelToolResult,
  mcpTools,
  NextEndpoint,
  registerSSEStream,
  S,
  type SseProxyConsumerOptions,
  skills,
  Tool,
  type ToolSource,
  toolSearch,
} from '../index.js';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

const getPrice = Tool.of({ name: 'get_price', description: 'Price of an item' })
  .input(S.Struct({ item: S.String }))
  .output(S.Struct({ cents: S.Int }))
  .define(({ input }) => ({ cents: input.item.length * 100 }));

const now = Tool.of({ name: 'now', description: 'The time' })
  .input(S.Struct({}))
  .output(S.String)
  .define(() => 'noon');

/**
 * Has an agent with the tool `now` and with `sources` answer a question, with a model that says
 * `turns`. Gives what the client got, what the model was asked, and how its tool calls went.
 */
const ask = async (
  sources: ReadonlyArray<ToolSource>,
  turns: ReadonlyArray<ScriptedTurn>,
  limits?: Pick<SseProxyConsumerOptions, 'maxDuration'>,
) => {
  const model = scriptedModel(turns);
  const results: Array<ModelToolResult> = [];
  const agent = AgentFactory.run()
    .listensTo([Question])
    .emits([Answer])
    .tools([now])
    .logic(async ({ triggerEvent, tools, signal, emit }) => {
      const messages: ModelMessage[] = [{ role: 'user', content: triggerEvent.payload.text }];
      for (;;) {
        const all = await tools.with(sources, { messages });
        const { message, toolCalls, text } = await complete(
          model,
          { messages, tools: all.toJsonSchemas() },
          { signal },
        );
        messages.push(message);
        if (toolCalls.length === 0) return emit(Answer.make({ text }));
        const content = await Promise.all(
          toolCalls.map(async ({ toolCallId, toolName, input }): Promise<ModelToolResult> => {
            const tool = all.toTools().find(({ schema }) => schema.name === toolName);
            const result = await tool?.executeForModel(input, { toolCallId });
            const output = result?.ok ? result.output : result?.error.message;
            const isError = !result?.ok;
            return { type: 'tool-result', toolCallId, toolName, output, isError };
          }),
        );
        results.push(...content);
        messages.push({ role: 'tool', content });
      }
    })
    .produce({});
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(agent).subscribe(mainChannel).publishTo(client);
      endsOn(Answer);
    },
  );
  const POST = NextEndpoint.from(
    network.expose(registerSSEStream({ channel: 'client', triggerEvents: [Question], ...limits })),
  ).handler();
  const response = await POST(
    new Request('http://test.local/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'How much?' }),
    }),
  );
  return {
    stream: await response.text(),
    offered: model.requests.map(({ tools = [] }) => tools.map(({ name }) => name)),
    results: results.map(({ output, isError }) => (isError ? { error: output } : output)),
  };
};

/** A turn in which the model calls one tool. */
const calls = (toolName: string, input: unknown): ScriptedTurn => ({
  toolCalls: [{ toolName, input }],
});

describe('in a network', () => {
  test('an agent uses the tools of an MCP server', async () => {
    const server = new McpServer({ name: 'shop', version: '1' });
    server.registerTool('stock.count', { description: 'Counts' }, () => ({
      content: [{ type: 'text', text: '7 left' }],
    }));
    const client = new Client({ name: 'app', version: '1' });
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(theirs), client.connect(mine)]);

    const { stream, offered, results } = await ask(
      [mcpTools(client, { prefix: 'shop' })],
      [calls('shop_stock_count', {}), 'There are 7.'],
    );

    expect(offered).toEqual([
      ['now', 'shop_stock_count'],
      ['now', 'shop_stock_count'],
    ]);
    expect(results).toEqual(['7 left']);
    expect(stream).toContain('"There are 7."');
  });

  test('an agent finds a tool and calls it, with the same tools in every request', async () => {
    const { stream, offered, results } = await ask(
      [toolSearch({ tools: [getPrice] })],
      [
        calls('search_tools', { query: 'price' }),
        calls('call_tool', { name: 'get_price', input: { item: 'tea' } }),
        'It is 3.',
      ],
    );

    expect(new Set(offered.map(String))).toEqual(new Set(['now,search_tools,call_tool']));
    expect(results).toMatchObject([{ tools: [{ name: 'get_price' }] }, { cents: 300 }]);
    expect(stream).toContain('"It is 3."');
  });

  test('an agent loads a skill and reads one of its files', async () => {
    const files: Record<string, string> = {
      'SKILL.md': '---\ndescription: ours\n---\nSee prices.md.',
      'prices.md': 'Tea: 3',
    };
    const { stream, results } = await ask(
      [
        skills({
          list: () => [{ name: 'pricing', description: 'How we price' }],
          read: (_, path) => files[path] as string,
        }),
      ],
      [
        calls('load_skill', { name: 'pricing' }),
        calls('read_skill_file', { skill: 'pricing', path: 'prices.md' }),
        calls('read_skill_file', { skill: 'pricing', path: '../../etc/passwd' }),
        'It is 3.',
      ],
    );

    expect(results).toEqual([
      'See prices.md.',
      'Tea: 3',
      { error: expect.stringContaining('is not a path inside the skill') },
    ]);
    expect(stream).toContain('"It is 3."');
  });

  test('an agent writes code that calls tools', async () => {
    const { stream, results } = await ask(
      [
        codeTool({
          tools: [getPrice],
          // Stands in for a sandbox that ran `code`.
          run: async (_, { call }) => [
            await call('get_price', { item: 'tea' }),
            await call('get_price', { item: 'milk' }),
          ],
        }),
      ],
      [calls('run_code', { code: 'return …' }), 'It is 7.'],
    );

    expect(results).toEqual([[{ cents: 300 }, { cents: 400 }]]);
    expect(stream).toContain('"It is 7."');
  });

  test('a tool from a JSON Schema tells the model what is wrong with its input', async () => {
    const convert = Tool.fromJsonSchema({
      name: 'convert',
      description: 'Converts',
      parameters: {
        type: 'object',
        properties: { cents: { type: 'integer' } },
        required: ['cents'],
      },
      execute: ({ input }) => Number(input.cents) / 100,
    });

    const { results } = await ask(
      [() => [convert]],
      [calls('convert', { cents: 'x' }), calls('convert', { cents: 300 }), 'It is 3.'],
    );

    expect(results).toEqual([{ error: expect.stringMatching(/cents: /) }, 3]);
  });

  test('a call that hangs ends with the run', async () => {
    let seen: AbortSignal | undefined;
    const hanging = mcpTools({
      listTools: async () => ({ tools: [{ name: 'hang', inputSchema: { type: 'object' } }] }),
      callTool: (_, options) => {
        seen = options?.signal;
        return new Promise(() => {});
      },
    });

    const { stream, results } = await ask([hanging], [calls('hang', {})], {
      maxDuration: '50 millis',
    });

    expect(stream).toMatch(/run\.failed/);
    expect(seen?.aborted).toBe(true);
    expect(results).toEqual([]);
  });
});
