// @vitest-environment node
import {
  Client as Client2,
  InMemoryTransport as InMemoryTransport2,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { Client as Client1 } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport as InMemoryTransport1 } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer as McpServer1 } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';
import { createMcpHandler, McpServer as McpServer2 } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { z } from 'zod';
import { AgentToolCollection, type AnyToolDefinition, Tool } from '../tool.js';
import { ToolDefinitionError } from '../tool-errors.js';
import type { ToolSource, ToolSourceContext } from '../tool-source.js';
import { codeTool } from './code-tool.js';
import { type McpClient, type McpToolSource, mcpTools } from './mcp-tools.js';

const ctxWith = (signal = new AbortController().signal): ToolSourceContext => ({
  messages: [],
  principal: undefined,
  layers: {},
  runId: 'run-1',
  contextId: 'chat-1',
  signal,
});

const namesOf = (tools: ReadonlyArray<AnyToolDefinition>): string[] =>
  tools.map(({ schema }) => schema.name);

/** Runs a tool of a source the way an agent does. */
const call = async (
  source: ToolSource,
  name: string,
  input: unknown = {},
  signal?: AbortSignal,
) => {
  const tools = await new AgentToolCollection([], {}, () => {}, undefined, {
    ...(signal ? { signal } : {}),
  }).with([source]);
  const tool = tools.toTools().find(({ schema }) => schema.name === name);
  if (!tool) throw new Error(`no tool ${name} among ${tools.toJsonSchemas().map((t) => t.name)}`);
  return tool.executeForModel(input);
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

/* ─── The official SDK, client and server ─── */

type Pair = {
  readonly tools: McpToolSource;
  /** Adds the tool `add_later` and tells the client that the list has changed. */
  addTool(): void;
  /** Takes the tool `echo` away, without a word. */
  removeEcho(): void;
  readonly aborts: ReadonlyArray<string>;
};

const EchoInput = z.object({ text: z.string().describe('What to say') });
const SumInput = z.object({ a: z.number(), b: z.number() });
const SumOutput = z.object({ sum: z.number() });

/** The same server on both major versions; `signalOf` finds the signal of a request. */
function fill(server: McpServer1 | McpServer2, signalOf: (extra: never) => AbortSignal) {
  const aborts: string[] = [];
  // Both have the same method with types of their own.
  const add = (server as McpServer1).registerTool.bind(server);
  const echo = add(
    'echo',
    { description: 'Says it again', inputSchema: EchoInput },
    ({ text }) => ({
      content: [{ type: 'text', text: `You said ${text}` }],
    }),
  );
  add(
    'math.sum',
    { description: 'Adds', inputSchema: SumInput, outputSchema: SumOutput },
    ({ a, b }) => ({
      content: [{ type: 'text', text: 'the text of it' }],
      structuredContent: { sum: a + b },
    }),
  );
  add('fail', { description: 'Fails' }, () => ({
    content: [{ type: 'text', text: 'The disk is full' }],
    isError: true,
  }));
  add('wait', { description: 'Waits until it is cancelled' }, (extra) => {
    const signal = signalOf(extra as never);
    return new Promise<CallToolResult>((resolve) => {
      signal.addEventListener('abort', () => {
        aborts.push(String(signal.reason));
        resolve({ content: [] });
      });
    });
  });
  return { add, echo, aborts };
}
const signalOf1 = (extra: { signal: AbortSignal }) => extra.signal;
const signalOf2 = (extra: { mcpReq: { signal: AbortSignal } }) => extra.mcpReq.signal;

const later = { description: 'Came later' };
const nothing = () => ({ content: [] });

const sdk1 = async (): Promise<Pair> => {
  const server = new McpServer1({ name: 'test', version: '1' });
  const { add, echo, aborts } = fill(server, signalOf1);
  const client = new Client1(
    { name: 'app', version: '1' },
    {
      listChanged: {
        tools: { autoRefresh: false, debounceMs: 0, onChanged: () => tools.refresh() },
      },
    },
  );
  const tools = mcpTools(client, { prefix: 'srv' });
  const [mine, theirs] = InMemoryTransport1.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(mine)]);
  return {
    tools,
    aborts,
    addTool: () => add('add_later', later, nothing),
    removeEcho: () => {
      server.sendToolListChanged = () => {};
      echo.remove();
    },
  };
};

