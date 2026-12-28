// @vitest-environment node
/**
 * Real servers that are really killed (`SIGKILL`) while they work on a turn, each at a point that it
 * reports, and a page that is connected to them over HTTP. The next server starts as the one before it
 * dies, and finds the turn in the store that they share.
 */
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { killScripts, type Script, startScript } from '../../script.spec-helper.js';
import { sseEventId } from '../agent-network/event-position.js';
import type {
  AgentNetworkStore,
  StoredEvent,
} from '../agent-network/stores/agent-network-store.js';
import { unique } from '../agent-network/stores/contract-fixtures.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { createPostgresStore } from '../agent-network/stores/postgres-store.js';
import { serveStore } from '../agent-network/stores/remote-store.spec-helper.js';
import { applyChatEvent } from '../chat/apply-chat-event.js';
import type { ChatMessage, ChatToolPart } from '../chat/chat-message.js';
import { createChat } from '../chat/create-chat.js';
import { TaskFinished } from '../chat/events.js';
import { ChatEventName, RUN_QUEUED, RUN_RECOVERED } from '../chat/event-names.js';
import {
  type FollowedEvent,
  type FollowRunOptions,
  followRun,
  isCutOff,
} from '../chat/follow-run.js';
import { approvalDecided, userMessage } from '../chat/page-events.js';
import { nobodyKnows } from './tool-results.js';

const UNKNOWN = nobodyKnows().output as string;

/** Where a server can be told to stand still, and to say so, in the order of the chat. */
const points = [
  'the model has been asked',
  'the model is speaking',
  'the step is stored',
  'an agent has been asked by a tool',
  'the answer of that agent is stored, but not that it is done',
  'the payment is made, but not noted',
  'the payment is noted',
  'the run of a sub-agent is open',
  'the question to the user is stored',
  'the approved call is at work',
  'the last answer is on its way',
  'the turn is over, but nobody has heard of it',
] as const;
const inBackground = 'a task in the background is at work';
type Point = (typeof points)[number] | typeof inBackground;

