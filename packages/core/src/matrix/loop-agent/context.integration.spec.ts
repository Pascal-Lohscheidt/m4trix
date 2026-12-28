import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type ScriptedTurn, scriptedModel } from '../../testing/scripted-model.js';
import {
  ApprovalDecided,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { approxTokenCount } from '../context/view.js';
import type { ModelRequest } from '../model/chat-model.js';
import { Tool } from '../tool.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import type { UsageReport } from '../usage.js';
import { LoopAgent } from './loop-agent.js';
import { chats } from './open-chat.spec-helper.js';
import type { LoopAgentOptions } from './options.js';
import { lastMessageOf, resultsIn, strictModel } from './strict-model.spec-helper.js';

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
    for (const request of model.requests) expect(sizeOf(request)).toBeLessThanOrEqual(4_000);
    // The newest outputs are whole, and not every request starts anew.
    expect(resultsIn(model.requests[11]).p11).toMatch(/^Page 11\. x+$/);
    expect(resultsIn(model.requests[11]).p1).toMatch(/^Page 1\. x+\n\[The first 400 of 1500/);
    expect(restarts(model.requests)).toBe(1);
    expect(model.lostThoughts.filter((lost) => lost > 0)).toHaveLength(3);
    // For the page nothing was lost.
    expect(chat.calls().p1).toMatchObject({ output: expect.stringMatching(/^.{1500}$/) });
  });

  test('then has its older half replaced by a summary, which goes into the system prompt', async () => {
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
    const [transcript] = summaryModel.requests[0]?.messages ?? [];
    expect(transcript?.content).toContain('[User]\nI am Ann');
    expect(transcript?.content).toContain('[Tool read({"page":1,"length":3000})]\nPage 1.');

    const last = model.requests[5];
    expect(last?.system).toBe(
      'Be kind.\n\nSummary of the conversation before the messages you see:\nPage 1 is about whales.',
    );
    expect(last?.messages[0]).toEqual({ role: 'user', content: 'Read four pages' });
    expect(resultsIn(last)).not.toHaveProperty('p1');
    expect(resultsIn(last).p4).toMatch(/^Page 4\./);
    // Six answers and what the summary cost.
    expect(usage).toHaveLength(7);
    // The page still shows it all, and the next turn starts from the summary.
    expect(chat.messages()[0]).toMatchObject({ parts: [{ text: 'I am Ann' }] });
    expect(Object.keys(chat.calls())).toEqual(['p1', 'p2', 'p3', 'p4']);
    await chat.send(says('Sure?'));
    expect(summaryModel.requests).toHaveLength(1);
    expect(model.requests[6]?.system).toBe(last?.system);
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
    expect(model.requests[2]?.system).toContain('They said hello.');
    expect(lastMessageOf(model.requests[2])).toEqual({ role: 'user', content: 'Bye' });
  });

  test('is summarized again and again in a very long turn, by the model itself by default', async () => {
    const turns: ScriptedTurn[] = [];
    for (let page = 1; page <= 60; page++) turns.push(reads(page, 1_000));
    const requests: ModelRequest[] = [];
    let page = 0;
    const answers = {
      id: 'scripted',
      stream: (request: ModelRequest, options?: object) => {
        const isSummary = request.system?.startsWith('You summarize') ?? false;
        const turn = isSummary ? `Read up to ${page}.` : (turns[page++] ?? 'All read.');
        requests.push(request);
        return strictModel([turn]).stream(request, options);
      },
    };
    const agent = LoopAgent.of('support', {
      model: answers,
      tools: [read],
      contextTokens: 3_000,
      maxSteps: 70,
    });
    const chat = await open(LoopAgent.network(agent));
    const run = await chat.send(says('Read it all'));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'All read.' }]);
    expect(run.of(AssistantStep)).toHaveLength(60);
    const asked = requests.filter(({ system }) => !system?.startsWith('You summarize'));
    for (const request of requests) expect(sizeOf(request)).toBeLessThan(3_300);
    for (const { messages } of asked) {
      expect(messages[0]).toEqual({ role: 'user', content: 'Read it all' });
    }
    expect(requests.length - asked.length).toBeGreaterThan(3);
    expect(restarts(asked)).toBeLessThan(25);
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
    expect(onRetry).toHaveBeenCalledTimes(1);
    const systems = model.requests.map(({ system }) => system);
    const without = systems.filter((system) => system?.includes('was left out'));
    expect(without.length).toBe(2);
    expect(systems[systems.length - 1]).toContain('It is all about whales.');
    expect(systems[systems.length - 1]).not.toContain('was left out');
    for (const request of model.requests) expect(sizeOf(request)).toBeLessThan(3_400);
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
    const run = await chat.send(ApprovalDecided.make({ toolCallId: 'ask', approved: true }));

    expect(run.of(AssistantMessage)).toMatchObject([{ text: 'Done.' }]);
    expect(chat.calls().ask).toMatchObject({ state: 'done', output: 'allowed' });
  });
});
