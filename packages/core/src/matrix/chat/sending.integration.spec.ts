// @vitest-environment node
/**
 * What becomes of a message that is sent while a run goes on, when something else goes wrong than the
 * line on which it is sent. The random spec of the pages (`create-chat.property.spec.ts`) found these.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ModelScript } from '../../testing/scripted-model.js';
import type { ChatEndpointOptions } from './chat-endpoint.js';
import type { ChatError } from './chat-error.js';
import type { ChatSnapshot } from './create-chat.js';
import { answersOnCue } from './support-chat.spec-helper.js';
import {
  answerLost,
  answerStuck,
  answers,
  cutAfter,
  lines,
  noAnswer,
  slow,
  type Trouble,
  testPages,
} from './test-page.spec-helper.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const pass = (millis: number) => vi.advanceTimersByTimeAsync(millis);
const settle = () => pass(1);

let visibilityState = 'visible';
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  visibilityState = 'visible';
  const target = new EventTarget();
  vi.stubGlobal('addEventListener', target.addEventListener.bind(target));
  vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));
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

const open = testPages(afterEach);

const outcomeOf = (promise: Promise<void>) => {
  const it: { outcome: 'open' | 'done' | 'failed'; error?: ChatError } = { outcome: 'open' };
  promise.then(
    () => Object.assign(it, { outcome: 'done' }),
    (error: ChatError) => Object.assign(it, { outcome: 'failed', error }),
  );
  return it;
};

const inShort = ({ messages }: ChatSnapshot) =>
  lines(messages).map((line, at) => {
    const message = messages[at];
    return message?.role === 'user' && message.isWaiting ? `${line} (waits)` : line;
  });

const first = ['user: First', 'assistant: re: First'];
const second = ['user: Second', 'assistant: re: Second'];
const cancelled = ['user: First', 'assistant: re: First (cancelled)'];

/** A page whose first message is being answered. The model ends an answer once the test says so. */
async function midAnswer(follow: boolean, options?: ChatEndpointOptions) {
  const { script, answer } = answersOnCue();
  const server = await open(script, options, undefined, 'support');
  const page = server.openPage({ follow });
  await settle();
  await page.chat.send('First');
  await settle();
  const { chat, history } = page;
  const shown = () => inShort(chat.getSnapshot());
  expect(shown()).toEqual(first);
  /** That the page shows what one shows that is loaded now, and never had a message twice. */
  const agrees = async () => {
    const fresh = server.openPage();
    await settle();
    expect(chat.getSnapshot().messages).toEqual(fresh.chat.getSnapshot().messages);
    for (const { messages } of history) {
      const said = lines(messages).filter((line) => line.startsWith('user'));
      expect(new Set(said).size).toBe(said.length);
    }
  };
  /** Until the test ends that, the `trouble` is all that comes of a message, a stop, or a look. */
  const spoil = (method: 'POST' | 'DELETE' | 'GET', trouble: Trouble) => {
    const { server: before } = server.line;
    server.line.server = (request) =>
      request.method === method && (method === 'GET' || !request.headers.has('last-event-id'))
        ? trouble(request, before)
        : before(request);
    return () => {
      server.line.server = before;
    };
  };
  /** How often it was sent. */
  const posts = (text: string) =>
    server.line.starts().filter(({ payload }) => payload.text === text).length;
  return { ...server, ...page, answer, script, shown, agrees, posts, spoil };
}