/** A book shop, on a port of its own. `store`: the code that connects it to the store. */
const shop = (store: string, standsStillAt: Point | undefined) => `
  import { writeSync } from 'node:fs';
  import { createServer } from 'node:http';
  import { Readable } from 'node:stream';
  import { Schema as S } from 'effect';
  import {
    Agent, AgentNetwork, AgentNetworkEvent, ApprovalRequested, AssistantMessage, chatEndpoint,
    LoopAgent, subAgentTool, Tool,
  } from './index.js';
  import { scriptedModel } from './testing/index.js';
  ${store}

  const isAt = (point) => {
    if (point !== ${JSON.stringify(standsStillAt ?? null)}) return false;
    writeSync(1, \`at \${point}\\n\`);
    return true;
  };
  /** All of the process stands still there: however late it is killed, it does nothing else. */
  const reach = (point) => {
    if (isAt(point)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };

  // Of what it stores, some points are right after a call, and some right before one.
  const { append, runs: { note, close } } = store;
  store.append = async (key, event, ...rest) => {
    await append.call(store, key, event, ...rest);
    if (event.name === 'chat.assistant-step') reach('the step is stored');
    if (event.name === 'chat.approval-requested') reach('the question to the user is stored');
  };
  store.runs.note = async (run, id, value) => {
    const [kind, agentId] = JSON.parse(id);
    if (kind === 'handled' && agentId === 'stock') {
      reach('the answer of that agent is stored, but not that it is done');
    }
    if (kind === 'once') reach('the payment is made, but not noted');
    const noted = await note.call(store.runs, run, id, value);
    if (kind === 'once') console.log('noted');
    if (kind === 'once') reach('the payment is noted');
    return noted;
  };
  store.runs.close = async (run, end) => {
    const messages = await close.call(store.runs, run, end);
    if (isDone) reach('the turn is over, but nobody has heard of it');
    return messages;
  };

  /** A model that is at \`asked\` before it answers. At \`said()\` it goes on and on, in small pieces. */
  const speaking = (script, asked, said) => {
    const model = scriptedModel(script);
    return { id: 'speaking', async *stream(...request) {
      reach(asked);
      for await (const part of model.stream(...request)) {
        yield part;
        if (part.type !== 'text-delta' || !isAt(said?.())) continue;
        while (true) {
          yield part;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    } };
  };

  const StockAsked = AgentNetworkEvent.of('stock-asked', S.Struct({ book: S.String }));
  const StockTold = AgentNetworkEvent.of('stock-told', S.Struct({ left: S.Number }));
  const stock = Agent.of('stock').listensTo([StockAsked]).emits([StockTold])
    .logic(async ({ emit }) => {
      reach('an agent has been asked by a tool');
      emit(StockTold.make({ left: 3 }));
    });
  const lookUp = Tool.of({ name: 'look_up', description: 'How many are left' })
    .input(S.Struct({ book: S.String }))
    .emits([StockAsked])
    .define(async ({ input, ask }) => (await ask(StockAsked.make(input), StockTold)).left);

  const pay = Tool.of({ name: 'pay', description: 'Pays' })
    .input(S.Struct({ amount: S.Number }))
    .define(({ input, once }) => once('pay', async ({ idempotencyKey }) => {
      console.log('paid ' + input.amount + ' ' + idempotencyKey);
      return 'paid ' + input.amount;
    }));

  const reader = subAgentTool('reader', {
    description: 'Reads books',
    model: speaking(() => 'A good one.', 'the run of a sub-agent is open'),
  });

  const search = subAgentTool('search', {
    description: 'Searches the shelves',
    model: speaking(() => 'On shelf 7.', '${inBackground}'),
    background: true,
  });

  const refund = Tool.of({ name: 'refund', description: 'Gives money back' })
    .input(S.Struct({ amount: S.Number }))
    .needsApproval()
    .define(async ({ input }) => {
      console.log('refunded ' + input.amount);
      reach('the approved call is at work');
      return 'refunded ' + input.amount;
    });

  const calls = [
    ['look_up', { book: 'Dune' }],
    ['pay', { amount: 20 }],
    ['reader', { task: 'Read Dune' }],
    ['refund', { amount: 5 }],
  ];
  let isDone = false;
  const answers = ({ messages }) => {
    const said = JSON.stringify(messages);
    if (said.includes('Search')) {
      if (said.includes('On shelf 7.')) return 'It is on shelf 7.';
      if (messages.length > 1) return 'I have somebody look.';
      return { toolCalls: [{ toolName: 'search', input: { task: 'Dune' } }] };
    }
    const [toolName, input] = calls[messages.filter(({ role }) => role === 'tool').length] ?? [];
    isDone = !toolName;
    if (isDone) return { text: ['That is ', 'all.'] };
    // As with a real model, no two answers are quite the same.
    const toolCallId = toolName + '-' + crypto.randomUUID();
    return { text: ['Now ', 'this.'], toolCalls: [{ toolCallId, toolName, input }] };
  };
  const clerk = LoopAgent.of('clerk', {
    model: speaking(answers, 'the model has been asked', () =>
      isDone ? 'the last answer is on its way' : 'the model is speaking'),
    tools: [lookUp, pay, reader, search, refund],
  });

  const network = AgentNetwork.setup(({ mainChannel, proxy, registerAgent, endsOn }) => {
    mainChannel.proxy(proxy.sse());
    registerAgent(clerk).subscribe(mainChannel).publishTo(mainChannel);
    registerAgent(stock).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(AssistantMessage);
    endsOn(ApprovalRequested);
  }, { store, name: 'shop', lease: '1 second' });
  const chat = chatEndpoint(await network.start({ recovery: { maxAttempts: 99 } }));
  createServer(async (req, res) => {
    const body = await new Response(Readable.toWeb(req)).text();
    const { method, headers } = req;
    const url = new URL(req.url, 'http://shop');
    const answer = await chat.fetch(new Request(url, { method, headers, ...(body && { body }) }));
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    Readable.fromWeb(answer.body).pipe(res);
  }).listen(0, '127.0.0.1', function () {
    console.log('port ' + this.address().port);
  });
`;

type Shared = {
  readonly store: AgentNetworkStore;
  /** The code with which a server gets the same one: a module that has a `store`. */
  readonly connect: string;
  readonly close: () => Promise<unknown>;
};

