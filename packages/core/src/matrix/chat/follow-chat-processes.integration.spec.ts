// @vitest-environment node
/**
 * Pages that follow a chat (`follow: true`) on one server, while its runs go on on another one that
 * shares the store. What the page shows is the same, but for the text of an answer that is not
 * finished: that stays on its server.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { NetworkStartOptions } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import {
  breakableConnection,
  connectionTo,
} from '../agent-network/stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import type { ModelRequest } from '../model/chat-model.js';
import type { ChatEndpointOptions } from './chat-endpoint.js';
import type { ChatSnapshot } from './create-chat.js';
import { userMessage } from './page-events.js';
import { callsIn } from './sending.js';
import { answersOnCue, refunds, saidIn } from './support-chat.spec-helper.js';
import { lines, testPages } from './test-page.spec-helper.js';

const open = testPages(afterEach);

const inShort = ({ messages }: ChatSnapshot) =>
  lines(messages).map((line, at) => {
    const message = messages[at];
    return message?.role === 'user' && message.isWaiting ? `${line} (waits)` : line;
  });

type Server = Awaited<ReturnType<typeof open>>;

/** What another server does is only looked at every now and then. */
const patient = { timeout: 5_000 };

function openPage(server: Server, more: Parameters<Server['openPage']>[0] = {}) {
  const page = server.openPage({ follow: true, ...more });
  const snapshot = () => page.chat.getSnapshot();
  return {
    ...page,
    snapshot,
    shows: (...expected: string[]) =>
      vi.waitFor(() => expect(inShort(snapshot())).toEqual(expected), patient),
    is: (status: string) => vi.waitFor(() => expect(snapshot().status).toBe(status), patient),
    /** Whether it has shown an error, for a moment. */
    hasFailed: () => page.history.some(({ error }) => error !== undefined),
  };
}

/** Two servers with one store, and a model that answers `re: …` once the test says so. */
async function twoServers(options: ChatEndpointOptions = {}, start?: NetworkStartOptions) {
  const { script, answer } = answersOnCue();
  const store = createInMemoryNetworkStore({ durable: true });
  const server = (its: AgentNetworkStore) =>
    open(script, options, undefined, 'support', its, start);
  const connection = breakableConnection(store);
  const [one, other] = [await server(connection.store), await server(store)];
  /** One more, which gets none of the runs that a dead server has left. */
  const heirless = () =>
    server(
      connectionTo(store, async <A>(name: string, goOn: () => Promise<A>) =>
        name === 'runs.claim' ? ([] as A) : goOn(),
      ),
    );
  return { one, other, connection, answer, heirless };
}

/** A page on each of them, that shows the empty chat. */
async function twoPages(options?: ChatEndpointOptions, start?: NetworkStartOptions) {
  const servers = await twoServers(options, start);
  const [here, there] = [openPage(servers.one), openPage(servers.other)];
  await Promise.all([here.is('ready'), there.is('ready')]);
  return { ...servers, here, there };
}

