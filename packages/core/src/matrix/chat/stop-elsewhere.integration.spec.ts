// @vitest-environment node
/**
 * A message waits for its turn in the memory of one server, and the stop button asks another one,
 * which knows nothing of it. What the user has stopped is not answered all the same.
 */
import { afterEach, expect, test, vi } from 'vitest';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { testShop } from './deployed-shop.spec-helper.js';
import { userMessage } from './page-events.js';
import { answersOnCue, saidIn } from './support-chat.spec-helper.js';
import { testPages } from './test-page.spec-helper.js';

const openShop = testShop(afterEach);
const openChat = testPages(afterEach);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than it takes a run that waits for one of another server to ask for its turn twice. */
const TWO_TURNS = 4_500;
const PATIENT = { timeout: 10_000 };

const ways = [false, true].flatMap((follow) => ['b', 'c'].map((stopsAt) => ({ follow, stopsAt })));

/** The turn goes on at `c`, what is sent gets to `a`, all lines are at `b`, a stop gets to `stopsAt`. */
async function threeServers(whenBusy: 'queue' | 'interrupt' | 'steer', stopsAt: string) {
  const { script, answer } = answersOnCue();
  const shop = await openShop(['a', 'b', 'c'], script, {
    endpoint: { whenBusy },
    balancer: ({ method, headers }) => {
      if (method === 'DELETE') return stopsAt;
      return headers.has('last-event-id') ? 'b' : 'a';
    },
  });
  await shop.serverOf('c').app.start(userMessage('First'), { contextId: '42' });
  /** What the model was asked, at any of them. */
  const asked = () =>
    ['a', 'b', 'c'].flatMap((name) => shop.serverOf(name).model.requests.map(saidIn));
  await vi.waitFor(() => expect(asked()).toEqual(['First']), PATIENT);
  return { ...shop, answer, asked };
}

test.each([
  'queue',
  'interrupt',
  'steer',
] as const)('a stop holds for a message that waits at another server: %s', async (whenBusy) => {
  const seen = await Promise.all(
    ways.map(async ({ follow, stopsAt }) => {
      const { openPage, answer, asked, serverOf, got } = await threeServers(whenBusy, stopsAt);
      const page = await openPage({ follow }, 'running');
      await page.untilSays('First');
      await page.chat.send('Second');
      await page.chat.stop();
      answer('First');
      answer('Second');
      await page.untilStatus('ready');
      await wait(TWO_TURNS);
      const { events } = await serverOf('b').app.history({ contextId: '42' }).context();
      const runs = new Set(events.map(({ meta }) => meta.runId)).size;
      const shown = page.last();
      const statuses = page.statuses();
      const { length: posts } = got;
      // Nor does it stand there for somebody who opens the chat.
      const other = (await openPage()).last();
      const before = asked();
      answer('Third');
      await page.chat.send('Third');
      await page.untilSays('re: Third');
      return {
        follow,
        stopsAt,
        before,
        runs,
        end: events.at(-1)?.name,
        shown,
        other,
        statuses,
        posts,
      };
    }),
  );
  const shown = ['user: First', 'assistant: re: First (cancelled)'];
  expect(seen).toEqual(
    ways.map((way) => ({
      ...way,
      before: ['First'],
      runs: 1,
      end: 'm4trix:run.cancelled',
      ...{ shown, other: shown, statuses: ['running', 'ready'], posts: 1 },
    })),
  );
}, 40_000);

test.each([
  false,
  true,
])('a stop holds for a message that comes after it, when follow is %s', async (follow) => {
  const { script, answer } = answersOnCue();
  const store = createInMemoryNetworkStore({ durable: true });
  const open = () => openChat(script, {}, undefined, 'support', store);
  const [here, there] = [await open(), await open()];
  await here.app.start(userMessage('First'), { contextId: '42' });
  let late: Promise<Response> | undefined;
  const page = here.openPage({
    follow,
    fetch: (url, init) => {
      if (init.method !== 'POST' || !init.body || new Headers(init.headers).has('last-event-id')) {
        return here.line.fetch(url, init);
      }
      // What was sent arrives, though the page has hung up.
      const { signal, ...rest } = init;
      late = wait(1_000).then(() => there.line.fetch(url, rest));
      return late;
    },
  });
  await page.untilSays('First');
  const sent = page.chat.send('Second').catch((error) => error.kind);
  await vi.waitFor(() => expect(late).toBeDefined());
  await page.chat.stop();
  expect(await sent).toBe('stopped');
  await page.untilStatus('ready');
  answer('First');
  answer('Second');
  expect((await late)?.status).toBe(409);
  await wait(500);
  expect(page.lines()).toEqual(['user: First', 'assistant: re: First (cancelled)']);
  expect(page.history.some(({ error }) => error)).toBe(false);
  expect(there.model.requests).toHaveLength(0);
});