const url = process.env.TEST_POSTGRES_URL;
const kinds: ReadonlyArray<readonly [string, () => Promise<Shared>]> = [
  [
    'in memory',
    async () => {
      const store = createInMemoryNetworkStore({ durable: true });
      if (!store.runs) throw new Error('the in-memory store has a ledger');
      const { port, close } = await serveStore({ ...store, runs: store.runs });
      const connect = `
        import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';
        const store = connectStore(${port});`;
      return { store, connect, close };
    },
  ],
  ...(url
    ? [
        [
          'in Postgres',
          async () => {
            const schema = unique('killed').replace(/-/g, '_');
            const sql = postgres(url, { max: 2, onnotice: () => {} });
            const store = createPostgresStore({
              schema,
              query: async (text, params) => ({ rows: await sql.unsafe(text, params as never[]) }),
            });
            await store.setup();
            const connect = `
              import postgres from 'postgres';
              import { createPostgresStore } from './index.js';
              const sql = postgres(process.env.TEST_POSTGRES_URL, { max: 5, onnotice: () => {} });
              const store = createPostgresStore({
                schema: '${schema}',
                query: async (text, params) => ({ rows: await sql.unsafe(text, params) }),
              });`;
            const close = async () => {
              await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
              await sql.end();
            };
            return { store, connect, close };
          },
        ] as const,
      ]
    : []),
];

type Call = { readonly toolName?: string };
/** An event of the log, without what is different each time. */
const lineOf = ({ name, payload }: Pick<StoredEvent, 'name' | 'payload'>): string => {
  const { text, calls, message, toolName, output, approved } = payload as {
    readonly [field in 'text' | 'toolName' | 'output' | 'approved']?: unknown;
  } & {
    readonly calls?: readonly Call[];
    readonly message?: { readonly content: readonly Call[] };
  };
  const called = [...(calls ?? []), ...(message?.content ?? [])].map((call) => call.toolName);
  return [name, text, ...called, toolName, output, approved]
    .filter((part) => part !== undefined)
    .join(' ');
};
/** The whole chat, when nobody dies, and what came of the refund. */
const wholeLog = (refund: string): string[] => [
  'chat.user-message Dune, please',
  'chat.assistant-step look_up',
  'chat.tool-started look_up',
  'stock-asked',
  'stock-told',
  'chat.tool-finished look_up 3',
  'chat.assistant-step pay',
  'chat.tool-started pay',
  'chat.tool-finished pay paid 20',
  'chat.assistant-step reader',
  'chat.tool-started reader',
  'm4trix:child.started',
  'm4trix:child.ended',
  'chat.tool-finished reader A good one.',
  'chat.assistant-step refund',
  'chat.approval-requested refund',
  'm4trix:run.completed',
  'chat.approval-decided true',
  'chat.tool-started refund',
  `chat.tool-finished refund ${refund}`,
  'chat.assistant-message That is all.',
  'm4trix:run.completed',
];

/** Of what a page is told, only this is not in the log: there is nothing to go on after it. */
const isStored = ({ name }: { readonly name: string }): boolean =>
  name !== ChatEventName.textDelta && name !== RUN_QUEUED;
const isTakeOver = ({ name }: { readonly name: string }): boolean => name === RUN_RECOVERED;

const isPayment = (line: string): boolean => line.startsWith('paid');
const isRefund = (line: string): boolean => line.startsWith('refunded');

const isHalf = ({ parts }: ChatMessage): boolean =>
  parts.some((part) => part.type === 'text' && part.streaming);

/** Where the page has read half a sentence when the server dies. */
const inWords: readonly Point[] = ['the model is speaking', 'the last answer is on its way'];
/** Where the server had no more to do than to end the run, or to say that it has ended. */
const allSaid: readonly Point[] = [
  'the question to the user is stored',
  'the turn is over, but nobody has heard of it',
];
const patient = { timeout: 30_000, interval: 10 };

