// @vitest-environment node
/** Who reads the text of an error that a tool threw: the model and the app, and no browser. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { storeKeyOf } from '../agent-network/history.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import type { ClientFailure } from '../io/client-errors.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import type { LoopAgentHooks, LoopAgentTools } from '../loop-agent/options.js';
import { subAgentTool } from '../loop-agent/sub-agent-tool.js';
import { Tool } from '../tool.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { type McpClient, mcpTools } from '../tool-sources/mcp-tools.js';
import { skills } from '../tool-sources/skills.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import { chatMessages } from './chat-messages.js';
import { Conversation } from './conversation.js';
import { AssistantMessage, TaskFinished, ToolFinished, UserMessage } from './events.js';
import { userMessage } from './page-events.js';
import type { StoredChat } from './stored-chat.js';

const SECRET = 'connect postgres://admin:hunter2@10.0.0.7:5432/prod failed';
const GENERAL = 'Something went wrong on the server';
class DatabaseError extends Error {
  override readonly name = 'DatabaseError';
}

const running: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.stop()));
});

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const NoInput = S.Struct({});
const orders = Tool.of({ name: 'orders', description: 'Finds orders' }).input(NoInput);
const broken = orders.output(S.String).define((): string => {
  throw new DatabaseError(SECRET);
});
const calls = (toolName: string, input: unknown = {}) => ({
  toolCalls: [{ toolName, input, toolCallId: 'c1' }],
});

type Options = {
  readonly tools: LoopAgentTools;
  readonly hooks?: LoopAgentHooks;
  readonly endpoint?: ChatEndpointOptions;
  readonly store?: AgentNetworkStore;
};

async function serve(script: ModelScript, { tools, hooks, endpoint, store }: Options) {
  const model = scriptedModel(script);
  const support = LoopAgent.of('support', { model, tools, ...hooks });
  const network = LoopAgent.network(support, { logger, ...(store && { store }) });
  const app = await (network as unknown as AgentNetwork).start();
  running.push(app);
  const chat = chatEndpoint(app, { reconnectWindow: Number.POSITIVE_INFINITY, ...endpoint });
  const ask = (method: string, headers: Record<string, string> = {}, body?: unknown) =>
    chat.fetch(
      new Request('http://test/api/chat?chat=42', {
        method,
        headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
  const callIn = ({ messages }: Pick<StoredChat, 'messages'>) =>
    messages.flatMap(({ parts }) => [...parts]).find(({ type }) => type === 'tool-call');
  return {
    app,
    model,
    ask,
    /** What the stream of a message has, all of it. */
    send: async (text = 'Go') => (await ask('POST', {}, userMessage(text))).text(),
    load: async () => (await ask('GET')).text(),
    /** The call as a page shows it that loads the chat. */
    call: async () => callIn((await (await ask('GET')).json()) as StoredChat) as ChatToolPart,
  };
}

/** The payloads of the events of one name in a stream. */
const payloadsOf = (stream: string, name: string): Array<Record<string, unknown>> =>
  stream
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)))
    .filter((event) => event.name === name)
    .map(({ payload }) => payload);

/** What the model got for the call. */
const readBy = (model: { requests: ReadonlyArray<{ messages: ReadonlyArray<unknown> }> }) =>
  JSON.stringify(model.requests[model.requests.length - 1]?.messages);

/** Reads a stream until `text` is in it. */
async function readUntil(response: Response, text: string): Promise<string> {
  let read = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    read += decoder.decode(chunk, { stream: true });
    if (read.includes(text)) break;
  }
  return read;
}