describe('a page that follows a chat whose runs are on another server', () => {
  test('shows them begin, wait and end', async () => {
    const { here, there, answer } = await twoPages();
    await here.chat.send('First');
    await here.shows('user: First', 'assistant: re: First');
    await there.shows('user: First');
    expect(there.snapshot().status).toBe('running');
    await here.chat.send('Second');
    await here.shows('user: First', 'assistant: re: First', 'user: Second (waits)');

    answer('First');
    await there.shows('user: First', 'assistant: re: First', 'user: Second');
    expect(there.snapshot().status).toBe('running');
    answer('Second');
    await Promise.all([here.is('ready'), there.is('ready')]);
    expect(there.snapshot().messages).toEqual(here.snapshot().messages);
    expect([here.hasFailed(), there.hasFailed()]).toEqual([false, false]);
  });

  test('shows that a message steers the one that goes on, whoever has sent it', async () => {
    const { here, there, answer, one, other } = await twoPages({ whenBusy: 'steer' });
    await here.chat.send('First');
    await there.shows('user: First');
    await there.chat.send('Second');
    await there.shows('user: First', 'user: Second (waits)');
    // The server that has the run knows of it, so its pages do.
    await here.shows('user: First', 'assistant: re: First', 'user: Second (waits)');
    await here.chat.send('Third');
    await here.untilSays('Third');
    answer('First');
    const whole = [
      ...['user: First', 'assistant: re: First'],
      ...['user: Second', 'user: Third', 'assistant: re: Third'],
    ];
    await here.shows(...whole);
    answer('Third');
    await Promise.all([here.is('ready'), there.is('ready')]);
    await there.shows(...whole);
    expect(there.snapshot().messages).toEqual(here.snapshot().messages);
    expect(one.model.requests).toHaveLength(2);
    expect(other.model.requests).toEqual([]);
  });

  test('stops them, and shows it when somebody else does', async () => {
    const { here, there } = await twoPages();
    for (const [sender, stopper] of [
      [here, there],
      [here, here],
    ] as const) {
      const { length } = there.snapshot().messages;
      await sender.chat.send('Go');
      await vi.waitFor(
        () => expect(there.snapshot().messages.length).toBeGreaterThan(length),
        patient,
      );
      await stopper.chat.stop();
      await Promise.all([here.is('ready'), there.is('ready')]);
      expect(there.snapshot().messages).toEqual(here.snapshot().messages);
      expect(here.snapshot().messages.at(-1)).toMatchObject({ status: 'cancelled' });
    }
    expect([here.hasFailed(), there.hasFailed()]).toEqual([false, false]);
  });

  test('knows at once that one goes on when it is opened, and asks once', async () => {
    const { one, other, answer } = await twoServers();
    const here = openPage(one);
    await here.is('ready');
    await here.chat.send('First');
    await here.shows('user: First', 'assistant: re: First');
    const there = openPage(other);
    await there.shows('user: First');
    expect(there.snapshot().status).toBe('running');
    answer('First');
    await there.is('ready');
    expect(there.snapshot().messages).toEqual(here.snapshot().messages);
    expect(there.history.map(({ status }) => status)).not.toContain('failed');
    // How the chat stands, and its line.
    expect(other.line.asked).toHaveLength(2);
  });

  test('comes back to the other server in the middle of an answer', async () => {
    const { one, other, answer } = await twoServers();
    const page = openPage(one);
    await page.is('ready');
    await page.chat.send('First');
    await page.shows('user: First', 'assistant: re: First');
    one.line.server = other.line.server;
    one.line.cut();
    const lineOfChat = () => one.line.asked.filter(({ lastEventId }) => lastEventId !== null);
    await vi.waitFor(() => expect(lineOfChat()).toHaveLength(2), patient);
    expect(page.snapshot().status).toBe('running');
    answer('First');
    await page.is('ready');
    expect(inShort(page.snapshot())).toEqual(['user: First', 'assistant: re: First']);
    await page.chat.send('Second');
    answer('Second');
    await page.untilSays('re: Second');
    await page.is('ready');
    expect(page.hasFailed()).toBe(false);
  });

  test('gets the whole answer from the other server when the first one is gone', async () => {
    const { here, one, other, connection, answer } = await twoPages();
    await here.chat.send('First');
    await here.shows('user: First', 'assistant: re: First');
    connection.cut();
    // Before anybody can know that the first server will not come back.
    one.line.server = other.line.server;
    one.line.cut();
    await vi.waitFor(() => expect(other.model.requests).toHaveLength(1), patient);
    expect(here.snapshot().status).toBe('running');
    answer('First');
    await here.is('ready');
    expect(inShort(here.snapshot())).toEqual(['user: First', 'assistant: re: First']);
    expect(here.history.slice(1).map(({ status }) => status)).not.toContain('failed');
    expect(here.hasFailed()).toBe(false);
    connection.mend();
    const later = openPage(other);
    await later.is('ready');
    expect(later.snapshot().messages).toEqual(here.snapshot().messages);
  });

  test('shows the end of the answer when a third server carries it on, without a look', async () => {
    const { one, other: third, heirless, connection, answer } = await twoServers();
    const itsServer = await heirless();
    const page = openPage(itsServer);
    await page.is('ready');
    await one.app.start(userMessage('First'), { contextId: '42' });
    await page.shows('user: First');
    const { length: asked } = itsServer.line.asked;
    connection.cut();
    await vi.waitFor(() => expect(third.model.requests).toHaveLength(1), patient);
    expect(page.snapshot().status).toBe('running');
    answer('First');
    await page.is('ready');
    connection.mend();
    expect(inShort(page.snapshot())).toEqual(['user: First', 'assistant: re: First']);
    expect(page.hasFailed()).toBe(false);
    expect(itsServer.line.asked).toHaveLength(asked);
  });

  test('is told that its run failed when nobody carries it on, not that nobody knows it', async () => {
    const { here, one, other, connection } = await twoPages({}, { recovery: false });
    await here.chat.send('First');
    await here.shows('user: First', 'assistant: re: First');
    connection.cut();
    one.line.server = other.line.server;
    one.line.cut();
    await here.is('failed');
    connection.mend();
    expect(here.snapshot().error).toMatchObject({ kind: 'failed' });
    const { messages } = here.snapshot();
    const later = openPage(other);
    await later.is('ready');
    expect(later.snapshot().messages).toEqual(messages);
  });

  test('hears of the answer on its line when it sends to the other server, and need not look', async () => {
    const { one, other, answer } = await twoServers();
    const page = openPage(other, {
      fetch: (url, init) => (init.method === 'POST' ? one : other).line.fetch(url, init),
    });
    await page.is('ready');
    const { length: asked } = other.line.asked;
    await page.chat.send('First');
    await page.shows('user: First');
    expect(page.snapshot().status).toBe('running');
    answer('First');
    await page.shows('user: First', 'assistant: re: First');
    await page.is('ready');
    expect(other.line.asked).toHaveLength(asked);
    expect(page.hasFailed()).toBe(false);
  });

  test('is a reader of what waits there', async () => {
    const { one, other, answer } = await twoServers({ reconnectWindow: '300 millis' });
    // Each request gets to another server: the page has its line on one, and sends to the other.
    const page = openPage(other, {
      fetch: (url, init) => (init.method === 'POST' ? one : other).line.fetch(url, init),
    });
    await page.is('ready');
    // One that needs no reader.
    await one.app.start(userMessage('From a job'), { contextId: '42' });
    await page.shows('user: From a job');
    await page.chat.send('Second');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    answer('From a job');
    await page.shows('user: From a job', 'assistant: re: From a job', 'user: Second');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    answer('Second');
    await page.untilSays('re: Second');
    await page.is('ready');
    expect(page.hasFailed()).toBe(false);
  });
});

