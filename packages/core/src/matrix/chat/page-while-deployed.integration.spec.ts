// @vitest-environment node
/**
 * A page that is open while a new version is deployed: the new servers are there already, and the old
 * ones stop. The user sees the turn go on, and no error.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ModelScript } from '../../testing/scripted-model.js';
import type { ModelRequest } from '../model/chat-model.js';
import { testShop } from './deployed-shop.spec-helper.js';
import { ChatEventName } from './event-names.js';
import { userMessage } from './page-events.js';
import { answersOnCue, gate, refunds, saidIn } from './support-chat.spec-helper.js';

const openShop = testShop(afterEach);

/** An answer that is being written, and that the old server does not come to the end of. */
const half = { text: 'Hello, how are you?', waitFor: new Promise<void>(() => {}) };
const ways = [
  { follow: false, isLate: false },
  { follow: false, isLate: true },
  { follow: true, isLate: false },
  { follow: true, isLate: true },
];

describe.each(ways)('a page while a new version is deployed, %o', ({ follow, isLate }) => {
  const openOne = async (script: ModelScript, pays?: Promise<void>) => {
    const shop = await openShop(['old'], script, { pays });
    return {
      ...shop,
      deploy: (script: ModelScript) => shop.replace('old', 'new', script, { isLate }),
    };
  };

  test('sees the answer that is being written go on', async () => {
    const { servers, openPage, deploy } = await openOne([half]);
    const page = await openPage({ follow });
    const sent = page.chat.send('Hi');
    await page.untilSays('assistant:');
    await deploy(['Hello, all is well.']);
    await page.untilStatus('ready');
    await sent;
    expect(page.last()).toEqual(['user: Hi', 'assistant: Hello, all is well.']);
    // What the old one had written stands there until the new one has something to say.
    expect(page.statuses()).toEqual(['ready', 'running', 'ready']);
    for (const { logger } of servers.values()) expect(logger.error).not.toHaveBeenCalled();
  });

  test('sees what another tab has begun go on', async () => {
    const { openPage, deploy } = await openOne([half]);
    const [first, second] = [await openPage({ follow }), await openPage({ follow: true })];
    void first.chat.send('Hi');
    await second.untilSays('assistant:');
    await deploy(['Hello, all is well.']);
    await second.untilSays('all is well.');
    await second.untilStatus('ready');
    expect(second.last()).toEqual(['user: Hi', 'assistant: Hello, all is well.']);
    expect(second.statuses()).toEqual(['ready', 'running', 'ready']);
  });

  test('sees the tool at work that the user has allowed come to its end', async () => {
    const paid = gate();
    const { openPage, deploy, refunded, isWaitedFor } = await openOne(
      [{ toolCalls: [refunds(10)] }],
      paid.opened,
    );
    const page = await openPage({ follow });
    void page.chat.send('Refund me');
    await page.untilStatus('awaiting-approval');
    const from = page.showed.length;
    const decided = page.chat.decide(page.call().toolCallId, true);
    await vi.waitFor(() => expect(refunded).toHaveLength(1));
    const deployed = deploy(['Done.']);
    await isWaitedFor;
    paid.open();
    await Promise.all([deployed, decided]);
    await page.untilStatus('ready');
    expect(refunded).toEqual(['10 by old']);
    expect(page.call()).toMatchObject({ state: 'done', output: '10 refunded by old' });
    expect(page.last().at(-1)).toContain('Done.');
    expect(page.statuses(from)).toEqual(['running', 'ready']);
  });

  test('has the message that waits for its turn answered by the new one', async () => {
    const { openPage, deploy } = await openOne([half]);
    const page = await openPage({ follow });
    void page.chat.send('Hi');
    await page.untilSays('assistant:');
    await page.chat.send('And now?');
    await deploy(['Hello, all is well.', 'Now as well.']);
    await page.untilSays('Hello, all is well.');
    const from = performance.now();
    await page.untilSays('Now as well.');
    // Its line was with the old one, too: so the page need not wait to see whether another one has it.
    expect(performance.now() - from).toBeLessThan(2_500);
    await page.untilStatus('ready');
    expect(page.last()).toEqual([
      ...['user: Hi', 'assistant: Hello, all is well.'],
      ...['user: And now?', 'assistant: Now as well.'],
    ]);
    expect(page.statuses()).toEqual(['ready', 'running', 'ready']);
  });

  test('sees a turn go on while each of three servers is replaced', async () => {
    let isDeployed = false;
    const script = (request: ModelRequest) => {
      const text = saidIn(request);
      return isDeployed
        ? `Done with ${text}.`
        : { text: `Looking for ${text}.`, toolCalls: [{ toolName: 'look' }] };
    };
    const { servers, got, openPage, replace } = await openShop(['a', 'b', 'c'], script);
    const page = await openPage({ follow });
    void page.chat.send('First');
    await page.untilSays('Looking');
    await page.chat.send('Second');
    for (const name of ['a', 'b', 'c']) {
      const { length: before } = page.showed;
      await replace(name, `new ${name}`, script, { isLate });
      // The page hears of it, wherever its line and the turn are now.
      await vi.waitFor(() => expect(page.showed.length).toBeGreaterThan(before), 15_000);
    }
    isDeployed = true;
    await page.untilSays('Done with Second.');
    await page.untilStatus('ready');

    const [, first, ...others] = page.last();
    expect(first).toMatch(/^assistant: (Looking for First\. \[done\] )+Done with First\.$/);
    expect(others).toEqual(['user: Second', 'assistant: Done with Second.']);
    expect(page.statuses()).toEqual(['ready', 'running', 'ready']);
    // Nothing that was there goes away again.
    const steps = page.showed.map((lines) => lines.join().split('[done]').length);
    expect(steps).toEqual([...steps].sort((one, other) => one - other));
    // Both messages have one run each, however often they were sent.
    expect(new Set(got.map(({ runId }) => runId)).size).toBe(2);
    for (const { logger } of servers.values()) expect(logger.error).not.toHaveBeenCalled();
  });
});