describe.each(kinds)('a turn whose server is killed, with a store %s', (_, open) => {
  let shared: Shared;
  beforeAll(async () => {
    shared = await open();
  }, 60_000);
  afterAll(() => shared.close());
  const closing: Array<() => void> = [];
  afterEach(() => {
    for (const close of closing.splice(0)) close();
    killScripts();
  });

  /** A chat with one server after the other: each stands still at the next of `points`, and dies. */
  const openChat = (points: readonly Point[] = []) => {
    const contextId = unique('chat');
    const path = `/api/chat?chat=${contextId}`;
    const scripts: Script[] = [];
    const serve = async (standsStillAt?: Point) => {
      const script = await startScript(shop(shared.connect, standsStillAt));
      scripts.push(script);
      await expect.poll(script.output, patient).toMatch(/^port \d+$/m);
      return { script, port: /^port (\d+)$/m.exec(script.output())?.[1] };
    };
    let server = serve(points[0]);
    const replace = async (standsStillAt?: Point): Promise<void> => {
      const { script } = await server;
      // First of all, so that a page that loses the one which dies waits for the next one.
      server = serve(standsStillAt);
      script.child.kill('SIGKILL');
      expect(await script.exited).toBe(null);
    };
    const request = async (url: string, init?: RequestInit): Promise<Response> => {
      const { script, port } = await server;
      if (script.child.exitCode !== null) throw new Error(`It ended by itself: ${script.output()}`);
      return fetch(`http://127.0.0.1:${port}${url}`, init);
    };

    // Another window, which shows whatever goes on in the chat.
    const window = createChat({ url: path, follow: true, fetch: request as typeof fetch });
    const errors = new Set<string | undefined>();
    const look = (): void => {
      const { error } = window.getSnapshot();
      errors.add(error?.failure?.kind ?? error?.message);
    };
    closing.push(window.subscribe(look));

    const seen: FollowedEvent[] = [];
    let page: ReadonlyArray<ChatMessage> = [];
    const allDead = (async () => {
      for (const [n, point] of points.entries()) {
        const { script } = await server;
        await expect.poll(script.output, patient).toContain(`at ${point}`);
        if (inWords.includes(point)) {
          await expect.poll(() => page.some(isHalf), patient).toBe(true);
        }
        await replace(points[n + 1]);
      }
    })();
    return {
      /** Resolves when there was a server that died at each of the points. */
      allDead,
      replace,
      /** Sends it as a page does, and reads up to the end of the run, whichever server has it. */
      send: async (start: unknown): Promise<void> => {
        let from: Pick<FollowRunOptions, 'start' | 'lastEventId'> | undefined = { start };
        while (from) {
          const options: FollowRunOptions = { ...from, fetch: request as typeof fetch };
          from = undefined;
          for await (const event of followRun(path, options)) {
            // For a page nobody has the run until the next server takes it: so it asks again.
            if (isCutOff(event)) {
              from = { lastEventId: event.lastEventId as string };
              break;
            }
            seen.push(event);
            page = applyChatEvent(page, event as never);
            if (isTakeOver(event)) expect(page.some(isHalf)).toBe(false);
          }
        }
      },
      /** What the page shows, from the events that it was told of. */
      page: () => page,
      window: () => window.getSnapshot(),
      /** What it said of runs that did not end well: `undefined` most of the time. */
      errors: () => [...errors],
      toldOf: () => seen.filter(isStored).map(({ lastEventId }) => lastEventId),
      /** What another page shows, which is opened now. */
      reload: async (): Promise<unknown> => (await (await request(path)).json()).messages,
      log: async () =>
        (await shared.store.readContext({ namespace: 'anonymous', contextId })).events,
      /** What all servers have written, one after the other. */
      lines: (): string[] => scripts.flatMap(({ output }) => output().trim().split('\n')),
    };
  };

  const refundOf = ({ page }: ReturnType<typeof openChat>): ChatToolPart =>
    page()[1]?.parts.find(
      (part): part is ChatToolPart => part.type === 'tool-call' && part.toolName === 'refund',
    ) as ChatToolPart;

  /** Everything is there once, in the log and on the page, however often the server has died. */
  const expectWhole = async (chat: ReturnType<typeof openChat>, refund = 'refunded 5') => {
    const log = await chat.log();
    expect(log.filter((event) => !isTakeOver(event)).map(lineOf)).toEqual(wholeLog(refund));
    expect(chat.toldOf()).toEqual(log.map(({ meta }) => sseEventId(meta)));
    expect(await chat.reload()).toEqual(chat.page());
    await expect.poll(chat.window, patient).toEqual({ messages: chat.page(), status: 'ready' });
    // It says so when the next server takes its time, and shows the turn again when that has it.
    expect([undefined, 'run-unavailable']).toEqual(expect.arrayContaining(chat.errors()));
    expect(chat.page()).toMatchObject([{ role: 'user' }, { role: 'assistant', status: 'done' }]);
    const state = refund === UNKNOWN ? 'failed' : 'done';
    expect(refundOf(chat)).toMatchObject({ state, approved: true, output: refund });
    const lines = chat.lines();
    const all = lines.join('\n');
    expect(lines.filter(isRefund), all).toEqual(['refunded 5']);
    // The bank may get the same key again, and knows by that that it has done this one.
    expect(new Set(lines.filter(isPayment)).size, all).toBe(1);
    expect(lines.slice(lines.indexOf('noted')).filter(isPayment), all).toEqual([]);
    return log.filter(isTakeOver).length;
  };
  /** The turn up to its question, and what comes of it once the user has allowed the refund. */
  const wholeChat = async (chat: ReturnType<typeof openChat>): Promise<void> => {
    const talk = async () => {
      await chat.send(userMessage('Dune, please'));
      await chat.send(approvalDecided(refundOf(chat).toolCallId, true));
    };
    await Promise.all([talk(), chat.allDead]);
  };

  it('is what it is when nobody dies', async () => {
    const chat = openChat();
    await wholeChat(chat);
    expect(await expectWhole(chat)).toBe(0);
  }, 90_000);

  it.each(points)('goes on where that one was: %s', async (point) => {
    const chat = openChat([point]);
    await wholeChat(chat);

    // Nobody can know whether the refund was made, and so it is not made again.
    const isUnknown = point === 'the approved call is at work';
    const takeOvers = await expectWhole(chat, isUnknown ? UNKNOWN : undefined);
    // Where all was said, there was nothing to go on with.
    if (allSaid.includes(point)) expect(takeOvers).toBe(0);
    else expect(takeOvers).toBeGreaterThan(0);
  }, 90_000);

  it('goes on however many die, one after the other', async () => {
    const chat = openChat(points);
    await wholeChat(chat);

    expect(await expectWhole(chat, UNKNOWN)).toBeGreaterThanOrEqual(points.length - allSaid.length);
  }, 180_000);

  it('goes on with a task in the background, and a window hears what came of it', async () => {
    const chat = openChat([inBackground]);
    await Promise.all([chat.send(userMessage('Search Dune')), chat.allDead]);
    // The agent may be told in a run that nobody has asked for.
    const lastPart = () => chat.window().messages.at(-1)?.parts.at(-1);
    await expect.poll(lastPart, patient).toMatchObject({ text: 'It is on shelf 7.' });
    await expect.poll(chat.window, patient).toMatchObject({ status: 'ready' });
    expect(chat.window()).toEqual({ messages: await chat.reload(), status: 'ready' });
    expect(chat.window().messages[1]?.parts[0]).toMatchObject({
      toolName: 'search',
      background: 'done',
      output: 'On shelf 7.',
    });
    const names = (await chat.log()).map(({ name }) => name);
    for (const name of ['m4trix:child.started', TaskFinished.name]) {
      expect(names.filter((it) => it === name)).toHaveLength(1);
    }
  }, 90_000);

  it('hears a decision when the one that asked is gone, and the first one counts', async () => {
    const chat = openChat();
    await chat.send(userMessage('Dune, please'));
    await chat.replace();
    const { toolCallId } = refundOf(chat);
    await chat.send(approvalDecided(toolCallId, true));
    expect(await expectWhole(chat)).toBe(0);

    await chat.replace();
    await chat.send(approvalDecided(toolCallId, false));
    expect(chat.lines().filter(isRefund)).toEqual(['refunded 5']);
    expect(refundOf(chat)).toMatchObject({ state: 'done', approved: true, output: 'refunded 5' });
  }, 90_000);
});