describe.each([true, false])('a message during a run, with follow: %s', (follow) => {
  test('the answer to it never comes: the chat says that it is there', async () => {
    const { chat, line, shown, answer, posts, agrees } = await midAnswer(follow);
    line.next('POST', answerStuck);
    const sent = [outcomeOf(chat.send('Second')), outcomeOf(chat.send('Third'))];
    // One that has the line of the chat knows at once. The other one gives up on the answer.
    await pass(follow ? 1 : MINUTE);
    expect(sent.map(({ outcome }) => outcome)).toEqual(['done', 'done']);
    expect(shown()).toEqual([...first, 'user: Second (waits)', 'user: Third (waits)']);
    for (const text of ['First', 'Second', 'Third']) answer(text);
    await pass(SECOND);
    expect(chat.getSnapshot().status).toBe('ready');
    expect(['Second', 'Third'].map(posts)).toEqual([follow ? 1 : 2, 1]);
    await agrees();
  });

  test('the answer to it cannot be read: the page asks the chat', async () => {
    // A page that reads only the run learns too late that this has the message.
    const whenBusy = follow ? 'steer' : 'queue';
    const { chat, line, shown, answer, agrees } = await midAnswer(follow, { whenBusy });
    line.next('POST', cutAfter(0));
    const sent = outcomeOf(chat.send('Second'));
    await settle();
    expect(sent.outcome).toBe('done');
    answer('First');
    answer('Second');
    await pass(MINUTE);
    expect(shown()).toEqual([...first, ...second]);
    expect(chat.getSnapshot().status).toBe('ready');
    await agrees();
  });

  test('its server is gone, and the next one is not there at once', async () => {
    const { chat, line, shown, answer, restart, script, agrees } = await midAnswer(follow);
    const sent = outcomeOf(chat.send('Second'));
    await settle();
    expect(sent.outcome).toBe('done');
    line.next('POST', answers(502));
    line.next('POST', answerLost);
    await restart(script);
    answer('Second');
    await pass(MINUTE);
    expect(shown()).toEqual([...cancelled, ...second]);
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready' });
    await agrees();
  });

  test('its server is gone, and in the next one another run takes it', async () => {
    const options = { whenBusy: 'steer' } as const;
    const { chat, line, shown, answer, restart, script, agrees } = await midAnswer(follow, options);
    chat.send('Second');
    await settle();
    line.next('POST', cutAfter(0));
    line.down();
    const { app } = await restart(script);
    await app.start(
      { name: 'chat.user-message', payload: { text: 'From a job' } },
      { contextId: '42' },
    );
    await pass(10 * SECOND);
    answer('From a job');
    answer('Second');
    await pass(MINUTE);
    expect(shown()).toEqual([
      ...cancelled,
      'user: From a job',
      'assistant: re: From a job',
      ...second,
    ]);
    await agrees();
  });

  test('its server is gone, and the page is closed: it is still brought to the next one', async () => {
    const { chat, answer, restart, script, posts, openPage, spoil } = await midAnswer(follow);
    await chat.send('Second');
    await restart(script);
    const heal = spoil('POST', answers(502));
    await vi.waitFor(() => expect(posts('Second')).toBe(2));
    chat.close();
    await pass(5 * SECOND);
    heal();
    answer('Second');
    await pass(MINUTE);
    const later = openPage();
    await settle();
    expect(inShort(later.chat.getSnapshot())).toEqual([...cancelled, ...second]);
  });

  test('and what that says cannot be read: it has arrived', async () => {
    const { chat, answer, restart, script, shown, spoil, line } = await midAnswer(follow);
    const sent = outcomeOf(chat.send('Second'));
    await settle();
    await restart(script);
    const heal = spoil('POST', answers(502));
    await pass(5 * SECOND);
    chat.close();
    heal();
    line.next('POST', cutAfter(0));
    answer('Second');
    await pass(MINUTE);
    expect(sent.outcome).toBe('done');
    expect(shown().at(-1)).toMatch(/^user: Second/);
    expect(chat.getSnapshot().error).toBeUndefined();
    chat.reload();
    await settle();
    expect(shown()).toEqual([...cancelled, ...second]);
  });

  test('its server is gone, and the user stops it before the next one has it', async () => {
    const { chat, shown, restart, script, posts, line, spoil } = await midAnswer(follow);
    await chat.send('Second');
    await restart(script);
    const heal = spoil('POST', answers(502));
    await pass(5 * SECOND);
    expect(shown()).toEqual([...cancelled, 'user: Second (waits)']);
    const stopped = chat.stop();
    await pass(SECOND);
    await stopped;
    heal();
    const { length } = line.starts();
    await pass(2 * MINUTE);
    expect(shown()).toEqual(cancelled);
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready' });
    expect(line.starts()).toHaveLength(length);
    expect(posts('Second')).toBeGreaterThan(1);
  });

  test('a stop that did not work is not taken for one that did', async () => {
    const { chat, shown, answer, restart, script, spoil, line } = await midAnswer(follow);
    spoil('POST', slow(2 * SECOND));
    chat.send('Second');
    await settle();
    line.next('DELETE', answers(401));
    line.next('DELETE', answers(401));
    await expect(chat.stop()).rejects.toMatchObject({ status: 401 });
    await pass(3 * SECOND);
    expect(shown()).toEqual([...first, 'user: Second (waits)']);
    line.clear();
    await restart(script);
    const heal = spoil('POST', answers(502));
    await pass(5 * SECOND);
    heal();
    answer('Second');
    await pass(MINUTE);
    expect(shown()).toEqual([...cancelled, ...second]);
  });

  test('it is not sent when the run that it waits for could not be stopped', async () => {
    const { chat, shown, spoil, posts, answer } = await midAnswer(follow);
    const heal = spoil('DELETE', answers(502));
    const stopped = outcomeOf(chat.stop());
    const sent = outcomeOf(chat.send('Second'));
    await pass(2 * MINUTE);
    const failed = { outcome: 'failed', error: { kind: 'disconnected' } };
    expect([stopped, sent]).toMatchObject([failed, failed]);
    heal();
    answer('First');
    await pass(MINUTE);
    expect(posts('Second')).toBe(0);
    expect(shown()).toEqual(first);
  });

  test('the login expires before the next one: what waits stays', async () => {
    const { chat, line, shown, answer, agrees } = await midAnswer(follow);
    await chat.send('Second');
    await settle();
    line.next('POST', answers(401));
    await expect(chat.send('Third')).rejects.toMatchObject({ status: 401 });
    expect(shown()).toEqual([...first, 'user: Second (waits)']);
    expect(chat.getSnapshot()).toMatchObject({ status: 'running', error: { status: 401 } });
    answer('First');
    answer('Second');
    await pass(SECOND);
    expect(shown()).toEqual([...first, ...second]);
    expect(chat.getSnapshot().status).toBe('ready');
    await agrees();
  });

  test('nobody knows whether it has arrived, and the page is closed: its promise ends', async () => {
    const { chat, shown, spoil } = await midAnswer(follow);
    spoil('POST', noAnswer);
    spoil('DELETE', noAnswer);
    const sent = outcomeOf(chat.send('Second'));
    await settle();
    const stopped = outcomeOf(chat.stop());
    chat.close();
    await pass(3 * MINUTE);
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'disconnected' } });
    expect(stopped).toMatchObject({ outcome: 'failed', error: { kind: 'disconnected' } });
    expect(shown()).toEqual(first);
  });

  test('it was stopped, and never arrived, and the page is closed: it is not there', async () => {
    const { chat, shown, spoil } = await midAnswer(follow);
    spoil('POST', noAnswer);
    const sent = outcomeOf(chat.send('Second'));
    await settle();
    chat.stop();
    chat.close();
    await pass(3 * MINUTE);
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'disconnected' } });
    expect(shown()).toEqual(first);
  });
});

