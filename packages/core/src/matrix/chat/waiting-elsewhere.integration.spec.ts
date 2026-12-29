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

test('a page that has not sent the message hears that it was stopped', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  try {
    const { page, there } = await lineElsewhere();
    const one = page(false);
    await one.untilSays('First');
    await one.chat.send('Second');
    const { length: lines } = there.line.asked;
    // A reload, or a second tab. It asks once more, as its line does not know of the message.
    const two = page(false);
    await two.untilSays('Second');
    await vi.waitFor(() => expect(there.line.asked).toHaveLength(lines + 2));
    await vi.advanceTimersByTimeAsync(SECOND);
    await one.chat.stop();
    await one.untilStatus('ready');
    expect(two.chat.getSnapshot().status).toBe('running');
    for (let i = 0; i < 30 && two.chat.getSnapshot().status === 'running'; i += 1) {
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    expect(two.chat.getSnapshot().status).toBe('ready');
    expect(two.lines()).toEqual(one.lines());
  } finally {
    vi.useRealTimers();
  }
});