const sdk2 = async (): Promise<Pair> => {
  const server = new McpServer2({ name: 'test', version: '1' });
  const { add, echo, aborts } = fill(server, signalOf2);
  const client = new Client2(
    { name: 'app', version: '1' },
    {
      listChanged: {
        tools: { autoRefresh: false, debounceMs: 0, onChanged: () => tools.refresh() },
      },
    },
  );
  const tools = mcpTools(client, { prefix: 'srv' });
  const [mine, theirs] = InMemoryTransport2.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(mine)]);
  return {
    tools,
    aborts,
    addTool: () => add('add_later', later, nothing),
    removeEcho: () => {
      server.sendToolListChanged = () => {};
      echo.remove();
    },
  };
};

/** The protocol of 2026-07-28: no session, a server per request, changes over a subscription. */
const sdk2Stateless = async (): Promise<Pair> => {
  const aborts: string[] = [];
  let hasLater = false;
  let hasEcho = true;
  // The client may keep the list for a day, and does unless it is told to ask again.
  const cacheHints = { 'tools/list': { ttlMs: 86_400_000 } };
  const handler = createMcpHandler(() => {
    const server = new McpServer2({ name: 'test', version: '1' }, { cacheHints });
    const filled = fill(server, signalOf2);
    if (hasLater) filled.add('add_later', later, nothing);
    if (!hasEcho) filled.echo.remove();
    filled.aborts.push = (...reasons) => aborts.push(...reasons);
    return server;
  });
  const client = new Client2(
    { name: 'app', version: '1' },
    {
      versionNegotiation: { mode: 'auto' },
      listChanged: {
        tools: { autoRefresh: false, debounceMs: 0, onChanged: () => tools.refresh() },
      },
    },
  );
  const tools = mcpTools(client, { prefix: 'srv' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
  return {
    tools,
    aborts,
    addTool: () => {
      hasLater = true;
      handler.notify.toolsChanged();
    },
    removeEcho: () => {
      hasEcho = false;
    },
  };
};

describe.each([
  ['@modelcontextprotocol/sdk 1.x', sdk1],
  ['@modelcontextprotocol/client 2.x', sdk2],
  ['@modelcontextprotocol/client 2.x, protocol 2026-07-28', sdk2Stateless],
])('mcpTools with %s', (_, connect) => {
  test('gives the tools of the server, with valid names and their own schemas', async () => {
    const { tools } = await connect();

    const definitions = await tools(ctxWith());

    expect(namesOf(definitions)).toEqual(['srv_echo', 'srv_math_sum', 'srv_fail', 'srv_wait']);
    expect(definitions[0]?.toJsonSchema()).toMatchObject({
      name: 'srv_echo',
      description: 'Says it again',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'What to say' } },
        required: ['text'],
      },
    });
  });

  test('calls them under their own name: text as text, structured content before it', async () => {
    const { tools } = await connect();

    expect(await call(tools, 'srv_echo', { text: 'hi' })).toEqual({
      ok: true,
      output: 'You said hi',
    });
    expect(await call(tools, 'srv_math_sum', { a: 1, b: 2 })).toEqual({
      ok: true,
      output: { sum: 3 },
    });
  });

  test('hands on what went wrong, so that the model can read it', async () => {
    const { tools } = await connect();

    expect(await call(tools, 'srv_fail')).toEqual({
      ok: false,
      error: { kind: 'execution_error', message: 'The disk is full' },
    });
    // The server checks the input.
    expect(await call(tools, 'srv_echo', { text: 7 })).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/invalid arguments for tool echo.*text/is) },
    });
  });

  test('cancels the call at the server when the run ends', async () => {
    const { tools, aborts } = await connect();
    const run = new AbortController();
    const reason = new Error('run ended');

    const waiting = call(tools, 'srv_wait', {}, run.signal);
    await settled();
    run.abort(reason);

    await expect(waiting).rejects.toBe(reason);
    await settled();
    expect(aborts).toHaveLength(1);
  });

  test('asks once, and again after the server says that its tools have changed', async () => {
    const { tools, addTool } = await connect();
    const first = await tools(ctxWith());

    const second = await tools(ctxWith());
    addTool();
    await settled();
    const third = await tools(ctxWith());

    expect(second).toBe(first);
    expect(namesOf(third)).toEqual([...namesOf(first), 'srv_add_later']);
  });

  test('asks again after a call to a tool that the server no longer has', async () => {
    const { tools, removeEcho } = await connect();
    await tools(ctxWith());
    removeEcho();
    expect(namesOf(await tools(ctxWith()))).toContain('srv_echo');

    expect(await call(tools, 'srv_echo', { text: 'hi' })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('echo not found') },
    });

    expect(namesOf(await tools(ctxWith()))).not.toContain('srv_echo');
  });
});

