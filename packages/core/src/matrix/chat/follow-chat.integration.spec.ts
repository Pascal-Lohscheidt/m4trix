// @vitest-environment node
/**
 * Pages that show what others do: those that follow the whole chat (`follow: true`), and those that
 * do so for as long as something goes on or waits.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type ModelScript, scriptedModel } from '../../testing/scripted-model.js';
import { onEachWrite } from '../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { subAgentTool } from '../loop-agent/sub-agent-tool.js';
import type { ChatEndpointOptions } from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import type { ChatSnapshot } from './create-chat.js';
import {
  completed,
  cutOff,
  durable,
  event,
  openAnswer,
  transient,
} from './sse-server.spec-helper.js';
import { answersOnCue, gate, refunds } from './support-chat.spec-helper.js';
import { answerLost, answers, lines, lostOnTheWay, testPages } from './test-page.spec-helper.js';

const open = testPages(afterEach);

// Node has no window: this is what `addEventListener` of a page does.
const target = new EventTarget();
let visibilityState = 'visible';
beforeEach(() => {
  visibilityState = 'visible';
  vi.stubGlobal('addEventListener', target.addEventListener.bind(target));
  vi.stubGlobal('document', {
    get visibilityState() {
      return visibilityState;
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const show = (state: 'visible' | 'hidden') => {
  visibilityState = state;
  target.dispatchEvent(new Event('visibilitychange'));
};

const sse = { headers: { 'content-type': 'text/event-stream' } };

const inShort = ({ messages }: ChatSnapshot) =>
  lines(messages).map((line, at) => {
    const message = messages[at];
    return message?.role === 'user' && message.isWaiting ? `${line} (waits)` : line;
  });

type Options = ChatEndpointOptions & { tools?: Parameters<typeof open>[2] };

async function serve(script: ModelScript, { tools, ...options }: Options = {}) {
  const server = await open(script, options, tools, 'support');
  const { line, app } = server;
  const openPage = (more: Parameters<typeof server.openPage>[0] = {}) => {
    const page = server.openPage(more);
    const snapshot = () => page.chat.getSnapshot();
    return {
      ...page,
      snapshot,
      shown: () => inShort(snapshot()),
      shows: (...expected: string[]) =>
        vi.waitFor(() => expect(inShort(snapshot())).toEqual(expected), 5_000),
      is: (status: string) => vi.waitFor(() => expect(snapshot().status).toBe(status), 5_000),
    };
  };
  /** The lines of the whole chat that were opened, by where they began. */
  const chatLines = () =>
    line.asked.filter(({ method, lastEventId }) => method === 'GET' && lastEventId !== null);
  return {
    ...server,
    openPage,
    chatLines,
    methods: () => line.asked.map(({ method }) => method),
    /** The server begins a run by itself. */
    begin: (text: string) =>
      app.start({ name: 'chat.user-message', payload: { text } }, { contextId: '42' }),
  };
}

/** Pages with a model that answers `re: …` once the test says so. */
async function onCue(options?: Options) {
  const { script, answer } = answersOnCue();
  return { ...(await serve(script, options)), answer, script };
}