describe('an error that a tool throws', () => {
  test('is for the model and the app; a page gets a general sentence, on every way', async () => {
    const { app, model, ask, send, load, call } = await serve([calls('orders'), 'Sorry.'], {
      tools: [broken],
    });
    const { after } = (await (await ask('GET')).json()) as StoredChat;
    const followed = await ask('GET', { accept: 'text/event-stream', 'last-event-id': after });
    const live = await send();

    const told = { toolName: 'orders', output: GENERAL, isError: true, errorName: 'DatabaseError' };
    expect(payloadsOf(live, ToolFinished.name)).toMatchObject([told]);
    const [first = ''] = live.match(/id: .+/) ?? [];
    const resumed = await (await ask('POST', { 'last-event-id': first.slice(4) })).text();
    expect(payloadsOf(resumed, ToolFinished.name)).toMatchObject([told]);
    const watched = await readUntil(followed, 'm4trix:run.completed');
    expect(payloadsOf(watched, ToolFinished.name)).toMatchObject([told]);
    expect(await call()).toMatchObject({ toolName: 'orders', state: 'failed', output: GENERAL });
    for (const text of [live, resumed, watched, await load()])
      expect(text).not.toContain('hunter2');

    expect(readBy(model)).toContain(SECRET);
    const { events } = await app
      .history({ contextId: '42' })
      .context({ names: [ToolFinished.name] });
    expect(events).toMatchObject([{ payload: { ...told, output: SECRET } }]);
  });

  test('reaches the page when the app says so', async () => {
    const seen: ClientFailure[] = [];
    const { send, call } = await serve([calls('orders'), 'Sorry.'], {
      tools: [broken],
      endpoint: {
        errorMessage: (failure) => {
          seen.push(failure);
          return `No ${failure.toolName}: ${failure.message}`;
        },
      },
    });
    const output = `No orders: ${SECRET}`;
    expect(payloadsOf(await send(), ToolFinished.name)).toMatchObject([{ output }]);
    expect((await call()).output).toBe(output);
    const failure = { kind: 'tool-error', name: 'DatabaseError', message: SECRET } as const;
    expect(seen).toEqual([
      { ...failure, toolName: 'orders' },
      { ...failure, toolName: 'orders' },
    ]);
    expectTypeOf<ClientFailure['toolName']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<'tool-error'>().toExtend<ClientFailure['kind']>();
  });

  test('so does nothing when what the app says about it fails', async () => {
    const { send, load } = await serve([calls('orders'), 'Sorry.'], {
      tools: [broken],
      endpoint: {
        errorMessage: () => {
          throw new Error(SECRET);
        },
      },
    });
    expect(payloadsOf(await send(), ToolFinished.name)).toMatchObject([{ output: GENERAL }]);
    expect(await load()).not.toContain('hunter2');
  });

  test('counts for one that is no Error, and for a result that is not what the tool promised', async () => {
    const thrown = orders.output(S.String).define(() => {
      throw { url: SECRET };
    });
    const wrong = orders.output(S.Number).define(() => SECRET as unknown as number);
    const names = [];
    for (const tool of [thrown, wrong]) {
      const { send, load } = await serve([calls('orders'), 'Sorry.'], { tools: [tool] });
      const [told] = payloadsOf(await send(), ToolFinished.name);
      expect(told).toMatchObject({ output: GENERAL, isError: true });
      names.push(told?.errorName);
      expect(await load()).not.toContain('hunter2');
    }
    expect(names).toEqual(['Error', 'ToolOutputError']);
  });

  test('is in the events and the messages that the app reads itself', async () => {
    const { app, send } = await serve([calls('orders'), 'Sorry.', calls('orders'), 'Sorry.'], {
      tools: [broken],
    });
    const run = await app.start(UserMessage.make({ text: 'Go' }), { contextId: '43' });
    const outputs: unknown[] = [];
    for await (const event of run.events()) {
      if (ToolFinished.is(event)) outputs.push(event.payload.output);
    }
    expect(outputs).toEqual([SECRET]);

    await send();
    const conversation = await app.fold(Conversation, { contextId: '42' });
    // This one is what a page shows, so it says what the page may read.
    const shown = JSON.stringify(chatMessages(conversation));
    expect(shown).toContain(GENERAL);
    expect(shown).not.toContain('hunter2');
    const errorMessage = ({ toolName, message }: ClientFailure) => `${toolName}: ${message}`;
    expect(JSON.stringify(chatMessages(conversation, { errorMessage }))).toContain(
      `orders: ${SECRET}`,
    );
  });
});

