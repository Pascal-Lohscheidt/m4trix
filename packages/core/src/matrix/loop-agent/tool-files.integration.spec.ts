/** Images and other files that tools show the model: `Tool.result`, in a chat. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test } from 'vitest';
import { useFakeProcesses } from '../agent-network/processes.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { ApprovalDecided, AssistantMessage, ToolFinished, UserMessage } from '../chat/events.js';
import type { ChatModel, ModelRequest, ModelToolContent } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import {
  noopNetworkTracer,
  noopRunTraceScope,
  type RunTraceScope,
} from '../tracing/network-tracer.js';
import { LoopAgent } from './loop-agent.js';
import {
  agents,
  expectWhole,
  killedAtEachCall,
  models,
  moment,
} from './mortal-chat.spec-helper.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentHooks, LoopAgentTools } from './options.js';
import { strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });

const png = (page: string) => new TextEncoder().encode(`png of ${page}`);
const picture = (page: string) =>
  ({
    type: 'file',
    mediaType: 'image/png',
    data: Buffer.from(png(page)).toString('base64'),
  }) as const;
const shown = (page: string): ModelToolContent => [
  { type: 'text', text: `This is ${page}:` },
  picture(page),
];
const shootTool = Tool.of({ name: 'shoot', description: 'Takes a picture of a page' })
  .input(S.Struct({ page: S.String }))
  .output(S.Struct({ width: S.Number }));
const takePicture = ({ input: { page } }: { readonly input: { readonly page: string } }) =>
  Tool.result({
    output: { width: 800 },
    content: [
      { type: 'text', text: `This is ${page}:` },
      { type: 'file', mediaType: 'image/png', data: png(page) },
    ],
  });
const shoot = shootTool.define(takePicture);
const shoots = (...pages: string[]) => ({
  toolCalls: pages.map((page) => ({ toolName: 'shoot', input: { page }, toolCallId: page })),
});

/** What the model got for each call, by the id it gave the call. */
const contentsIn = (request: ModelRequest | undefined) =>
  Object.fromEntries(
    (request?.messages ?? []).flatMap((message) =>
      message.role === 'tool'
        ? message.content.map(({ toolCallId, content }) => [toolCallId, content])
        : [],
    ),
  );
const filesIn = (request: ModelRequest | undefined) =>
  Object.values(contentsIn(request)).flatMap((content: ModelToolContent = []) =>
    content.filter(({ type }) => type === 'file'),
  );

const chatOf = async (
  model: ChatModel,
  options: LoopAgentHooks & { tools?: LoopAgentTools; contextTokens?: number } = {},
) => open(LoopAgent.network(LoopAgent.of('support', { model, tools: [shoot], ...options })));

