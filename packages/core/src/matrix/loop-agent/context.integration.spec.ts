import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type ScriptedTurn, scriptedModel } from '../../testing/scripted-model.js';
import {
  ApprovalDecided,
  AssistantMessage,
  AssistantStep,
  ConversationSummarized,
  ModelRetried,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { approxTokenCount } from '../context/view.js';
import { DependencyLayer } from '../dependency-layer.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import type { UsageReport } from '../usage.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentOptions } from './options.js';
import { resultsIn, strictModel } from './strict-model.spec-helper.js';

const open = chats(afterEach);
const says = (text: string) => UserMessage.make({ text });

const read = Tool.of({ name: 'read', description: 'Reads a page' })
  .input(S.Struct({ page: S.Number, length: S.Number }))
  .output(S.String)
  .define(({ input: { page, length } }) => `Page ${page}. `.padEnd(length, 'x'));
const reads = (page: number, length: number, more: Partial<ScriptedTurn & object> = {}) => ({
  text: `Reading ${page}.`,
  toolCalls: [{ toolName: 'read', input: { page, length }, toolCallId: `p${page}` }],
  ...more,
});
const pages = (count: number, length: number, first = 1) =>
  Array.from({ length: count }, (_, n) => reads(first + n, length));

const start = async (
  turns: ScriptedTurn[],
  options: Omit<LoopAgentOptions<never, [typeof read]>, 'model'> = {},
) => {
  const model = strictModel(turns);
  const usage: UsageReport[] = [];
  const agent = LoopAgent.of('support', { model, tools: [read], system: 'Be kind.', ...options });
  const network = LoopAgent.network(agent, {
    networkTracer: {
      ...noopNetworkTracer,
      onUsage: async (event: { usage: UsageReport }) => {
        usage.push(event.usage);
      },
    },
  });
  return { model, usage, chat: await open(network) };
};
const summaries = (...turns: ScriptedTurn[]) => scriptedModel(turns);
const sizeOf = ({ system, tools, messages }: ModelRequest) =>
  approxTokenCount([system, tools, messages]);
/** What the model reads first: the summary, once there is one. */
const beginningOf = (request: ModelRequest | undefined) =>
  JSON.stringify(request?.messages[0]?.content);
/** How many requests did not start with the one before them: each one misses the prompt cache. */
const restarts = (requests: ReadonlyArray<ModelRequest>) =>
  requests.filter((request, index) => {
    const before = requests[index - 1];
    if (!before) return false;
    const { length } = before.messages;
    const now = { ...request, messages: request.messages.slice(0, length) };
    return JSON.stringify(now) !== JSON.stringify(before);
  }).length;

describe('a conversation that fits', () => {
  test('is sent as it is, however much is stored of it', async () => {
    const { model, chat } = await start([...pages(3, 1_000), 'Read.']);
    await chat.send(says('Read'));

    expect(restarts(model.requests)).toBe(0);
    expect(Object.values(resultsIn(model.requests[3])).map(String)).toEqual([
      expect.stringMatching(/^Page 1\. x+$/),
      expect.stringMatching(/^Page 2\. x+$/),
      expect.stringMatching(/^Page 3\. x+$/),
    ]);
  });
});

describe('one long tool output', () => {
  test('takes at most a quarter of the budget, and says so', async () => {
    const { model, chat } = await start([reads(1, 9_000), 'Long!'], { contextTokens: 4_000 });
    const run = await chat.send(says('Read'));
    const [output] = Object.values(resultsIn(model.requests[1])) as string[];

    expect(output?.length).toBeLessThan(4_200);
    expect(output).toContain('[The first 4000 of 9000 characters. The rest was left out.]');
    expect(run.of(ToolFinished)).toMatchObject([{ output: expect.stringMatching(/^.{9000}$/) }]);
    expect(chat.calls()).toMatchObject({ p1: { output: expect.stringMatching(/^.{9000}$/) } });
  });

  test('goes out whole when contextTokens is Infinity', async () => {
    const options = { contextTokens: Number.POSITIVE_INFINITY };
    const { model, chat } = await start([reads(1, 900_000), 'Long!'], options);
    await chat.send(says('Read'));

    expect(resultsIn(model.requests[1]).p1).toHaveLength(900_000);
  });
});