describe('a page that follows the chat', () => {
  test('shows what others do as it happens, on one line', async () => {
    const { openPage, answer, begin, chatLines, methods } = await onCue();
    const [one, two] = [openPage(), openPage({ follow: true })];
    await Promise.all([one.is('ready'), two.is('ready')]);
    await vi.waitFor(() => expect(chatLines()).toHaveLength(1));

    await one.chat.send('First');
    await two.shows('user: First', 'assistant: re: First');
    expect(two.snapshot().status).toBe('running');
    answer('First');
    await Promise.all([one.is('ready'), two.is('ready')]);
    expect(two.snapshot().messages).toEqual(one.snapshot().messages);

    await begin('From a job');
    await two.untilSays('re: From a job');
    expect(two.snapshot().status).toBe('running');
    answer('From a job');
    await two.is('ready');
    expect(one.shown()).toHaveLength(2);
    // Two that load, one line, and what the first page has sent.
    expect(methods().sort()).toEqual(['GET', 'GET', 'GET', 'POST']);
  });

  test('sends without a stream of its own, and shows it at once', async () => {
    const { openPage, answer, chatLines, line } = await onCue();
    const { chat, is, shown, shows, snapshot } = openPage({ follow: true });
    await is('ready');
    const sent = chat.send('Hi');
    expect(shown()).toEqual(['user: Hi']);
    expect(snapshot().status).toBe('running');
    await sent;
    await shows('user: Hi', 'assistant: re: Hi');
    answer('Hi');
    await is('ready');
    await chat.send('Bye');
    answer('Bye');
    await shows('user: Hi', 'assistant: re: Hi', 'user: Bye', 'assistant: re: Bye');
    await is('ready');
    expect(chatLines()).toHaveLength(1);
    expect(line.starts()).toHaveLength(2);
    const ids = snapshot().messages.map(({ id }) => id);
    const later = openPage();
    await later.is('ready');
    expect(later.snapshot().messages.map(({ id }) => id)).toEqual(ids);
  });

  test('misses nothing between the load and the line, also in a chat without a message', async () => {
    const { openPage, answer, begin, line } = await onCue();
    line.next('GET', async (request, server) => {
      const loaded = await server(request);
      await begin('Early');
      return loaded;
    });
    const page = openPage({ follow: true });
    await page.untilSays('Early');
    answer('Early');
    await page.is('ready');
    expect(page.shown()).toEqual(['user: Early', 'assistant: re: Early']);
  });

  test('comes back to where it was when the line is lost', async () => {
    const { openPage, answer, begin, line } = await onCue();
    const page = openPage({ follow: true });
    await page.is('ready');
    await begin('One');
    await page.untilSays('re: One');
    line.down();
    answer('One');
    answer('Two');
    await begin('Two');
    line.up();
    const whole = ['user: One', 'assistant: re: One', 'user: Two', 'assistant: re: Two'];
    await page.shows(...whole);
    await page.is('ready');
    expect(page.history.some(({ error }) => error)).toBe(false);
  });

  test.each([
    ['an error of a proxy', answers(502)],
    ['a page of a proxy', async () => new Response('<h1>Back soon</h1>', { status: 200 })],
    ['nothing', lostOnTheWay],
  ])('goes on by itself when it got %s for longer than it waits', async (_name, trouble) => {
    vi.useFakeTimers();
    const { openPage, answer, begin, line } = await onCue();
    const page = openPage({ follow: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(page.snapshot().status).toBe('ready');
    const { server } = line;
    line.server = (request) => trouble(request, server);
    line.cut();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(page.snapshot().status).toBe('failed');
    begin('Meanwhile');
    answer('Meanwhile');
    await vi.advanceTimersByTimeAsync(100);
    line.server = server;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(page.snapshot().status).toBe('ready');
    expect(page.shown()).toEqual(['user: Meanwhile', 'assistant: re: Meanwhile']);
    answer('Later');
    begin('Later');
    await vi.advanceTimersByTimeAsync(100);
    expect(page.shown().slice(2)).toEqual(['user: Later', 'assistant: re: Later']);
  });

  test('does not ask over and over a server that says hello and hangs up', async () => {
    vi.useFakeTimers();
    const { openPage, line } = await onCue();
    const page = openPage({ follow: true });
    await vi.advanceTimersByTimeAsync(100);
    const { server } = line;
    const runs = { name: 'm4trix:chat.runs', payload: { running: [], waiting: [] } };
    const hello = `: here\n\nid: 42//\n\ndata: ${JSON.stringify({ ...runs, meta: { contextId: '42', runId: '' } })}\n\n`;
    line.server = async (request) =>
      request.headers.has('last-event-id')
        ? new Response(hello, { headers: { 'content-type': 'text/event-stream' } })
        : server(request);
    line.cut();
    line.asked.length = 0;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Less than one every five seconds.
    expect(line.asked.length).toBeLessThan(120);
    line.server = server;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.snapshot().status).toBe('ready');
    expect(line.count()).toBe(1);
  });

  test('does not ask over and over for a chat that is there, but has no line', async () => {
    vi.useFakeTimers();
    const { openPage, line } = await onCue();
    const { server } = line;
    line.server = async (request) =>
      request.headers.has('last-event-id')
        ? Response.json({ error: 'run_not_found' }, { status: 404 })
        : server(request);
    const page = openPage({ follow: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(page.snapshot()).toMatchObject({ status: 'failed', error: { status: 404 } });
    expect(line.asked.length).toBeLessThan(6);
  });

  test('a run that was lost and is there again goes on, and can be stopped', async () => {
    vi.useFakeTimers();
    const { openPage, line } = await onCue();
    const page = openPage({ follow: true });
    await vi.advanceTimersByTimeAsync(100);
    page.chat.send('Hi');
    await vi.advanceTimersByTimeAsync(100);
    const { server } = line;
    const [{ runId = '' } = {}] = page.snapshot().messages;
    // What a server says that cannot read its store.
    const failed = {
      name: 'm4trix:run.failed',
      payload: { error: { kind: 'stream-error', message: 'The store is gone' } },
      meta: { runId, contextId: '42' },
    };
    line.server = async (request) =>
      request.headers.has('last-event-id')
        ? new Response(`data: ${JSON.stringify(failed)}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          })
        : server(request);
    line.cut();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.snapshot()).toMatchObject({ status: 'failed', error: { kind: 'failed' } });
    line.server = server;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.snapshot().status).toBe('running');
    page.chat.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(page.snapshot().status).toBe('ready');
    expect(page.shown()).toEqual(['user: Hi', 'assistant: re: Hi (cancelled)']);
  });

  test('asks no more by itself when the server does not want it', async () => {
    vi.useFakeTimers();
    const { openPage, line } = await onCue();
    const page = openPage({ follow: true });
    await vi.advanceTimersByTimeAsync(100);
    const { server } = line;
    line.server = answers(401) as never;
    line.cut();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.snapshot()).toMatchObject({ status: 'failed', error: { status: 401 } });
    const { length } = line.asked;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(line.asked).toHaveLength(length);
    line.server = server;
    show('visible');
    await vi.advanceTimersByTimeAsync(100);
    expect(page.snapshot().status).toBe('ready');
  });

  test('shows a run that is lost with its server as failed, once', async () => {
    const { openPage, line, restart, script, chatLines, answer } = await onCue();
    const page = openPage({ follow: true });
    await page.is('ready');
    await page.chat.send('Hi');
    await page.untilSays('re: Hi');
    await restart(script, { isKilled: true });
    const { error } = await page.untilStatus('failed');
    expect(error).toMatchObject({ failure: { kind: 'run-unavailable' } });
    const failed = page.snapshot();
    // It follows on.
    const { length } = chatLines();
    line.cut();
    await vi.waitFor(() => expect(chatLines().length).toBeGreaterThan(length), 5_000);
    expect(page.snapshot()).toBe(failed);
    // The first server is only gone for the page, and the next run waits for it.
    answer('Hi');
    answer('Again');
    await page.chat.send('Again');
    await page.untilStatus('ready');
    expect(page.shown().slice(-2)).toEqual(['user: Again', 'assistant: re: Again']);
  });

  test('goes on with a run that a server takes after the page was told that nobody has it', async () => {
    const { openPage, line } = await onCue();
    const asked = { messages: [{ id: 'm', role: 'user', parts: [] }], after: '42/run-1/m' };
    const answer = openAnswer();
    answer.send(transient(cutOff('run-unavailable')));
    line.server = async ({ headers }) => {
      if (!headers.has('last-event-id'))
        return Response.json({ ...asked, lastEventId: '42/run-1/m' });
      // It asks a few times before it says so.
      const isLast = line.asked.length > 4;
      return isLast ? answer.response : new Response(transient(cutOff('run-unavailable')), sse);
    };
    const page = openPage({ follow: true });
    await page.untilStatus('failed');

    const recovered = event('m4trix:run.recovered', { attempt: 2 }, { contextId: '42' });
    answer.send(durable(recovered));
    await vi.waitFor(() => expect(page.chat.getSnapshot().status).toBe('failed'));
    const runs = { running: ['run-1'], waiting: [] };
    answer.send(transient(event('m4trix:chat.runs', runs, { runId: '', eventId: undefined })));
    await page.until(({ status, error }) => status === 'running' && !error);
    answer.send(durable({ ...completed, meta: { ...completed.meta, contextId: '42' } }));
    expect(await page.untilStatus('ready')).not.toHaveProperty('error');
  });

  test.each([
    true,
    false,
  ])('is ready when a run has taken what waited, with follow: %s', async (follow) => {
    const { openPage, line } = await onCue();
    const inChat = (name: string, payload: unknown, meta = {}) =>
      event(name, payload, { contextId: '42', eventId: undefined, ...meta });
    const runs = (running: string[]) =>
      transient(inChat('m4trix:chat.runs', { running, waiting: ['run-2'] }, { runId: '' }));
    const message = (text: string, id: string, runId: string) => {
      const parts = [{ type: 'text', text }];
      return { id, role: 'user', runId, parts };
    };
    const messages = [message('Hi', 'm1', 'run-1'), message('Next', 'm2', 'run-2')];
    const next = { name: 'chat.user-message', payload: { text: 'Next' } };
    const queued = { runId: 'run-2', causationId: 'm2' };
    // The process of the first run is gone, and the server does not have it yet.
    let answer = openAnswer();
    line.server = async ({ headers }) => {
      if (!headers.has('last-event-id')) {
        const at = '42/run-1/m1';
        const all = [messages[0], { ...messages[1], isWaiting: true }];
        return Response.json({ messages: all, after: at, lastEventId: at });
      }
      answer = openAnswer();
      answer.send(
        runs([]),
        transient(inChat('m4trix:run.queued', { position: 1, event: next }, queued)),
      );
      return answer.response;
    };
    const page = openPage({ follow });
    // It looks once more, as the server does not know of a run that the chat has.
    await vi.waitFor(() => expect(line.asked.length).toBe(4));
    await page.shows('user: Hi', 'user: Next (waits)');

    // Now it goes on with that, and says so. The other one waits as before.
    answer.send(durable(inChat('m4trix:run.recovered', { attempt: 2 }, { eventId: 'r' })));
    answer.send(runs(['run-1']));
    const taken = { eventId: 'm2', sentAs: 'run-2' };
    answer.send(durable(inChat(next.name, next.payload, taken)));
    await page.shows('user: Hi', 'user: Next');
    expect(page.snapshot().status).toBe('running');
    answer.send(durable(inChat(completed.name, completed.payload, { eventId: 'e' })));
    await page.is('ready');
  });

  test.each([
    [true, 'with what waits'],
    [true, 'without it'],
    [false, 'with what waits'],
    [false, 'without it'],
  ])('is ready when a run took a message while it was loaded, with follow: %s, %s', async (follow, how) => {
    const { openPage, line } = await onCue();
    const inChat = (name: string, payload: unknown, meta = {}) =>
      event(name, payload, { contextId: '42', eventId: undefined, ...meta });
    const text = { text: 'Hi' };
    const next = { name: 'chat.user-message', payload: text };
    const answer = openAnswer();
    line.server = async ({ headers }) => {
      // The chat has it in the run that took it,
      const at = '42/run-1/m2';
      const parts = [{ type: 'text', ...text }];
      const messages = [{ id: 'm2', role: 'user', runId: 'run-1', sentAs: 'run-2', parts }];
      return headers.has('last-event-id')
        ? answer.response
        : Response.json({ messages, after: at, lastEventId: at });
    };
    // but the server has yet to hear from its store that it was written there.
    answer.send(
      transient(
        inChat('m4trix:chat.runs', { running: ['run-1'], waiting: ['run-2'] }, { runId: '' }),
      ),
      transient(
        inChat(
          'm4trix:run.queued',
          { position: 1, ...(how === 'with what waits' && { event: next }) },
          { runId: 'run-2', causationId: 'm2' },
        ),
      ),
    );
    const page = openPage({ follow });
    await page.shows('user: Hi');
    expect(page.snapshot().status).toBe('running');
    answer.send(durable(inChat(completed.name, completed.payload, { eventId: 'e' })));
    await page.is('ready');
    await page.shows('user: Hi');
  });

  test('is ready when a message still waits on one server that another one has answered', async () => {
    const { openPage, line } = await onCue();
    const text = { text: 'Hi' };
    const parts = [{ type: 'text', ...text }];
    const reply = { runId: 'run-1', role: 'assistant', status: 'done' };
    const messages = [
      { id: 'm1', role: 'user', runId: 'run-1', parts },
      { id: 'm1:reply', ...reply, parts: [{ type: 'text', text: 're: Hi' }] },
    ];
    const answer = openAnswer();
    line.server = async ({ headers }) => {
      const at = '42/run-1/e';
      return headers.has('last-event-id')
        ? answer.response
        : Response.json({ messages, after: at, lastEventId: at });
    };
    // The page had sent it twice, with the id of the run. This server has yet to ask the store.
    const inChat = (name: string, payload: unknown, meta: object) =>
      transient(event(name, payload, { contextId: '42', eventId: undefined, ...meta }));
    const waits = { position: 1, event: { name: 'chat.user-message', payload: text } };
    answer.send(
      inChat('m4trix:chat.runs', { running: [], waiting: ['run-1'] }, { runId: '' }),
      inChat('m4trix:run.queued', waits, { runId: 'run-1', causationId: 'other' }),
    );
    const page = openPage({ follow: true });
    await page.shows('user: Hi', 'assistant: re: Hi');
    await page.is('ready');
  });

  test('has the report of a task as soon as the agent has it', async () => {
    const { opened, open: finish } = gate();
    const research = subAgentTool('research', {
      description: 'Looks something up',
      model: scriptedModel([{ text: 'Found.', waitFor: opened }]),
      background: true,
    });
    const call = { toolName: 'research', input: { task: 'A' }, toolCallId: 'a' };
    const { openPage } = await serve([{ toolCalls: [call] }, 'I am on it.', 'It is there.'], {
      tools: [research],
    });
    const [page, other] = [openPage({ follow: true }), openPage({ follow: true })];
    await Promise.all([page.is('ready'), other.is('ready')]);
    await page.chat.send('Look it up');
    await page.untilSays('I am on it.');
    await page.is('ready');
    finish();
    await Promise.all([page.untilSays('It is there.'), other.untilSays('It is there.')]);
    await Promise.all([page.is('ready'), other.is('ready')]);
    expect(other.snapshot().messages).toEqual(page.snapshot().messages);
  });
});

describe('a page that nobody looks at', () => {
  test('lets go of its line when nothing goes on, and has it all when it is shown again', async () => {
    const { openPage, answer, begin, line, chatLines } = await onCue();
    const page = openPage({ follow: true });
    await page.is('ready');
    await vi.waitFor(() => expect(line.count()).toBe(1));
    show('hidden');
    await vi.waitFor(() => expect(line.count()).toBe(0));
    await begin('Meanwhile');
    answer('Meanwhile');
    expect(page.snapshot()).toMatchObject({ status: 'ready', messages: [] });
    show('visible');
    await page.untilSays('re: Meanwhile');
    await page.is('ready');
    await vi.waitFor(() => expect(line.count()).toBe(1));
    expect(chatLines()).toHaveLength(2);
    expect(page.history.map(({ status }) => status)).not.toContain('failed');
  });

  test('keeps it while something goes on: the run would have no reader', async () => {
    const { openPage, answer, line } = await onCue();
    const page = openPage({ follow: true });
    await page.is('ready');
    await page.chat.send('Hi');
    await page.untilSays('re: Hi');
    show('hidden');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(line.count()).toBe(1);
    answer('Hi');
    await page.is('ready');
    await vi.waitFor(() => expect(line.count()).toBe(0));
    expect(page.shown()).toEqual(['user: Hi', 'assistant: re: Hi']);
  });

  test('has no line when it is opened in the background', async () => {
    visibilityState = 'hidden';
    const { openPage, line, chatLines } = await onCue();
    const page = openPage({ follow: true });
    await page.is('ready');
    await vi.waitFor(() => expect(line.count()).toBe(0));
    expect(chatLines()).toHaveLength(0);
    show('visible');
    await vi.waitFor(() => expect(chatLines()).toHaveLength(1));
  });
});

describe.each([true, false])('send while a run goes on, with follow: %s', (follow) => {
  const twoPages = async (options?: Options) => {
    const server = await onCue(options);
    const [one, two] = [server.openPage({ follow }), server.openPage({ follow })];
    await Promise.all([one.is('ready'), two.is('ready')]);
    await one.chat.send('First');
    await one.shows('user: First', 'assistant: re: First');
    return { ...server, one, two };
  };
  const whole = ['user: First', 'assistant: re: First', 'user: Second', 'assistant: re: Second'];

  test.each(['queue', 'steer'] as const)('%s: the message waits, and is answered', async (busy) => {
    const { one, answer, line, openPage } = await twoPages({ whenBusy: busy });
    const sent = one.chat.send('Second');
    expect(one.shown()).toEqual([...whole.slice(0, 2), 'user: Second (waits)']);
    await sent;
    expect(one.shown()).toEqual([...whole.slice(0, 2), 'user: Second (waits)']);
    expect(one.snapshot().status).toBe('running');
    answer('First');
    await one.shows(...whole);
    expect(one.snapshot().status).toBe('running');
    answer('Second');
    await one.is('ready');
    expect(one.history.map(({ status }) => status).filter((it) => it === 'ready')).toHaveLength(2);
    expect(line.starts()).toHaveLength(2);
    const later = openPage();
    await later.is('ready');
    expect(one.snapshot().messages).toEqual(later.snapshot().messages);
  });

  test('interrupt: the answer before it is cut off', async () => {
    const { one, answer } = await twoPages({ whenBusy: 'interrupt' });
    await one.chat.send('Second');
    answer('Second');
    await one.shows('user: First', 'assistant: re: First (cancelled)', ...whole.slice(2));
    await one.is('ready');
    expect(one.history.some(({ error }) => error)).toBe(false);
  });

  test('reject: the user has it back, and the chat goes on', async () => {
    const { one, two, answer } = await twoPages({ whenBusy: 'reject' });
    await expect(one.chat.send('Second')).rejects.toMatchObject({ kind: 'busy' });
    expect(one.shown()).toEqual(whole.slice(0, 2));
    expect(one.snapshot()).toMatchObject({ status: 'running' });
    // Also on a page that did not know of the run.
    await expect(two.chat.send('Second')).rejects.toMatchObject({ kind: 'busy' });
    await two.is('running');
    expect(two.shown()[0]).toBe('user: First');
    answer('First');
    for (const page of [one, two]) {
      await page.shows(...whole.slice(0, 2));
      await page.is('ready');
      expect(page.history.some(({ error }) => error)).toBe(false);
    }
  });

  test.each([
    'queue',
    'steer',
    'interrupt',
    'reject',
  ] as const)('%s: two pages send at the same moment, and nothing is lost or there twice', async (busy) => {
    const { openPage, answer } = await onCue({ whenBusy: busy });
    const pages = [openPage({ follow }), openPage({ follow })] as const;
    await Promise.all(pages.map((page) => page.is('ready')));
    answer('A');
    answer('B');
    const [a, b] = await Promise.allSettled([pages[0].chat.send('A'), pages[1].chat.send('B')]);
    const taken = [a?.status === 'fulfilled' && 'user: A', b?.status === 'fulfilled' && 'user: B'];
    // One of the two is refused at most.
    expect(taken.filter(Boolean)).toHaveLength(busy === 'reject' ? 1 : 2);
    await Promise.all(pages.map((page) => page.is('ready')));
    if (!follow) show('visible');
    const later = openPage();
    await later.is('ready');
    const said = later.shown().filter((it) => it.startsWith('user'));
    expect(said.sort()).toEqual(taken.filter(Boolean));
    for (const { snapshot } of pages) {
      await vi.waitFor(() => expect(snapshot().messages).toEqual(later.snapshot().messages));
    }
  });

  test('several wait in the order they were sent, whatever gets lost', async () => {
    const { one, answer, line, openPage } = await twoPages();
    line.next('POST', answerLost);
    line.next('POST', lostOnTheWay);
    const sent = ['Second', 'Third', 'Fourth'].map((text) => one.chat.send(text));
    expect(one.shown().slice(2)).toEqual([
      'user: Second (waits)',
      'user: Third (waits)',
      'user: Fourth (waits)',
    ]);
    await Promise.all(sent);
    for (const text of ['First', 'Second', 'Third', 'Fourth']) answer(text);
    await one.untilSays('re: Fourth');
    await one.is('ready');
    expect(one.shown().filter((it) => it.startsWith('user'))).toEqual([
      'user: First',
      'user: Second',
      'user: Third',
      'user: Fourth',
    ]);
    const later = openPage();
    await later.is('ready');
    expect(one.snapshot().messages).toEqual(later.snapshot().messages);
  });

  test('a message of another page is shown while it waits, and so is the turn before it', async () => {
    const { one, two, answer } = await twoPages();
    await two.chat.send('Second');
    // Its own waits: the page shows what for.
    await two.shows(...whole.slice(0, follow ? 2 : 1), 'user: Second (waits)');
    if (follow) await one.shows(...whole.slice(0, 2), 'user: Second (waits)');
    answer('First');
    answer('Second');
    await two.shows(...whole);
    await two.is('ready');
    if (follow) await one.shows(...whole);
  });

  test('stop() ends the turn and takes back what the page has sent since', async () => {
    const { one, two, answer, methods, model } = await twoPages();
    await one.chat.send('Second');
    if (follow) await two.shows(...whole.slice(0, 2), 'user: Second (waits)');
    await one.chat.stop();
    const left = ['user: First', 'assistant: re: First (cancelled)'];
    await one.shows(...left);
    await one.is('ready');
    if (follow) await two.shows(...left);
    expect(one.history.some(({ error }) => error)).toBe(false);
    expect(methods().filter((method) => method === 'DELETE')).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
    await one.chat.send('Third');
    answer('Third');
    await one.shows(...left, 'user: Third', 'assistant: re: Third');
  });

  test('and leaves what another page has sent', async () => {
    const { one, two, answer } = await twoPages();
    await two.chat.send('Second');
    await two.shows(...whole.slice(0, follow ? 2 : 1), 'user: Second (waits)');
    await one.chat.stop();
    answer('Second');
    await two.shows('user: First', 'assistant: re: First (cancelled)', ...whole.slice(2));
    await two.is('ready');
  });

  test('a message that waited in a server which restarts is sent again', async () => {
    const { one, answer, restart, script, line, model } = await twoPages();
    await one.chat.send('Second');
    if (follow) await vi.waitFor(() => expect(line.starts()).toHaveLength(2));
    answer('Second');
    await restart(script);
    await one.shows('user: First', 'assistant: re: First (cancelled)', ...whole.slice(2));
    await one.is('ready');
    // The first server has never asked its model about it.
    expect(model.requests).toHaveLength(1);
  });

  test('its files are read first, and what is sent after it waits for that', async () => {
    const { one, answer, line } = await twoPages();
    const { opened, open: read } = gate();
    const file = new Blob(['x'], { type: 'image/png' });
    const { arrayBuffer } = file;
    vi.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
      await opened;
      return arrayBuffer.call(file);
    });
    const sent = [one.chat.send('Second', { files: [file] }), one.chat.send('Third')];
    expect(one.shown().slice(2)).toEqual(['user: Second (waits)', 'user: Third (waits)']);
    read();
    await Promise.all(sent);
    expect(line.starts().map(({ payload }) => payload.text)).toEqual(['First', 'Second', 'Third']);
    // The model reads the file last.
    for (const text of ['First', '', 'Third']) answer(text);
    await one.is('ready');
  });
});

/** Two calls that await an approval, on two pages. The run of the first decision ends on cue. */
const twoCalls = async (follow: boolean, options?: Options) => {
  const { opened, open: goOn } = gate();
  const store = onEachWrite(createInMemoryNetworkStore(), async ({ name, payload }, write) => {
    // The first one asks for both. That of the first decision asks for the one that is left.
    const { calls } = payload as { calls?: unknown[] };
    if (name === 'chat.approval-requested' && calls?.length === 1) await opened;
    await write();
  });
  const server = await open(
    [{ toolCalls: [refunds(5), refunds(7)] }, 'Refunded.'],
    options,
    undefined,
    undefined,
    store,
  );
  const [one, two] = [server.openPage({ follow }), server.openPage({ follow })];
  await one.untilStatus('ready');
  await one.chat.send('Two refunds');
  await one.untilStatus('awaiting-approval');
  const states = (page: typeof one) =>
    page.chat
      .getSnapshot()
      .messages.flatMap(({ parts }) => [...parts])
      .filter((part): part is ChatToolPart => part.type === 'tool-call')
      .map(({ state }) => state);
  const ids = one.chat
    .getSnapshot()
    .messages.flatMap(({ parts }) => [...parts])
    .flatMap((part) => (part.type === 'tool-call' ? part.toolCallId : []));
  return { ...server, one, two, goOn, states, ids: ids as [string, string] };
};

describe.each([true, false])('a decision, with follow: %s', (follow) => {
  test.each(['queue', 'reject'] as const)('%s: two of them, one after the other', async (busy) => {
    const { one, goOn, states, ids, refunded } = await twoCalls(follow, { whenBusy: busy });
    const decided = [one.chat.decide(ids[0], true), one.chat.decide(ids[1], true)];
    goOn();
    await Promise.all(decided);
    await one.untilSays('Refunded.');
    await one.untilStatus('ready');
    expect(states(one)).toEqual(['done', 'done']);
    expect(refunded.sort()).toEqual([5, 7]);
    expect(one.history.some(({ error }) => error)).toBe(false);
  });

  test.each(['queue', 'steer', 'reject'] as const)('%s: one on each page', async (busy) => {
    const { one, two, goOn, states, ids, refunded, openPage } = await twoCalls(follow, {
      whenBusy: busy,
    });
    two.chat.reload();
    await two.untilStatus('awaiting-approval');
    const decided = [one.chat.decide(ids[0], true), two.chat.decide(ids[1], true)];
    await decided[0];
    goOn();
    await Promise.all(decided);
    await two.untilSays('Refunded.');
    if (!follow) one.chat.reload();
    await one.untilSays('Refunded.');
    const later = openPage();
    for (const page of [one, two, later]) {
      await page.untilStatus('ready');
      expect(states(page)).toEqual(['done', 'done']);
    }
    expect(refunded.sort()).toEqual([5, 7]);
    for (const { history } of [one, two]) {
      expect(history.some(({ error }) => error)).toBe(false);
    }
  });
});

test('a decision that waits is taken back, and the pages that follow ask for it again', async () => {
  const { app, one, openPage, goOn, states, ids, refunded } = await twoCalls(true);
  await one.chat.decide(ids[0], true);
  // The chat is the same for it before and after: only messages are in it while they wait.
  const two = openPage({ follow: true });
  for (const page of [one, two]) {
    await vi.waitFor(() => expect(states(page)).toEqual(['approved', 'awaiting-approval']));
  }
  // It comes from somewhere else: no page has begun its run.
  const waiting = await app.start(
    { name: 'chat.approval-decided', payload: { toolCallId: ids[1], approved: true } },
    { contextId: '42', whenBusy: 'queue' },
  );
  for (const page of [one, two]) {
    await vi.waitFor(() => expect(states(page)).toEqual(['running', 'running']));
  }
  await app.cancel(waiting.runId);
  for (const page of [one, two]) {
    await vi.waitFor(() => expect(states(page)).toEqual(['approved', 'awaiting-approval']));
  }
  goOn();
  for (const page of [one, two]) await page.untilStatus('awaiting-approval');
  await one.chat.decide(ids[1], false);
  for (const page of [one, two]) {
    await page.untilStatus('ready');
    expect(states(page)).toEqual(['done', 'refused']);
  }
  expect(refunded).toEqual([5]);
});