describe('a decision that another server had a message before', () => {
  test.each(['queue', 'interrupt'] as const)(
    'is one that came too late, also where the page had shown it already, with %s',
    async (whenBusy) => {
      const script = (request: ModelRequest) =>
        saidIn(request) === 'Refund me' ? { toolCalls: [refunds(10)] } : 'Fine.';
      const store = createInMemoryNetworkStore({ durable: true });
      const server = () => open(script, { whenBusy }, undefined, 'support', store);
      const [one, other] = [await server(), await server()];
      const here = openPage(one);
      await here.chat.send('Refund me');
      await here.is('awaiting-approval');
      const there = openPage(other);
      await there.is('awaiting-approval');

      const [call] = callsIn(here.snapshot().messages);
      const sent = there.chat.send('Leave it');
      await Promise.all([sent, here.chat.decide(call?.toolCallId as string, true)]);

      const whole = ['user: Refund me', 'assistant: [refused]', 'user: Leave it'];
      await here.shows(...whole, 'assistant: Fine.');
      await there.shows(...whole, 'assistant: Fine.');
      await here.is('ready');
      expect([...one.refunded, ...other.refunded]).toEqual([]);
      expect(here.hasFailed()).toBe(false);
    },
    15_000,
  );
});

describe('DELETE with several runs', () => {
  test('stops them wherever they are', async () => {
    const { here, one, other } = await twoPages();
    const send = (server: Server, text: string) =>
      server.line.fetch(`/api/chat?chat=42&run=${text}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(userMessage(text)),
      });
    await send(one, 'First');
    await here.shows('user: First', 'assistant: re: First');
    await send(other, 'Second');
    const stop = (...runs: string[]) =>
      other.line.fetch(`/api/chat?chat=42${runs.map((run) => `&run=${run}`).join('')}`, {
        method: 'DELETE',
      });
    expect((await stop('Second', 'First', 'nobody')).status).toBe(200);
    await here.is('ready');
    expect(inShort(here.snapshot())).toEqual(['user: First', 'assistant: re: First (cancelled)']);
    expect((await stop('First')).status).toBe(404);
    const later = openPage(other);
    await later.is('ready');
    expect(inShort(later.snapshot())).toEqual(inShort(here.snapshot()));
  });
});