test('its answer cannot be read, and the line is back only when another run has it', async () => {
  const options = { whenBusy: 'steer' } as const;
  const { chat, line, shown, answer, agrees, history } = await midAnswer(true, options);
  line.next('POST', cutAfter(0));
  line.next('GET', slow(5 * SECOND));
  const sent = outcomeOf(chat.send('Second'));
  line.cut();
  await pass(SECOND);
  expect(sent.outcome).toBe('done');
  answer('First');
  answer('Second');
  await pass(MINUTE);
  expect(shown()).toEqual([...first, ...second]);
  expect(chat.getSnapshot().status).toBe('ready');
  // It was there twice until the page had asked: nothing said that the two are one.
  history.length = 0;
  await agrees();
});

test('a page that lost sight of the chat while it was sending looks for what came of it', async () => {
  const { chat, line, shown, answer, spoil } = await midAnswer(true);
  answer('First');
  await settle();
  const heal = spoil('GET', answers(502));
  line.cut();
  await pass(70 * SECOND);
  expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: { status: 502 } });
  line.next('POST', noAnswer);
  const sent = outcomeOf(chat.send('Second'));
  await pass(25 * SECOND);
  heal();
  answer('Second');
  await pass(10 * SECOND);
  expect(sent.outcome).toBe('done');
  expect(shown()).toEqual([...first, ...second]);
  expect(chat.getSnapshot().status).toBe('ready');
});

test('a message that is sent again and arrives stays there when the chat cannot be loaded', async () => {
  const { chat, line, shown, answer, spoil, restart, script } = await midAnswer(true);
  await chat.send('Second');
  await restart(script);
  const heal = spoil('POST', answers(502));
  await pass(5 * SECOND);
  heal();
  const healAll = spoil('GET', answers(502));
  line.cut();
  answer('Second');
  await pass(2 * MINUTE);
  expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: { status: 502 } });
  expect(shown()).toEqual([...cancelled, 'user: Second (waits)']);
  healAll();
  await pass(MINUTE);
  expect(shown()).toEqual([...cancelled, ...second]);
});

test('something in between says that all is well: it has not arrived', async () => {
  const { chat, spoil, shown } = await midAnswer(false);
  await chat.stop();
  spoil('POST', async () => new Response(null, { status: 204 }));
  await expect(chat.send('Second')).rejects.toMatchObject({ kind: 'refused' });
  expect(shown()).toEqual(cancelled);
});

test('a page that is closed as soon as its message waits asks for nothing more', async () => {
  const { openPage, line, answer } = await midAnswer(false);
  // It was loaded before, and does not know of the run.
  const { server: before } = line;
  line.server = async () => Response.json({ messages: [], after: 'x//' });
  const { chat } = openPage();
  await settle();
  line.server = before;
  chat.subscribe(() => {
    if (inShort(chat.getSnapshot()).includes('user: Second (waits)')) chat.close();
  });
  const sent = outcomeOf(chat.send('Second'));
  const asked = line.asked.length;
  await settle();
  expect(sent.outcome).toBe('done');
  expect(line.asked.slice(asked).map(({ method }) => method)).toEqual(['POST']);
  for (const text of ['First', 'Second']) answer(text);
  await settle();
  const later = openPage();
  await settle();
  expect(inShort(later.chat.getSnapshot())).toEqual([...first, ...second]);
});