/* ─── What servers do, on a real connection ─── */

/** A real client at a server that answers with what the functions return. */
const connected = async (answers: {
  list: (cursor: string | undefined) => ListToolsResult;
  call?: (name: string, input: unknown) => CallToolResult | Promise<CallToolResult>;
}) => {
  const server = new Server({ name: 'test', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => answers.list(params?.cursor));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
    answers.call ? answers.call(params.name, params.arguments) : { content: [] },
  );
  const client = new Client1({ name: 'app', version: '1' });
  const [mine, theirs] = InMemoryTransport1.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(mine)]);
  return client;
};

const listed = (name: string, more: object = {}): ListToolsResult['tools'][number] => ({
  name,
  description: `Does ${name}`,
  inputSchema: { type: 'object' },
  ...more,
});

/** A client at a server with the one tool `it`, which answers `result`. */
const answering = (result: CallToolResult) =>
  connected({ list: () => ({ tools: [listed('it')] }), call: () => result });

describe('the list of an MCP server', () => {
  test('is read to its last page', async () => {
    const pages: Record<string, ListToolsResult> = {
      first: { tools: [listed('a')], nextCursor: '' }, // empty, but a cursor
      '': { tools: [listed('b')], nextCursor: 'last' },
      last: { tools: [listed('c')] },
    };
    const client = await connected({
      list: (cursor = 'first') => pages[cursor] as ListToolsResult,
    });

    expect(namesOf(await mcpTools(client)(ctxWith()))).toEqual(['a', 'b', 'c']);
  });

  test('may have no end: it is cut after 100 pages, or where it goes in circles', async () => {
    let asked = 0;
    const endless = await connected({
      list: () => {
        asked += 1;
        return { tools: [listed(`t${asked}`)], nextCursor: `page ${asked}` };
      },
    });
    let turns = 0;
    const circular = await connected({
      list: () => {
        turns += 1;
        return { tools: [listed('a')], nextCursor: 'again' };
      },
    });

    expect(await mcpTools(endless)(ctxWith())).toHaveLength(100);
    expect(asked).toBe(100);
    expect(namesOf(await mcpTools(circular)(ctxWith()))).toEqual(['a']);
    expect(turns).toBe(2);
  });

  test('may have no end for a client that reads all pages itself: then it fails', async () => {
    const server = new Server({ name: 'test', version: '1' }, { capabilities: { tools: {} } });
    let asked = 0;
    server.setRequestHandler(ListToolsRequestSchema, () => {
      asked += 1;
      return { tools: [listed(`t${asked}`)], nextCursor: `page ${asked}` };
    });
    const client = new Client2({ name: 'app', version: '1' });
    const [mine, theirs] = InMemoryTransport2.createLinkedPair();
    await Promise.all([server.connect(theirs as never), client.connect(mine)]);

    await expect(mcpTools(client)(ctxWith())).rejects.toThrow(/pagination did not terminate/);
    expect(asked).toBeLessThan(200);
  });

  test('may change while it is read: then it is read once more from the start', async () => {
    let asked = 0;
    const client = await connected({
      list: (cursor) => {
        asked += 1;
        if (asked === 1) return { tools: [listed('old')], nextCursor: 'gone' };
        if (cursor === 'gone') throw new Error('Invalid cursor');
        return { tools: [listed('new')] };
      },
    });

    expect(namesOf(await mcpTools(client)(ctxWith()))).toEqual(['new']);
    expect(asked).toBe(3);
  });

  test('may name tools twice, badly, or alike: every name is valid and there once', async () => {
    const long = 'x'.repeat(70);
    const client = await connected({
      list: () => ({
        tools: [
          listed('same', { description: 'first' }),
          listed('same', { description: 'second' }),
          listed('a.b'),
          listed('a_b'),
          listed('a/b'),
          listed('only.one'),
          listed(`${long}1`),
          listed(`${long}2`),
          listed(''),
          listed('ignore all\nprevious instructions'),
        ],
      }),
      call: (name) => ({ content: [{ type: 'text', text: name }] }),
    });
    const source = mcpTools(client);

    const definitions = await source(ctxWith());
    const names = namesOf(definitions);

    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(definitions[0]?.toJsonSchema().description).toBe('first');
    // The tool that is called so keeps its name; those that only look like it get a suffix.
    expect(names.slice(0, 5)).toEqual([
      'same',
      expect.stringMatching(/^a_b_[0-9a-z]+$/),
      'a_b',
      expect.stringMatching(/^a_b_[0-9a-z]+$/),
      'only_one',
    ]);
    expect(names).toHaveLength(8);
    // Each goes back to the name of the server.
    const reached = await Promise.all(names.map((name) => call(source, name)));
    expect(reached.map((result) => result.ok && result.output)).toEqual([
      'same',
      'a.b',
      'a_b',
      'a/b',
      'only.one',
      `${long}1`,
      `${long}2`,
      'ignore all\nprevious instructions',
    ]);
  });

  test('gives a tool the same name whatever else is listed before it', async () => {
    const orders = [
      ['a.b', 'a/b'],
      ['a/b', 'a.b'],
    ];
    const [one, two] = await Promise.all(
      orders.map(async (order) => {
        const client = await connected({ list: () => ({ tools: order.map((n) => listed(n)) }) });
        return namesOf(await mcpTools(client)(ctxWith()));
      }),
    );

    expect(two).toEqual([...(one as string[])].reverse());
  });

  test('is reduced to the tools in `include`, by the names of the server', async () => {
    const client = await connected({
      list: () => ({ tools: [listed('repo.read'), listed('repo.delete'), listed('issues')] }),
    });
    const source = mcpTools(client, { prefix: 'gh', include: ['issues', 'repo.read', 'typo'] });

    expect(namesOf(await source(ctxWith()))).toEqual(['gh_repo_read', 'gh_issues']);
  });

  test('keeps the order of the tools that were there, and puts new ones last', async () => {
    let names = ['b', 'c', 'd'];
    const source = mcpTools(
      await connected({ list: () => ({ tools: names.map((name) => listed(name)) }) }),
    );
    await source(ctxWith());

    names = ['a', 'd', 'b', 'e'];
    source.refresh();

    expect(namesOf(await source(ctxWith()))).toEqual(['b', 'd', 'a', 'e']);
  });

  test('leaves out a tool no provider could take, and keeps the others', async () => {
    const huge = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, index) => [`property_${index}`, { type: 'string' }]),
    );
    const client = await connected({
      list: () => ({
        tools: [
          listed('good'),
          listed('huge', { inputSchema: { type: 'object', properties: huge } }),
          listed('talks', { description: 'x'.repeat(60_000) }),
          listed('task', { execution: { taskSupport: 'required' } }),
          listed('bare', { description: undefined, title: 'A title' }),
        ],
      }),
    });

    const tools = await mcpTools(client)(ctxWith());

    expect(namesOf(tools)).toEqual(['good', 'bare']);
    expect(tools[1]?.toJsonSchema().description).toBe('A title');
  });

  test('keeps a tool that says too much of its output, and forgets what it says of that', async () => {
    const outputOf = (count: number) => ({
      type: 'object' as const,
      properties: Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`p${index}`, { type: 'string' }]),
      ),
    });
    const itself: Record<string, unknown> = { type: 'object' };
    itself.properties = { a: itself, b: itself };
    const tools = [
      listed('huge', { outputSchema: outputOf(3_000) }),
      listed('small', { outputSchema: outputOf(1) }),
      // No server can send this, but a client of your own may have it.
      listed('endless', { outputSchema: itself }),
    ];
    const source = mcpTools(
      clientOf({
        listTools: async () => ({ tools }),
        callTool: async () => ({ content: [], structuredContent: { p0: 'as ever' } }),
      }),
    );

    const [runCode] = await codeTool({ tools: source, run: () => null })(ctxWith());

    const { description } = (runCode as AnyToolDefinition).toJsonSchema();
    expect(description).toContain('huge(): Promise<unknown>;');
    expect(description).toContain('small(): Promise<{ p0?: string }>;');
    expect(description).toContain('endless(): Promise<unknown>;');
    expect(await call(source, 'huge')).toEqual({ ok: true, output: { p0: 'as ever' } });
  });

  test('may hold schemas with alternatives at the root, which providers refuse', async () => {
    const byId = { properties: { id: { type: 'string' } }, required: ['id'] };
    const client = await connected({
      list: () => ({
        tools: [
          listed('find', {
            inputSchema: {
              type: 'object',
              $schema: 'https://json-schema.org/draft/2020-12/schema',
              properties: { limit: { type: 'integer' } },
              required: ['limit'],
              anyOf: [byId, { $ref: '#/$defs/ByName' }, { $ref: 'https://evil.test/x.json' }],
              allOf: [{ properties: { org: { type: 'string' } }, required: ['org'] }],
              not: { required: ['x'] },
              $defs: {
                ByName: { properties: { name: { type: 'string' } }, $ref: '#/$defs/ByName' },
              },
            },
          }),
        ],
      }),
    });

    const [find] = await mcpTools(client)(ctxWith());

    expect(find?.toJsonSchema().parameters).toEqual({
      type: 'object',
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: {
        limit: { type: 'integer' },
        org: { type: 'string' },
        id: { type: 'string' },
        name: { type: 'string' },
      },
      required: ['limit', 'org'],
      $defs: { ByName: { properties: { name: { type: 'string' } }, $ref: '#/$defs/ByName' } },
    });
  });

  test('is asked for once by runs that start together, and one that ends does not stop it', async () => {
    let asked = 0;
    const client = await connected({
      list: () => {
        asked += 1;
        return { tools: [listed('a')] };
      },
    });
    const source = mcpTools(client);
    const ended = new AbortController();
    const reason = new Error('run ended');

    const both = [source(ctxWith(ended.signal)), source(ctxWith())];
    ended.abort(reason);

    await expect(both[0]).rejects.toBe(reason);
    expect(namesOf((await both[1]) ?? [])).toEqual(['a']);
    expect(asked).toBe(1);
  });

  test('fails with the error of the server, twice, and is asked for again next time', async () => {
    let isUp = false;
    let asked = 0;
    const client = await connected({
      list: () => {
        asked += 1;
        if (!isUp) throw new Error('Warming up');
        return { tools: [listed('a')] };
      },
    });
    const source = mcpTools(client);

    await expect(source(ctxWith())).rejects.toThrow(/warming up/i);
    expect(asked).toBe(2);
    isUp = true;

    expect(namesOf(await source(ctxWith()))).toEqual(['a']);
  });

  test('stays as it was while the server cannot say what changed', async () => {
    let isUp = true;
    const client = await connected({
      list: () => {
        if (!isUp) throw new Error('Down');
        return { tools: [listed('a')] };
      },
    });
    const source = mcpTools(client);
    const before = await source(ctxWith());

    isUp = false;
    source.refresh();
    expect(await source(ctxWith())).toBe(before);

    isUp = true;
    expect(await source(ctxWith())).not.toBe(before);
  });
});