describe('what goes out as it is', () => {
  const outputOf = async (script: ModelScript, options: Options): Promise<unknown> => {
    const { send, call } = await serve(script, options);
    const [told] = payloadsOf(await send(), ToolFinished.name);
    expect(told).not.toHaveProperty('errorName');
    const { output } = await call();
    expect(output).toEqual(told?.output);
    return output;
  };

  test('what m4trix tells the model about a call', async () => {
    const slow = orders
      .output(S.String)
      .timeout('5 millis')
      .define(() => new Promise<string>(() => {}));
    expect(await outputOf([calls('nothing'), 'Ok.'], { tools: [broken] })).toContain(
      'There is no tool "nothing"',
    );
    const wrong = Tool.of({ name: 'orders', description: 'Finds orders' })
      .input(S.Struct({ id: S.Number }))
      .define(() => 1);
    expect(await outputOf([calls('orders'), 'Ok.'], { tools: [wrong] })).toContain('Missing key');
    expect(await outputOf([calls('orders'), 'Ok.'], { tools: [slow] })).toContain('timed out');
    const refuses = { beforeTool: () => ({ refuse: 'not today.' }) };
    expect(await outputOf([calls('orders'), 'Ok.'], { tools: [broken], hooks: refuses })).toBe(
      'This call was not run: not today.',
    );
    const files = skills({
      list: async () => [{ name: 'pdf', description: 'Fills in forms' }],
      read: async () => 'Read ../secrets',
    });
    const reads = calls('read_skill_file', { skill: 'pdf', path: '../secrets' });
    expect(await outputOf([reads, 'Ok.'], { tools: [files] })).toContain('not a path inside');
  });

  test('what a tool returns, also when there is an error in it', async () => {
    const says = orders.define(() => ({ error: 'No such order' }));
    expect(await outputOf([calls('orders'), 'Ok.'], { tools: [says] })).toEqual({
      error: 'No such order',
    });
  });

  test('what afterTool makes of an error, but not one that it only passes on', async () => {
    const hooks: LoopAgentHooks = {
      afterTool: (_call, { isError }) => ({ output: 'The shop is closed', isError }),
    };
    expect(await outputOf([calls('orders'), 'Ok.'], { tools: [broken], hooks })).toBe(
      'The shop is closed',
    );
    const seen = vi.fn();
    const passesOn: LoopAgentHooks = {
      afterTool: (_call, result) => {
        seen(result);
        return { ...result };
      },
    };
    const { send } = await serve([calls('orders'), 'Ok.'], { tools: [broken], hooks: passesOn });
    expect(payloadsOf(await send(), ToolFinished.name)).toMatchObject([{ output: GENERAL }]);
    expect(seen).toHaveBeenCalledWith({ output: SECRET, isError: true });
  });

  test('what an MCP server answers, but not why it could not be reached', async () => {
    const server = (callTool: McpClient['callTool']): McpClient => ({
      listTools: async () => ({ tools: [{ name: 'orders', inputSchema: { type: 'object' } }] }),
      callTool,
    });
    const answers = server(async () => ({
      isError: true,
      content: [{ type: 'text', text: 'No such order' }],
    }));
    expect(await outputOf([calls('orders'), 'Ok.'], { tools: [mcpTools(answers)] })).toBe(
      'No such order',
    );
    const isGone = server(async () => {
      throw new DatabaseError(SECRET);
    });
    const { model, send, load } = await serve([calls('orders'), 'Ok.'], {
      tools: [mcpTools(isGone)],
    });
    expect(payloadsOf(await send(), ToolFinished.name)).toMatchObject([
      { output: GENERAL, errorName: 'DatabaseError' },
    ]);
    expect(await load()).not.toContain('hunter2');
    expect(readBy(model)).toContain(SECRET);
  });

  test('what was stored before there was a mark for it', async () => {
    const store = createInMemoryNetworkStore();
    const first = await serve([calls('orders'), 'Sorry.'], { tools: [broken], store });
    const old = first.app.start(UserMessage.make({ text: 'Go' }), { contextId: '41' });
    await (await old).outcome();
    const { events } = await first.app.history({ contextId: '41' }).context();
    for (const event of events) {
      const { errorName: _none, ...payload } = event.payload as Record<string, unknown>;
      await store.append(storeKeyOf({ contextId: '42' }), {
        ...event,
        payload,
        meta: { ...event.meta, contextId: '42' },
      } as never);
    }
    expect((await first.call()).output).toBe(SECRET);
  });
});

describe('a tool behind another one', () => {
  test('is hidden behind toolSearch, by its own name', async () => {
    const { send } = await serve([calls('call_tool', { name: 'orders', input: {} }), 'Sorry.'], {
      tools: [toolSearch({ tools: [broken] })],
    });
    expect(payloadsOf(await send(), ToolFinished.name)).toMatchObject([
      { toolName: 'orders', output: GENERAL, errorName: 'DatabaseError' },
    ]);
  });

  test('is hidden when code lets its error through', async () => {
    const tools = [codeTool({ tools: [broken], run: (_code, { call }) => call('orders', {}) })];
    const { model, send, load } = await serve([calls('run_code', { code: '…' }), 'Sorry.'], {
      tools,
    });
    const live = await send();
    expect(payloadsOf(live, ToolFinished.name)).toMatchObject([
      { toolName: 'run_code', output: GENERAL, isError: true },
    ]);
    expect(live + (await load())).not.toContain('hunter2');
    expect(readBy(model)).toContain(`Tool \\"orders\\" failed: ${SECRET}`);
  });
});

