// @vitest-environment node
/**
 * A message waits for its turn in the memory of one server. A page may have its line to another one,
 * which knows nothing of it: so nobody tells the page when it is over before its turn.
 */
import { afterEach, expect, test, vi } from 'vitest';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { userMessage } from './page-events.js';
import { answersOnCue } from './support-chat.spec-helper.js';
import { testPages } from './test-page.spec-helper.js';

const open = testPages(afterEach);

const SECOND = 1_000;

/**
 * `First` goes on at a server that gets all requests but those for a line: they get to another one.
 * `page` opens one more page.
 */
async function lineElsewhere() {
  const { script, answer } = answersOnCue();
  const store = createInMemoryNetworkStore({ durable: true });
  const server = (its: AgentNetworkStore) => open(script, {}, undefined, 'support', its);
  const [here, there] = [await server(store), await server(store)];
  await here.app.start(userMessage('First'), { contextId: '42' });
  const page = (follow: boolean) => {
    const isLine = ({ headers }: RequestInit): boolean => new Headers(headers).has('last-event-id');
    return here.openPage({
      follow,
      fetch: (url, init) => (isLine(init) ? there : here).line.fetch(url, init),
    });
  };
  return { here, there, page, answer };
}

test.each([
  ['follows the chat', true],
  ['follows the runs that go on', false],
])('a page that %s soon knows that what it has stopped is over', async (_name, follow) => {
  const { page } = await lineElsewhere();
  const one = page(follow);
  await one.untilSays('First');
  await one.chat.send('Second');
  await one.untilSays('Second');
  await one.chat.stop();
  const from = performance.now();
  await one.untilStatus('ready');
  expect(performance.now() - from).toBeLessThan(4 * SECOND);
  expect(one.lines()).toEqual(['user: First', 'assistant: re: First (cancelled)']);
  expect(one.history.some(({ error }) => error)).toBe(false);
});

/** Lets time pass, while the servers and the page go on. */
async function inTime(work: (pass: (seconds: number) => Promise<void>) => Promise<void>) {
  const toFake = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
  vi.useFakeTimers({ toFake: [...toFake], shouldAdvanceTime: true });
  try {
    await work(async (seconds) => {
      for (let i = 0; i < seconds; i += 1) await vi.advanceTimersByTimeAsync(SECOND);
    });
  } finally {
    vi.useRealTimers();
  }
}

test('a page that has not sent the message hears that it was stopped', () =>
  inTime(async (pass) => {
    const { page, there } = await lineElsewhere();
    const one = page(false);
    await one.untilSays('First');
    await one.chat.send('Second');
    const { length: lines } = there.line.asked;
    // A reload, or a second tab. It asks once more, as its line does not know of the message.
    const two = page(false);
    await two.untilSays('Second');
    await vi.waitFor(() => expect(there.line.asked).toHaveLength(lines + 2));
    await pass(1);
    await one.chat.stop();
    await one.untilStatus('ready');
    expect(two.chat.getSnapshot().status).toBe('running');
    await pass(12);
    expect(two.chat.getSnapshot().status).toBe('ready');
    expect(two.lines()).toEqual(one.lines());
  }));

test('what is being written stays on the page while a message waits for long', () =>
  inTime(async (pass) => {
    const { here, there, answer } = await lineElsewhere();
    // The other way round: what the page sends gets to the server that does not have the run.
    const page = here.openPage({
      follow: true,
      fetch: (url, init) => (init.method === 'POST' ? there : here).line.fetch(url, init),
    });
    // It has come in the middle, so it has no word of the answer to `First` yet.
    await page.untilSays('First');
    answer('First');
    await page.untilStatus('ready');
    await here.app.start(userMessage('Second'), { contextId: '42' });
    await page.untilSays('re: Second');
    await page.chat.send('Third');
    const { length: from } = page.history;
    // For longer than the page would try to send something.
    await pass(75);
    here.line.cut();
    await pass(75);
    const { status, messages } = page.chat.getSnapshot();
    expect(status).toBe('running');
    expect(messages.at(-1)).toMatchObject({ isWaiting: true, parts: [{ text: 'Third' }] });
    const texts = page.history.slice(from).map((it) => JSON.stringify(it.messages));
    expect(texts.filter((text) => !text.includes('re: Second'))).toEqual([]);

    answer('Second');
    answer('Third');
    await page.untilSays('re: Third');
    await page.untilStatus('ready');
    const each = ['First', 'Second', 'Third'];
    expect(page.lines()).toEqual(each.flatMap((it) => [`user: ${it}`, `assistant: re: ${it}`]));
    expect(page.history.some(({ error }) => error)).toBe(false);
  }));

test('a page that waits for a run of which no server knows asks again', () =>
  inTime(async (pass) => {
    const { here, answer } = await lineElsewhere();
    answer('First');
    let isWrong = true;
    const page = here.openPage({
      fetch: async (url, init) => {
        const response = await here.line.fetch(url, init);
        if (!isWrong || new Headers(init.headers).has('last-event-id')) return response;
        const chat = await response.json();
        return Response.json({
          ...chat,
          lastEventId: chat.after.replace(/[^/]+(?=\/[^/]+$)/, 'r9'),
        });
      },
    });
    await page.untilSays('re: First');
    await pass(5);
    expect(page.chat.getSnapshot().status).toBe('running');
    isWrong = false;
    await pass(10);
    expect(page.chat.getSnapshot().status).toBe('ready');
    expect(page.lines()).toEqual(['user: First', 'assistant: re: First']);
  }));