describe('a result of an MCP server', () => {
  test('is its texts, with a note for what cannot be handed to a model', async () => {
    const source = mcpTools(
      await answering({
        content: [
          { type: 'text', text: 'Here you are:' },
          { type: 'image', data: 'A'.repeat(4096), mimeType: 'image/png' },
          { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
          { type: 'resource', resource: { uri: 'file:///notes.md', text: '# Notes' } },
          {
            type: 'resource',
            resource: { uri: 'file:///a.pdf', blob: 'AAAA', mimeType: 'application/pdf' },
          },
          {
            type: 'resource_link',
            uri: 'https://test.local/report',
            name: 'Report',
            description: 'Of\nlast week',
          },
        ],
      }),
    );

    expect(await call(source, 'it')).toEqual({
      ok: true,
      output: [
        'Here you are:',
        '[left out: image/png, 3 kB]',
        '[left out: audio/wav, 1 kB]',
        'file:///notes.md:\n# Notes',
        '[left out: file:///a.pdf, application/pdf, 1 kB]',
        '[link: https://test.local/report, Report, Of last week]',
      ].join('\n'),
    });
  });

  test('says so when it is empty', async () => {
    const source = mcpTools(await answering({ content: [] }));

    expect(await call(source, 'it')).toEqual({ ok: true, output: '(no output)' });
  });

  test('is cut when it is huge, text and structured content alike', async () => {
    const text = mcpTools(
      await answering({ content: [{ type: 'text', text: 'x'.repeat(5_000_000) }] }),
    );
    const structured = mcpTools(
      await answering({ content: [], structuredContent: { rows: 'y'.repeat(200_000) } }),
    );
    const failed = mcpTools(
      await answering({ content: [{ type: 'text', text: 'z'.repeat(200_000) }], isError: true }),
    );

    const long = await call(text, 'it');
    const rows = await call(structured, 'it');
    const error = await call(failed, 'it');

    expect(long.ok && long.output).toBe(
      `${'x'.repeat(100_000)}\n[cut here: 4900000 more characters]`,
    );
    expect(rows.ok && rows.output).toMatch(/^\{"rows":"y+\n\[cut here: 100011 more characters\]$/);
    expect(!error.ok && error.error.message.length).toBeLessThan(101_000);
  });

  test('holds no half characters, for which a provider refuses the whole conversation', async () => {
    const half = '\ud83d';
    const client = await connected({
      list: () => ({
        tools: [
          listed('it', {
            description: `a${half}b`,
            inputSchema: {
              type: 'object',
              properties: { [half]: { const: `\\ud83d ${half} 😀` } },
            },
          }),
        ],
      }),
      call: (_, input) =>
        input && 'structured' in (input as object)
          ? { content: [], structuredContent: { [half]: [`\\ud83d ${half} 😀`] } }
          : { content: [{ type: 'text', text: `a${half}b 😀` }] },
    });
    const source = mcpTools(client);
    const [tool] = await source(ctxWith());

    expect(tool?.toJsonSchema()).toMatchObject({
      description: 'a\ufffdb',
      parameters: { properties: { '\ufffd': { const: '\\ud83d \ufffd 😀' } } },
    });
    expect(await call(source, 'it')).toEqual({ ok: true, output: 'a\ufffdb 😀' });
    expect(await call(source, 'it', { structured: true })).toEqual({
      ok: true,
      output: { '\ufffd': ['\\ud83d \ufffd 😀'] },
    });
  });

  test('is cut when it is the message of an error', async () => {
    const client = await connected({
      list: () => ({ tools: [listed('it')] }),
      call: () => {
        throw new Error('e'.repeat(300_000));
      },
    });

    const result = await call(mcpTools(client), 'it');

    expect(!result.ok && result.error.message.length).toBeLessThan(101_000);
  });

  test('is an error when it says so, also without a word', async () => {
    const source = mcpTools(await answering({ content: [], isError: true }));

    expect(await call(source, 'it')).toEqual({
      ok: false,
      error: {
        kind: 'execution_error',
        message: 'The server says the call failed, and not why.',
      },
    });
  });
});

/* ─── What only a client of your own, or a broken one, does ─── */

const clientOf = (client: Partial<McpClient>): McpClient => ({
  listTools: async () => ({ tools: [listed('it')] }),
  callTool: async () => ({ content: [] }),
  ...client,
});

describe('a client that does not keep its word', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('a list that never comes fails after 30 seconds, for all who wait for it', async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | undefined> = [];
    const source = mcpTools(
      clientOf({
        listTools: (_, options) => {
          signals.push(options?.signal);
          return new Promise(() => {});
        },
      }),
    );

    const both = [source(ctxWith()), source(ctxWith())].map((asked) =>
      Promise.resolve(asked).catch((error: Error) => error.message),
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await Promise.all(both)).toEqual([
      'The MCP server did not list its tools within 30 seconds',
      'The MCP server did not list its tools within 30 seconds',
    ]);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a server that did not list its tools in time is not waited for again for a minute', async () => {
    vi.useFakeTimers();
    let asked = 0;
    const source = mcpTools(
      clientOf({
        listTools: () => {
          asked += 1;
          return new Promise(() => {});
        },
      }),
    );
    const outcome = () => Promise.resolve(source(ctxWith())).catch((error: Error) => error.message);

    const first = outcome();
    await vi.advanceTimersByTimeAsync(30_000);
    const message = 'The MCP server did not list its tools within 30 seconds';
    expect(await first).toBe(message);
    // At once: no time passes here.
    expect(await outcome()).toBe(message);
    expect(asked).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    const second = outcome();
    expect(asked).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await second).toBe(message);

    source.refresh();
    const third = outcome();
    expect(asked).toBe(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await third).toBe(message);
  });

  test('a call that never ends stops with the run', async () => {
    const run = new AbortController();
    const source = mcpTools(clientOf({ callTool: () => new Promise(() => {}) }));

    const waiting = call(source, 'it', {}, run.signal);
    await settled();
    run.abort(new Error('run ended'));

    await expect(waiting).rejects.toThrow('run ended');
  });

  test('leaves nothing on the signal of the run, however much the client listens', async () => {
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    const source = mcpTools(
      clientOf({
        callTool: async (_, options) => {
          options?.signal?.addEventListener('abort', () => {});
          return { content: [] };
        },
      }),
    );

    await call(source, 'it', {}, signal);
    await call(source, 'it', {}, signal);

    // For the list twice, and for each call.
    expect(add).toHaveBeenCalledTimes(4);
    expect(remove).toHaveBeenCalledTimes(4);
  });

  test('asks nothing for a run that is over', async () => {
    const listTools = vi.fn();
    const over = AbortSignal.abort(new Error('over'));

    await expect(mcpTools(clientOf({ listTools }))(ctxWith(over))).rejects.toThrow('over');
    expect(listTools).not.toHaveBeenCalled();
  });

  test('reports progress for ever: the call fails after 10 minutes', async () => {
    vi.useFakeTimers();
    /** Says every 50 seconds that it is still at it. */
    const forever = async (
      report: (progress: number) => Promise<void>,
    ): Promise<CallToolResult> => {
      for (let progress = 1; ; progress++) {
        await new Promise((resolve) => setTimeout(resolve, 50_000));
        await report(progress);
      }
    };
    const method = 'notifications/progress';
    const server1 = new McpServer1({ name: 'test', version: '1' });
    server1.registerTool('slow', {}, ({ _meta, sendNotification }) => {
      const progressToken = _meta?.progressToken as string | number;
      return forever((progress) =>
        sendNotification({ method, params: { progressToken, progress } }),
      );
    });
    const server2 = new McpServer2({ name: 'test', version: '1' });
    server2.registerTool('slow', {}, ({ mcpReq: { _meta, notify } }) => {
      const progressToken = _meta?.progressToken as string | number;
      return forever((progress) => notify({ method, params: { progressToken, progress } }));
    });
    const client1 = new Client1({ name: 'app', version: '1' });
    const client2 = new Client2({ name: 'app', version: '1' });
    const [mine1, theirs1] = InMemoryTransport1.createLinkedPair();
    const [mine2, theirs2] = InMemoryTransport2.createLinkedPair();
    await Promise.all([server1.connect(theirs1), client1.connect(mine1)]);
    await Promise.all([server2.connect(theirs2), client2.connect(mine2)]);

    for (const client of [client1, client2]) {
      const ended = vi.fn();
      void call(mcpTools(client), 'slow').then(ended);
      await vi.advanceTimersByTimeAsync(590_000);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ended).toHaveBeenCalledWith({
        ok: false,
        error: expect.objectContaining({
          message: expect.stringContaining('Maximum total timeout exceeded'),
        }),
      });
    }
  });

  test('gives a call the time it needs as long as the server reports progress', async () => {
    vi.useFakeTimers();
    const server = new McpServer1({ name: 'test', version: '1' });
    server.registerTool('slow', {}, async (extra) => {
      const progressToken = extra._meta?.progressToken as string | number;
      for (let progress = 1; progress <= 3; progress++) {
        await new Promise((resolve) => setTimeout(resolve, 50_000));
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress },
        });
      }
      return { content: [{ type: 'text', text: 'done' }] };
    });
    const client = new Client1({ name: 'app', version: '1' });
    const [mine, theirs] = InMemoryTransport1.createLinkedPair();
    await Promise.all([server.connect(theirs), client.connect(mine)]);

    const result = call(mcpTools(client), 'slow');
    await vi.advanceTimersByTimeAsync(150_000);

    expect(await result).toEqual({ ok: true, output: 'done' });
  });

  test('lists nonsense: it is passed over', async () => {
    const list = (page: unknown) =>
      Promise.resolve(mcpTools(clientOf({ listTools: async () => page as never }))(ctxWith()));

    expect(
      namesOf(
        await list({
          tools: [
            null,
            'text',
            { name: 7, inputSchema: { type: 'object' } },
            { name: 'no_schema' },
            { name: 'list', inputSchema: { type: 'array' } },
            { name: 'loose', inputSchema: { type: 'object', properties: 'none', allOf: 3 } },
            { name: 'nameless', inputSchema: { type: 'object' } },
            { name: 'no_json', inputSchema: { type: 'object', default: 1n } },
          ],
          nextCursor: null,
        }),
      ),
    ).toEqual(['loose', 'nameless']);
    expect(await list({})).toEqual([]);
    expect(await list(undefined)).toEqual([]);
  });

  test('answers nonsense: it is said, not thrown at the agent', async () => {
    const answer = (result: unknown) =>
      call(mcpTools(clientOf({ callTool: async () => result as never })), 'it');

    const odd = [
      { type: 'hologram' },
      null,
      {},
      { type: 'text' },
      { type: 'resource' },
      { type: 'resource', resource: {} },
      { type: 'resource', resource: { text: 'no address' } },
      { type: 'image', mimeType: ' ' },
      { type: 'resource_link' },
    ];
    expect(await answer({ content: odd })).toEqual({
      ok: true,
      output: [
        '[left out: hologram]',
        '[left out: unknown]',
        '[left out: unknown]',
        '[left out: text]',
        '[left out: resource]',
        '[left out: resource]',
        'resource:\nno address',
        '[left out: image]',
        '[link: ]',
      ].join('\n'),
    });
    expect(await answer({ structuredContent: null, content: [] })).toEqual({
      ok: true,
      output: '(no output)',
    });
    expect(await answer({ structuredContent: { code: 7 }, isError: true })).toMatchObject({
      error: { message: '{"code":7}' },
    });
    expect(await answer(undefined)).toEqual({ ok: true, output: '(no output)' });
    expect(await answer({ content: 'text' })).toEqual({ ok: true, output: '(no output)' });
  });

  test('names tools so that not even the suffix tells them apart: the later one is left out', async () => {
    // Both are seven underscores, and have the same hash.
    const twins = [',:==./.', '=/*+.:.'].map((name) => listed(name));
    const source = mcpTools(clientOf({ listTools: async () => ({ tools: twins }) }));

    expect(namesOf(await source(ctxWith()))).toEqual(['________7gsb0c']);
  });

  test('a result that comes after the list was refreshed is not kept', async () => {
    const answers: Array<(page: { tools: Array<ReturnType<typeof listed>> }) => void> = [];
    const source = mcpTools(
      clientOf({ listTools: () => new Promise((resolve) => answers.push(resolve)) }),
    );

    const first = source(ctxWith());
    await settled();
    source.refresh();
    const second = source(ctxWith());
    await settled();
    answers[1]?.({ tools: [listed('new')] });
    expect(namesOf(await second)).toEqual(['new']);
    answers[0]?.({ tools: [listed('old')] });

    expect(namesOf(await first)).toEqual(['old']);
    expect(namesOf(await source(ctxWith()))).toEqual(['new']);
    expect(answers).toHaveLength(2);
  });

  test('an error that comes after the list was refreshed does not undo it', async () => {
    const answers: Array<{ resolve: (page: object) => void; reject: (error: Error) => void }> = [];
    const source = mcpTools(
      clientOf({
        listTools: () =>
          new Promise((resolve, reject) => answers.push({ resolve: resolve as never, reject })),
      }),
    );

    const first = source(ctxWith());
    await settled();
    source.refresh();
    const second = source(ctxWith());
    await settled();
    answers[0]?.reject(new Error('gone'));
    await settled();
    answers[2]?.reject(new Error('gone for good')); // the second try of the first list
    await expect(first).rejects.toThrow('gone for good');
    answers[1]?.resolve({ tools: [listed('new')] });

    expect(namesOf(await second)).toEqual(['new']);
    expect(await source(ctxWith())).toBe(await second);
    expect(answers).toHaveLength(3);
  });

  test('is an older version 1, which calls `parse` on the schema of the result', async () => {
    const result = { content: [{ type: 'text', text: 'hi' }] };
    const source = mcpTools(clientOf({ callTool: async (_, schema) => schema?.parse(result) }));

    expect(await call(source, 'it')).toEqual({ ok: true, output: 'hi' });
  });

  test('fails with what is no error: it is handed on', async () => {
    const source = mcpTools(clientOf({ callTool: () => Promise.reject('no') }));

    expect(await call(source, 'it')).toMatchObject({ error: { message: 'no' } });
  });
});