describe('a file that a tool returned', () => {
  test('is what the model sees of the call, in this turn and the ones after it', async () => {
    const model = strictModel([shoots('home', 'cart'), 'Nice.', 'Still nice.']);
    const chat = await chatOf(model);
    const run = await chat.send(says('Look'));
    await chat.send(says('And?'));

    for (const request of model.requests.slice(1)) {
      expect(contentsIn(request)).toEqual({ home: shown('home'), cart: shown('cart') });
    }
    expect(model.refused).toEqual([]);
    // The app gets both, and a page too that is told all.
    expect(run.of(ToolFinished)).toMatchObject([
      { output: { width: 800 }, content: shown('home') },
      { output: { width: 800 }, content: shown('cart') },
    ]);
    expect(chat.calls()).toMatchObject({
      home: { state: 'done', output: { width: 800 }, content: shown('home') },
    });
  });

  test('is not there for a tool that returns its output as it is', async () => {
    const plain = Tool.of({ name: 'shoot', description: 'Returns something with content' })
      .input(S.Struct({ page: S.String }))
      .define(() => ({ output: 1, content: [picture('home')] }));
    const model = strictModel([shoots('home'), 'Nice.']);
    const run = await (await chatOf(model, { tools: [plain] })).send(says('Look'));

    expect(run.of(ToolFinished)[0]).not.toHaveProperty('content');
    const [result] = model.requests[1]?.messages[2]?.content ?? [];
    expect(result).toEqual({
      type: 'tool-result',
      toolCallId: expect.any(String),
      toolName: 'shoot',
      output: { output: 1, content: [picture('home')] },
    });
  });

  test('is there after an approval, and after a deploy', async () => {
    const asks = shootTool.needsApproval(() => true).define(takePicture);
    const model = strictModel([shoots('home'), 'Nice.', 'Bye.']);
    const store = createInMemoryNetworkStore();
    const deploy = () =>
      open(LoopAgent.network(LoopAgent.of('support', { model, tools: [asks] }), { store }));
    const chat = await deploy();
    await chat.send(says('Look'));
    await chat.send(ApprovalDecided.make({ toolCallId: chat.idOf('home'), approved: true }));
    await (await deploy()).send(says('Bye'));

    expect(contentsIn(model.requests[1])).toEqual({ home: shown('home') });
    expect(contentsIn(model.requests[2])).toEqual({ home: shown('home') });
  });

  test('comes through call_tool, but not through code, which gets the output', async () => {
    const model = strictModel([
      {
        toolCalls: [
          {
            toolName: 'call_tool',
            input: { name: 'shoot', input: { page: 'home' } },
            toolCallId: 'found',
          },
          { toolName: 'run_code', input: { code: 'home' }, toolCallId: 'code' },
        ],
      },
      'Nice.',
    ]);
    const code = codeTool({
      tools: [shoot],
      run: async (page, { call }) => ({ got: await call('shoot', { page }) }),
    });
    const run = await (await chatOf(model, { tools: [toolSearch({ tools: [shoot] }), code] })).send(
      says('Look'),
    );

    expect(contentsIn(model.requests[1])).toEqual({ found: shown('home'), code: undefined });
    expect(run.of(ToolFinished).map(({ output }) => output)).toEqual(
      expect.arrayContaining([{ width: 800 }, { got: { width: 800 } }]),
    );
  });
});

describe('afterTool', () => {
  const turnWith = async (afterTool: LoopAgentHooks['afterTool']) => {
    const model = strictModel([shoots('home'), 'Nice.', 'Bye.']);
    const chat = await chatOf(model, { afterTool });
    const run = await chat.send(says('Look'));
    return { run, model, content: contentsIn(model.requests[1]).home };
  };

  test('sees what the model is to see, and may keep it', async () => {
    const seen: unknown[] = [];
    const { content } = await turnWith(async (_, result) => {
      seen.push(result);
      return undefined;
    });

    expect(seen).toEqual([{ output: { width: 800 }, content: shown('home') }]);
    expect(content).toEqual(shown('home'));
    const changed = await turnWith(async (_, result) => ({ ...result, output: 'Hidden' }));
    expect(changed.content).toEqual(shown('home'));
    expect(changed.run.of(ToolFinished)).toMatchObject([{ output: 'Hidden' }]);
  });

  test('takes it away with a result of its own', async () => {
    const { run, model } = await turnWith(async () => ({ output: 'Not for you.' }));

    expect(run.of(ToolFinished)[0]).not.toHaveProperty('content');
    expect(JSON.stringify(model.requests[1])).toContain('Not for you.');
    expect(filesIn(model.requests[1])).toEqual([]);
    const failed = await turnWith(async (_, result) => ({
      ...result,
      output: 'No.',
      isError: true,
    }));
    expect(failed.run.of(ToolFinished)[0]).not.toHaveProperty('content');
    expect(filesIn(failed.model.requests[1])).toEqual([]);
  });

  test('puts another one there, which is checked like that of a tool', async () => {
    const file = { type: 'file', mediaType: 'image/png' } as const;
    const { content } = await turnWith(async (_, { output }) => ({
      output,
      content: [{ ...file, data: png('blurred') }],
    }));
    expect(content).toEqual([picture('blurred')]);

    const { run } = await turnWith(async (_, { output }) => ({
      output,
      content: [{ ...file, data: 'https://example.com/a.png' }],
    }));
    expect(run.outcome).toMatchObject({
      status: 'failed',
      payload: {
        error: {
          message: expect.stringMatching(/^afterTool returned a result.*\n- content\[0\]\.data: /),
        },
      },
    });
  });
});