test('what was stopped is given back before the next message is sent', async () => {
  const { script } = answersOnCue();
  const { openPage, line } = await open(script);
  const [one, two] = [openPage(), openPage()];
  await settle();
  // The other page does not know that something goes on.
  await one.chat.send('First');
  line.next('POST', answers(429));
  const second = outcomeOf(two.chat.send('Second'));
  await settle();
  two.chat.stop();
  line.next('GET', answers(502));
  const third = outcomeOf(two.chat.send('Third'));
  await pass(5 * SECOND);
  expect(second).toMatchObject({ outcome: 'failed', error: { kind: 'stopped' } });
  expect(third.outcome).toBe('done');
  expect(inShort(two.chat.getSnapshot())).toEqual(['user: First', 'user: Third (waits)']);
});

test('a server that says goodbye takes nothing back that waits', async () => {
  const { app, chat, shown, answer, restart, script, history } = await midAnswer(true);
  await chat.send('Second');
  history.length = 0;
  await app.stop();
  await settle();
  expect(shown()).toEqual([...cancelled, 'user: Second (waits)']);
  await restart(script);
  answer('Second');
  await pass(MINUTE);
  expect(shown()).toEqual([...cancelled, ...second]);
  expect(history.some(({ error }) => error)).toBe(false);
});

test('a page reads the answer to a message that waited, also when it cannot load the chat', async () => {
  const { script, answer } = answersOnCue();
  const { openPage, line } = await open(script);
  const [one, two] = [openPage(), openPage()];
  await settle();
  await one.chat.send('First');
  const { server } = line;
  line.server = (request) =>
    request.method === 'GET' ? answers(502)(request, server) : server(request);
  await two.chat.send('Second');
  answer('First');
  await pass(SECOND);
  answer('Second');
  await pass(SECOND);
  expect(inShort(two.chat.getSnapshot())).toEqual(second);
});

test('a page that is shown again while the server is away goes on by itself', async () => {
  const { chat, line, shown, answer, spoil } = await midAnswer(true);
  answer('First');
  visibilityState = 'hidden';
  await settle();
  globalThis.dispatchEvent(new Event('visibilitychange'));
  await settle();
  expect(line.count()).toBe(0);
  const heal = spoil('GET', answers(502));
  visibilityState = 'visible';
  globalThis.dispatchEvent(new Event('visibilitychange'));
  await pass(5 * SECOND);
  heal();
  await pass(MINUTE);
  expect(line.count()).toBe(1);
  expect(shown()).toEqual(first);
  expect(chat.getSnapshot().status).toBe('ready');
});

test('a look that gets no answer is not the last one when a message waits', async () => {
  const { chat, line, shown, answer } = await midAnswer(false);
  await chat.send('Second');
  line.next('GET', noAnswer);
  answer('First');
  answer('Second');
  await pass(MINUTE);
  expect(shown()).toEqual([...first, ...second]);
  expect(chat.getSnapshot().status).toBe('ready');
});

test('a message that began to wait on a line of its own is sent again on a new one', async () => {
  const { openPage, restart, script, answer } = await midAnswer(true);
  const { chat } = openPage();
  await settle();
  await chat.send('Second');
  await settle();
  answer('Second');
  await restart(script);
  await pass(10 * SECOND);
  expect(inShort(chat.getSnapshot())).toEqual([...cancelled, ...second]);
  expect(chat.getSnapshot().status).toBe('ready');
});

test('a page in the background keeps its line until what it has sent is there', async () => {
  const { chat, line, shown, answer, restart, script } = await midAnswer(true);
  await chat.send('Second');
  visibilityState = 'hidden';
  globalThis.dispatchEvent(new Event('visibilitychange'));
  for (let n = 0; n < 3; n += 1) line.next('POST', answers(502));
  await restart(script);
  answer('Second');
  await pass(MINUTE);
  expect(shown()).toEqual([...cancelled, ...second]);
  expect(line.count()).toBe(0);
});

test('the error of a run goes when the next one begins', async () => {
  const script: ModelScript = [{ text: 'Hel', error: new Error('model is down') }, 'Hello.'];
  const { app, openPage } = await open(script);
  const { chat, history, untilStatus } = openPage({ follow: true });
  await settle();
  await chat.send('First');
  await untilStatus('failed');
  history.length = 0;
  await app.start({ name: 'chat.user-message', payload: { text: 'Second' } }, { contextId: '42' });
  await untilStatus('ready');
  expect(history[0]?.status).toBe('running');
  expect(history.some(({ error }) => error)).toBe(false);
});