describe('a conversation that is over budget', () => {
  test('first loses old tool outputs, many at once, so that prompt caches last', async () => {
    const { model, chat } = await start([...pages(11, 1_500), 'Read.'], {
      contextTokens: 4_000,
      maxSteps: 60,
    });
    const run = await chat.send(says('Read'));

    expect(run.outcome.status).toBe('completed');
    // Nothing was summarized.
    expect(run.of(ConversationSummarized)).toEqual([]);
    for (const request of model.requests) expect(sizeOf(request)).toBeLessThanOrEqual(4_000);
    // The newest outputs are whole, and not every request starts anew.
    expect(resultsIn(model.requests[11]).p11).toMatch(/^Page 11\. x+$/);
    expect(resultsIn(model.requests[11]).p1).toMatch(/^Page 1\. x+\n\[The first 400 of 1500/);
    expect(restarts(model.requests)).toBe(1);
    // What was thought about them went with them; the model did not have to refuse it.
    expect(model.refused).toHaveLength(1);
    // For the page nothing was lost.
    expect(chat.calls().p1).toMatchObject({ output: expect.stringMatching(/^.{1500}$/) });
  });

  test('then has its older half replaced by a summary, in front of the messages that stay', async () => {
    const summaryModel = summaries('Page 1 is about whales.');
    const { model, usage, chat } = await start(
      [
        'Hello.',
        reads(1, 3_000),
        reads(2, 3_000),
        reads(3, 3_000),
        reads(4, 3_000),
        'Read.',
        'Yes.',
      ],
      { contextTokens: 3_200, summaryModel },
    );
    await chat.send(says('I am Ann'));
    const run = await chat.send(says('Read four pages'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Read.' }]);
    expect(summaryModel.requests).toHaveLength(1);
    expect(run.of(ConversationSummarized)).toEqual([{}]);
    const [transcript] = summaryModel.requests[0]?.messages ?? [];
    expect(transcript?.content).toContain('{"user":"I am Ann"}');
    expect(transcript?.content).toContain(
      '{"tool":"read","input":{"page":1,"length":3000},"output":"Page 1.',
    );

    const last = model.requests[5];
    // Users can bring almost anything into a summary, so the system prompt is no place for it.
    expect(last?.system).toBe('Be kind.');
    expect(last?.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: expect.stringMatching(/summary.*\n\nPage 1 is about whales\.$/s) },
        { type: 'text', text: 'Read four pages' },
      ],
    });
    expect(resultsIn(last)).not.toHaveProperty('p1');
    expect(resultsIn(last).p4).toMatch(/^Page 4\./);
    // Six answers and what the summary cost.
    expect(usage).toHaveLength(7);
    // The page still shows it all, and the next turn starts from the summary.
    expect(chat.messages()[0]).toMatchObject({ parts: [{ text: 'I am Ann' }] });
    expect(Object.keys(chat.calls())).toEqual(['p1', 'p2', 'p3', 'p4']);
    await chat.send(says('Sure?'));
    expect(summaryModel.requests).toHaveLength(1);
    expect(beginningOf(model.requests[6])).toBe(beginningOf(last));
  });

  test('is written by a model that a function picks, once per turn', async () => {
    const Models = DependencyLayer.of({ name: 'Models' }).define<{ small: ChatModel }>();
    const small = summaries('Page 1 is about whales.', 'Now it is about sharks.');
    const picked: string[] = [];
    const model = strictModel(['Hello.', ...pages(9, 3_000), 'Read.', 'Bye.']);
    const agent = LoopAgent.of('support', {
      model,
      tools: [read],
      dependsOn: [Models],
      contextTokens: 3_200,
      retry: false,
      summaryModel: async ({ layers, runId }) => {
        picked.push(runId);
        return layers.Models.small;
      },
    });
    const network = LoopAgent.network(agent);
    const chat = await open(network, { Models: Models.make({ small }) });
    const runs = [
      await chat.send(says('Hi')),
      await chat.send(says('Read nine pages')),
      await chat.send(says('Bye')),
    ];

    expect(runs.map((run) => run.of(AssistantMessage)[0]?.text)).toEqual([
      'Hello.',
      'Read.',
      'Bye.',
    ]);
    expect(small.requests.length).toBeGreaterThan(1);
    expect(picked).toHaveLength(3);
    expect(new Set(picked).size).toBe(3);
  });

  test('goes by what the provider counted', async () => {
    const summaryModel = summaries('They said hello.');
    const { model, chat } = await start(
      [
        { text: 'Hello.', usage: { inputTokens: 500, outputTokens: 10 } },
        { text: 'Hello again.', usage: { inputTokens: 995, outputTokens: 10 } },
        'Bye.',
      ],
      { contextTokens: 1_000, summaryModel },
    );
    for (const text of ['Hi', 'Hi again', 'Bye']) await chat.send(says(text));

    expect(model.requests[1]?.messages).toHaveLength(3);
    expect(summaryModel.requests).toHaveLength(1);
    expect(model.requests[2]?.messages).toMatchObject([
      {
        role: 'user',
        content: [{ text: expect.stringContaining('They said hello.') }, { text: 'Hi again' }],
      },
      { role: 'assistant' },
      { role: 'user', content: 'Bye' },
    ]);
  });

  test('is summarized again and again in a very long turn, by the model itself by default', async () => {
    const reading = strictModel([...pages(60, 1_000), 'All read.']);
    const writing = strictModel(Array.from({ length: 60 }, (_, n) => `Part ${n} was read.`));
    const model: ChatModel = {
      id: 'scripted',
      stream: (request, options) =>
        (request.system?.startsWith('You summarize') ? writing : reading).stream(request, options),
    };
    const agent = LoopAgent.of('support', {
      model,
      tools: [read],
      contextTokens: 3_000,
      maxSteps: 70,
    });
    const chat = await open(LoopAgent.network(agent));
    const run = await chat.send(says('Read it all'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'All read.' }]);
    expect(run.of(AssistantStep)).toHaveLength(60);
    for (const request of [...reading.requests, ...writing.requests]) {
      expect(sizeOf(request)).toBeLessThan(3_300);
    }
    for (const request of reading.requests) expect(beginningOf(request)).toContain('Read it all');
    expect(writing.requests.length).toBeGreaterThan(3);
    // Some requests begin anew, and the model refuses at most those, once.
    expect(restarts(reading.requests)).toBeLessThan(25);
    expect(reading.refused.length).toBeLessThanOrEqual(restarts(reading.requests));
    expect(Object.keys(chat.calls())).toHaveLength(60);
  });

  test('does without the old part when no summary can be written, and tries again', async () => {
    const onRetry = vi.fn();
    const summaryModel = summaries(
      { error: Object.assign(new Error('down'), { status: 500 }) },
      { error: new Error('down') },
      '',
      'It is about whales.',
      'It is all about whales.',
    );
    const { model, chat } = await start([...pages(6, 3_000), 'Read.'], {
      contextTokens: 3_200,
      summaryModel,
      retry: { attempts: 2, delay: 0, onRetry },
    });
    const run = await chat.send(says('Read'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Read.' }]);
    const retried = onRetry.mock.calls.map(([{ error }]) => error.message);
    expect(retried.filter((message) => message === 'down')).toHaveLength(1);
    // The model that writes the summaries counts too.
    expect(run.of(ModelRetried)).toHaveLength(retried.length);
    // Two tries came to nothing. The third took two requests, because there was much to read.
    expect(run.of(ConversationSummarized)).toEqual([{}]);
    const beginnings = model.requests.map(beginningOf);
    expect(beginnings.filter((beginning) => beginning.includes('was left out'))).toHaveLength(2);
    expect(beginnings[beginnings.length - 1]).toContain('It is all about whales.');
    expect(beginnings[beginnings.length - 1]).not.toContain('was left out');
    for (const request of model.requests) expect(sizeOf(request)).toBeLessThan(3_400);
  });

  test('keeps a document that is larger than the budget as long as the turn is about it', async () => {
    /** Counts like a provider: far more than its bytes say. */
    const requests: ModelRequest[] = [];
    const answers: ScriptedTurn[] = [...pages(3, 100), 'It fits.', 'You are welcome.'];
    const model: ChatModel = {
      id: 'scripted',
      stream: (request, options) => {
        requests.push(request);
        const hasFile = JSON.stringify(request.messages).includes('"type":"file"');
        const inputTokens = sizeOf(request) + (hasFile ? 100_000 : 0);
        const turn = answers[requests.length - 1] as Exclude<ScriptedTurn, string>;
        const usage = { inputTokens, outputTokens: 20 };
        return scriptedModel([
          typeof turn === 'string' ? { text: turn, usage } : { ...turn, usage },
        ]).stream(request, options);
      },
    };
    const summaryModel = summaries('They sent contract.pdf: it fits order 7.');
    const support = LoopAgent.of('support', {
      model,
      summaryModel,
      tools: [read],
      contextTokens: 50_000,
    });
    const chat = await open(LoopAgent.network(support));
    const file = { data: 'aGk=', mediaType: 'application/pdf', filename: 'contract.pdf' };
    await chat.send(UserMessage.make({ text: 'Does it fit my order?', files: [file] }));

    expect(requests).toHaveLength(4);
    for (const { messages } of requests) {
      expect(messages[0]?.content).toContainEqual({ type: 'file', ...file });
    }
    expect(summaryModel.requests).toHaveLength(0);

    await chat.send(says('Thank you'));
    expect(beginningOf(requests[4])).toContain('it fits order 7');
    expect(JSON.stringify(requests[4])).not.toContain('"type":"file"');
  });

  test('is not summarized on every message because of a system prompt that is over it', async () => {
    const summaryModel = summaries(...Array.from({ length: 20 }, () => 'They asked much.'));
    const { model, chat } = await start(
      Array.from({ length: 20 }, () => 'Fine.'),
      { system: 'Be kind. '.repeat(1_000), contextTokens: 2_000, summaryModel },
    );
    for (let n = 1; n <= 20; n++) {
      const run = await chat.send(says(`Question ${n}`));
      expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Fine.' }]);
    }

    expect(summaryModel.requests.length).toBeLessThan(5);
    expect(model.requests).toHaveLength(20);
  });

  test('fails a run at a tool when another one has to summarize its turn meanwhile', async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = Tool.of({ name: 'slow', description: 'Waits' })
      .input(S.Struct({}))
      .output(S.String)
      .define(async () => {
        await released;
        return 'at last';
      });
    const calls = [1, 2].map((page) => ({ toolName: 'read', input: { page, length: 2_000 } }));
    const agent = LoopAgent.of('support', {
      model: strictModel([{ toolCalls: [...calls, { toolName: 'slow' }] }, 'Second.', 'Third.']),
      tools: [read, slow],
      contextTokens: 2_000,
      summaryModel: summaries('They read.'),
    });
    const chat = await open(LoopAgent.network(agent, { whenBusy: 'parallel' }));
    const first = chat.start(says('Read'));
    await vi.waitFor(() => expect(Object.keys(chat.calls())).toHaveLength(3));
    await vi.waitFor(() =>
      expect(chat.messages()[1]?.parts.filter((part) => 'output' in part)).toHaveLength(2),
    );
    const second = await chat.send(says('x'.repeat(6_000)));
    release();

    expect(second.of(AssistantMessage)).toMatchObject([{ text: 'Second.' }]);
    expect((await first.ended).outcome).toMatchObject({
      status: 'failed',
      error: { message: expect.stringContaining('had to summarize the conversation') },
    });
    expect((await chat.send(says('And?'))).of(AssistantMessage)).toMatchObject([
      { text: 'Third.' },
    ]);
  });

  test('is sent as it is when there is nothing to leave out', async () => {
    const summaryModel = summaries();
    const { model, chat } = await start(['That was long.'], { contextTokens: 100, summaryModel });
    const run = await chat.send(says('x'.repeat(4_000)));

    expect(run.outcome.status).toBe('completed');
    expect(model.requests[0]?.messages[0]?.content).toHaveLength(4_000);
    expect(summaryModel.requests).toHaveLength(0);
  });

  test('a run that is cancelled while the summary is written ends', async () => {
    const summaryModel = summaries({ waitFor: new Promise(() => {}), text: 'Never.' }, 'Whales.');
    const { chat } = await start([...pages(4, 3_000), 'Read.'], {
      contextTokens: 3_200,
      summaryModel,
    });
    const run = chat.start(says('Read'));
    await vi.waitFor(() => expect(summaryModel.requests).toHaveLength(1));
    await run.cancel();

    expect((await run.ended).outcome.status).toBe('cancelled');
    expect((await chat.send(says('Go on'))).outcome.status).toBe('completed');
  });

  test('loses its older half on the way to an approval, and the approved call still runs', async () => {
    const ask = Tool.of({ name: 'ask', description: 'Asks first' })
      .input(S.Struct({}))
      .output(S.String)
      .needsApproval()
      .define(() => 'allowed');
    const model = strictModel([
      ...pages(3, 3_000),
      { toolCalls: [{ toolName: 'ask', toolCallId: 'ask' }] },
      ...pages(3, 3_000, 4),
      'Done.',
    ]);
    const agent = LoopAgent.of('support', {
      model,
      tools: [read, ask],
      contextTokens: 3_200,
      summaryModel: summaries('One.', 'Two.', 'Three.'),
    });
    const chat = await open(LoopAgent.network(agent));
    await chat.send(says('Read'));
    const run = await chat.send(
      ApprovalDecided.make({ toolCallId: chat.idOf('ask'), approved: true }),
    );

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Done.' }]);
    expect(chat.calls().ask).toMatchObject({ state: 'done', output: 'allowed' });
  });
});