describe('a sub-agent', () => {
  const helper = (more: { background?: boolean; tools?: LoopAgentTools } = {}) =>
    subAgentTool('helper', {
      description: 'Helps',
      model: scriptedModel(({ messages }) =>
        messages.length > 1 ? 'It did not work.' : calls('orders'),
      ),
      tools: [broken],
      ...more,
    });

  test('has the errors of its own tools hidden, also from a page that sees what it does', async () => {
    const { send, load } = await serve([calls('helper', { task: 'Look' }), 'Sorry.'], {
      tools: [helper()],
      endpoint: { children: true },
    });
    const live = await send();
    const told = payloadsOf(live, ToolFinished.name);
    expect(told).toMatchObject([
      { toolName: 'orders', output: GENERAL },
      { toolName: 'helper', output: 'It did not work.' },
    ]);
    expect(live + (await load())).not.toContain('hunter2');
  });

  test('that fails is told in words of m4trix, which go out', async () => {
    const fails = subAgentTool('helper', {
      description: 'Helps',
      model: scriptedModel([{ error: new DatabaseError(SECRET) }]),
      retry: { attempts: 1 },
    });
    const { send, call } = await serve([calls('helper', { task: 'Look' }), 'Sorry.'], {
      tools: [fails],
    });
    const output = 'It stopped because of an error, without an answer';
    const live = await send();
    expect(payloadsOf(live, ToolFinished.name)).toMatchObject([{ output, isError: true }]);
    expect(live).not.toContain('hunter2');
    expect((await call()).output).toBe(output);
  });

  test('in the background tells what came of it, and no error of the app', async () => {
    const isTold = ({ messages }: { messages: ReadonlyArray<unknown> }) => messages.length > 3;
    const hooks: LoopAgentHooks = {
      afterTool: (call, { isError, output }) =>
        call.toolName === 'helper' ? { output: { isError, output } } : undefined,
    };
    for (const given of [{}, hooks]) {
      const { app, ask, send, call } = await serve(
        (request) =>
          request.messages.length > 1
            ? isTold(request)
              ? 'There it is.'
              : 'On its way.'
            : calls('helper', { task: 'Look' }),
        { tools: [helper({ background: true })], hooks: given },
      );
      const { after } = (await (await ask('GET')).json()) as StoredChat;
      const followed = await ask('GET', { accept: 'text/event-stream', 'last-event-id': after });
      await send();
      const live = await readUntil(followed, TaskFinished.name);
      expect(live).not.toContain('hunter2');
      await vi.waitFor(async () => expect((await call()).background).toBe('done'));
      expect(JSON.stringify(await call())).toContain('It did not work.');
      expect(app).toBeDefined();
    }
  });
});

test('counts for a network of your own, which passes the name of the error on', async () => {
  const own = Agent.of('own')
    .listensTo([UserMessage])
    .emits([ToolFinished, AssistantMessage])
    .tools([broken])
    .logic(async ({ tools, emit }) => {
      const result = await tools.toTools()[0]?.executeForModel({});
      if (!result || result.ok) return;
      const { message: output, errorName } = result.error;
      expectTypeOf(errorName).toEqualTypeOf<string | undefined>();
      emit(
        ToolFinished.make({
          toolCallId: 'c1',
          toolName: 'orders',
          output,
          isError: true,
          errorName,
        }),
      );
      emit(
        AssistantMessage.make({
          messageId: 'm1',
          text: 'Sorry.',
          message: { role: 'assistant', content: 'Sorry.' },
        }),
      );
    });
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const page = createChannel('page').proxy(proxy.sse());
      registerAgent(own).subscribe(mainChannel).publishTo(page);
      endsOn(AssistantMessage);
    },
    { logger },
  );
  const app = await network.start();
  running.push(app);
  const read = async (errorMessage?: (failure: ClientFailure) => string) => {
    const api = app.expose(registerSSEStream({ triggerEvents: [UserMessage], errorMessage }));
    const response = await FetchEndpoint.from(api).handler()(
      new Request('http://test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{ "text": "Go" }',
      }),
    );
    return payloadsOf(await response.text(), ToolFinished.name).map(({ output }) => output);
  };
  expect(await read()).toEqual([GENERAL]);
  expect(await read(({ message }) => message)).toEqual([SECRET]);
});