describe('files that are too many', () => {
  test('are left out but for those of the newest calls, when a provider refuses them', async () => {
    const refused: number[] = [];
    const turns = strictModel([
      shoots('home'),
      shoots('cart'),
      shoots('till', 'shop'),
      'Nice.',
      'Bye.',
    ]);
    const model: ChatModel = {
      id: 'scripted',
      async *stream(request, options) {
        const count = filesIn(request).length;
        if (count > 2) {
          refused.push(count);
          throw Object.assign(new Error('Too many images'), { status: 400 });
        }
        yield* turns.stream(request, options);
      },
    };
    const chat = await chatOf(model);
    const run = await chat.send(says('Look'));
    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Nice.', leftOut: 'files' }]);
    await chat.send(says('Bye'));

    // Once as it was, and once without what the model had thought. Then never again.
    expect(refused).toEqual([4, 4]);
    expect(turns.requests.map((request) => filesIn(request).length)).toEqual([0, 1, 2, 2, 2]);
    const note = { type: 'text', text: '(The file "image/png" was left out.)' };
    expect(contentsIn(turns.requests.at(-1))).toEqual({
      home: [shown('home')[0], note],
      cart: [shown('cart')[0], note],
      till: shown('till'),
      shop: shown('shop'),
    });
  });

  test('make room in a long chat, the oldest first, by what a picture takes', async () => {
    const pages = ['one', 'two', 'three', 'four', 'five', 'six'];
    const model = strictModel([...pages.map((page) => shoots(page)), 'Nice.']);
    const chat = await chatOf(model, { contextTokens: 9_000 });
    const run = await chat.send(says('Look'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Nice.' }]);
    const counts = model.requests.map((request) => filesIn(request).length);
    // As many as fit, and never less than those of the last three steps.
    expect(counts.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(counts[6]).toBe(3);
    expect(contentsIn(model.requests[6])).toMatchObject({
      four: shown('four'),
      five: shown('five'),
      six: shown('six'),
    });
    // What it had thought went with the files. It says so at most once.
    expect(model.refused).toHaveLength(1);
  });
});

test('traces have the size of a file, not what is in it', async () => {
  const spans: unknown[] = [];
  const networkTracer = {
    ...noopNetworkTracer,
    onAgentInvokeStart: async (): Promise<RunTraceScope> => ({
      ...noopRunTraceScope(),
      startRun: (_type, name, input) => ({
        runId: 'span',
        end: async (output) => {
          spans.push({ name, input, output });
        },
      }),
    }),
  };
  const model = strictModel([shoots('home'), 'Nice.']);
  const support = LoopAgent.of('support', { model, tools: [shoot] });
  const chat = await open(LoopAgent.network(support, { networkTracer }));
  await chat.send(says('Look'));

  expect(spans).toMatchObject([
    { name: 'scripted' },
    { name: 'shoot', output: { width: 800 } },
    { name: 'scripted' },
  ]);
  const { data } = picture('home');
  expect(JSON.stringify(spans)).not.toContain(data);
  expect(JSON.stringify(spans[2])).toContain(`(${data.length} characters)`);
});

describe('when the server is gone', () => {
  useFakeProcesses();

  test('the next one shows the model the same file, and does not take it again', async () => {
    let [plays, hasRunTwice] = [0, 0];
    await killedAtEachCall(async (openMortal) => {
      const ran: string[] = [];
      const requests: ModelRequest[] = [];
      const answers = models((request, step) => {
        requests.push(request);
        return step === 0 ? shoots('home') : 'Nice.';
      });
      const tool = shootTool.define(async (call) => {
        ran.push(call.toolCallId);
        await moment();
        return takePicture(call);
      });
      const chat = await openMortal(() => agents(answers, { tools: [tool] }));
      await chat.send(says('Look'));

      await expectWhole(chat, answers);
      const finished = await chat.of(ToolFinished);
      expect(finished).toMatchObject([{ output: { width: 800 }, content: shown('home') }]);
      const last = requests.at(-1)?.messages.at(-1);
      expect(last).toMatchObject({ role: 'tool', content: [{ content: shown('home') }] });
      // Again only where nobody had stored what came of it.
      hasRunTwice += ran.length > 1 ? 1 : 0;
      plays += 1;
    });
    expect(hasRunTwice).toBeGreaterThan(0);
    expect(hasRunTwice).toBeLessThan(plays / 2);
  }, 60_000);
});