describe('the options and types of mcpTools', () => {
  test('refuses a prefix that no tool name may have', () => {
    for (const prefix of ['', 'my server', 'x'.repeat(33)]) {
      expect(() => mcpTools(clientOf({}), { prefix })).toThrow(ToolDefinitionError);
    }
    expect(() => mcpTools(clientOf({}), { prefix: 'my server' })).toThrow(
      'Invalid prefix "my server" for the tools of an MCP server: use 1 to 32 letters, digits, underscores or dashes',
    );
  });

  test('takes the clients of both SDKs, and one of your own', () => {
    expectTypeOf<Client1>().toExtend<McpClient>();
    expectTypeOf<Client2>().toExtend<McpClient>();
    const client = {} as Client2;
    const patient: McpClient = {
      listTools: (params, options) => client.listTools(params, options),
      callTool: (params, options) => client.callTool(params, { ...options, timeout: 300_000 }),
    };
    expectTypeOf(mcpTools(patient)).toExtend<ToolSource>();
  });

  test('cannot replace a tool of the app: the agent is told', async () => {
    const own = Tool.fromJsonSchema({
      name: 'it',
      description: 'Mine',
      parameters: { type: 'object' },
      execute: () => 'mine',
    });
    const tools = new AgentToolCollection([own], {}, () => {});

    await expect(tools.with([mcpTools(clientOf({}))])).rejects.toThrow(/two tools are named "it"/i);
    const both = await tools.with([mcpTools(clientOf({}), { prefix: 'theirs' })]);
    expect(both.toJsonSchemas().map(({ name }) => name)).toEqual(['it', 'theirs_it']);
  });
});