/** The turn goes on at `c`, all that is sent gets to `a`, and all lines are at `b`. */
async function threeServers(follow: boolean, whenBusy: 'queue' | 'steer' = 'queue') {
  const { script, answer } = answersOnCue();
  const shop = await openShop(['a', 'b', 'c'], script, {
    endpoint: { whenBusy },
    balancer: ({ headers }, servers) =>
      servers.find((name) => name.includes(headers.has('last-event-id') ? 'b' : 'a')) as string,
  });
  await shop.serverOf('c').app.start(userMessage('First'), { contextId: '42' });
  const page = await shop.openPage({ follow }, 'running');
  await page.untilSays('First');
  await page.chat.send('Second');
  return {
    ...shop,
    page,
    answer,
    deploy: (name: string) => shop.replace(name, `new ${name}`, script, { isLate: false }),
  };
}

const both = [
  ...['user: First', 'assistant: re: First'],
  ...['user: Second', 'assistant: re: Second'],
];

test.each([
  false,
  true,
])('a message that waits on a server that stops has its turn soon, when the line is at another one and follow is %s', async (follow) => {
  const { page, answer, deploy, got } = await threeServers(follow);
  await deploy('a');
  answer('First');
  answer('Second');
  await page.untilSays('re: First');
  const from = performance.now();
  await page.untilSays('re: Second');
  expect(performance.now() - from).toBeLessThan(5_000);
  await page.untilStatus('ready');
  expect(page.last()).toEqual(both);
  expect(page.statuses()).toEqual(['running', 'ready']);
  expect(got.map(({ by }) => by)).toEqual(['a', 'new a']);
});

describe('a message that waits on a server that stops, and is to go into the turn at another one', () => {
  test.each([false, true])('does so, once, when follow is %s', async (follow) => {
    const { page, answer, deploy } = await threeServers(follow, 'steer');
    await deploy('a');
    // The page asks what has become of it, and is told that there is somebody who has it.
    await wait(2_000);
    answer('First');
    answer('Second');
    await page.untilSays('re: Second');
    await page.untilStatus('ready');
    expect(page.last()).toEqual(both);
    expect(page.statuses()).toEqual(['running', 'ready']);
  });

  test('also when nobody looks at the page any more', async () => {
    const { page, answer, deploy, serverOf } = await threeServers(false, 'steer');
    page.chat.close();
    await deploy('a');
    answer('First');
    answer('Second');
    await vi.waitFor(async () => {
      const { events } = await serverOf('b').app.history({ contextId: '42' }).context();
      const said = events.flatMap(({ name, payload }) =>
        name === ChatEventName.assistantMessage ? (payload as { text: string }).text : [],
      );
      expect(said.at(-1)).toBe('re: Second');
    }, 15_000);
  });
});

test.each([
  ['that of the line', 'b', false],
  ['that of the turn before it', 'c', true],
])('a message that waits has one answer when another server stops: %s', async (_, name, follow) => {
  const { page, answer, deploy, got } = await threeServers(follow);
  await deploy(name);
  answer('First');
  answer('Second');
  await page.untilSays('re: Second');
  await page.untilStatus('ready');
  expect(page.last()).toEqual(both);
  expect(page.statuses()).toEqual(['running', 'ready']);
  expect(got.map(({ by }) => by)).toEqual(['a']);
});

/** When the user does it, in milliseconds from the stop of the server that has the turn. */
const moments = [-150, -40, -10, 0, 5, 20, 60, 150, 600];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** A turn that goes on until the model is told `And you?`, on two servers. */
async function inTheMiddle(follow: boolean) {
  let calls = 0;
  const script = (request: ModelRequest) => {
    calls += 1;
    return JSON.stringify(request.messages).includes('And you?')
      ? 'All is well.'
      : { text: 'Looking.', waitFor: wait(50), toolCalls: [{ toolName: 'look' }] };
  };
  const shop = await openShop(['a', 'b'], script, { endpoint: { whenBusy: 'steer' } });
  const page = await shop.openPage({ follow });
  void page.chat.send('Hi');
  await vi.waitFor(() => expect(calls).toBeGreaterThan(1));
  /** Does it at that moment, while another server takes the place of the one with the turn. */
  const at = async (moment: number, act: () => Promise<void>) => {
    const owner = shop.got[0]?.by as string;
    const deployed = wait(-moment).then(() =>
      shop.replace(owner, 'new', script, { isLate: false }),
    );
    await Promise.all([deployed, wait(moment).then(act)]);
  };
  /** The events of the chat, each as its name and the number of its run. */
  const stored = async (): Promise<string[]> => {
    const history = shop.serverOf('new').app.history({ contextId: '42' });
    const { events } = await history.context();
    const runs = [...new Set(events.map(({ meta }) => meta.runId))];
    return events.map(({ name, meta }) => `${name} ${runs.indexOf(meta.runId) + 1}`);
  };
  return { page, at, stored };
}

describe.each([
  { follow: false },
  { follow: true },
])('what the user does while the server of the turn is replaced, %o', ({ follow }) => {
  test('a stop holds for the next one as well', async () => {
    const seen = await Promise.all(
      moments.map(async (moment) => {
        const { page, at, stored } = await inTheMiddle(follow);
        await at(moment, () => page.chat.stop());
        await page.untilStatus('ready');
        return [moment, page.statuses(), (await stored()).at(-1)];
      }),
    );
    const statuses = ['ready', 'running', 'ready'];
    expect(seen).toEqual(moments.map((it) => [it, statuses, 'm4trix:run.cancelled 1']));
  });

  test('a message that steers goes into the turn, once', async () => {
    const seen = await Promise.all(
      moments.map(async (moment) => {
        const { page, at, stored } = await inTheMiddle(follow);
        await at(moment, () => page.chat.send('And you?'));
        await page.untilStatus('ready');
        const shown = page.last().filter((line) => line.startsWith('user: '));
        const events = await stored();
        const said = events.filter((event) => event.startsWith(ChatEventName.userMessage));
        return [moment, page.statuses(), shown, said, events.at(-1)];
      }),
    );
    const statuses = ['ready', 'running', 'ready'];
    const shown = ['user: Hi', 'user: And you?'];
    const said = [`${ChatEventName.userMessage} 1`, `${ChatEventName.userMessage} 1`];
    const end = 'm4trix:run.completed 1';
    expect(seen).toEqual(moments.map((it) => [it, statuses, shown, said, end]));
  });
});
