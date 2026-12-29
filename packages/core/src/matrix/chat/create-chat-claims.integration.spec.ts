// @vitest-environment node
/**
 * A page never claims something that is not so: not that a message is on its way when it is not, not
 * that it is lost when it is there, not that something goes on when nobody answers any more.
 * `create-chat.property.spec.ts` has the same rules for whatever may happen in any order.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ModelScript } from '../../testing/scripted-model.js';
import type { ChatError } from './chat-error.js';
import type { ChatToolPart } from './chat-message.js';
import type { ChatSnapshot } from './create-chat.js';
import { gate, refunds } from './support-chat.spec-helper.js';
import {
  answerLost,
  answerStuck,
  answers,
  cutAfter,
  lostOnTheWay,
  noAnswer,
  silentAfter,
  slow,
  testPages,
} from './test-page.spec-helper.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** A clock that the test moves. */
const pass = (millis: number) => vi.advanceTimersByTimeAsync(millis);
/** All that needs no time. */
const settle = () => pass(1);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const target = new EventTarget();
  vi.stubGlobal('addEventListener', target.addEventListener.bind(target));
  vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Its servers stop while the clock is still that of the test.
const open = testPages(afterEach);

/** The user comes back to the page. */
const focus = () => globalThis.dispatchEvent(new Event('focus'));

/** What came of it so far. */
const outcomeOf = (promise: Promise<void>) => {
  const it: { outcome: 'open' | 'done' | 'failed'; error?: ChatError } = { outcome: 'open' };
  promise.then(
    () => Object.assign(it, { outcome: 'done' }),
    (error: ChatError) => Object.assign(it, { outcome: 'failed', error }),
  );
  return it;
};

const never = { text: 'Hel', waitFor: new Promise<void>(() => {}) };

/** A page that has loaded its chat. */
const openPage = async (script: ModelScript) => {
  const server = await open(script);
  const page = server.openPage();
  await settle();
  expect(page.chat.getSnapshot().status).toBe('ready');
  const methods = () => server.line.asked.map(({ method }) => method);
  return { ...server, ...page, server, methods };
};

describe('a message that the server has', () => {
  /** What a server says that knows the run only by the chat: it cannot give its stream again. */
  const inUse = answers(409, { error: 'run_id_in_use' });

  test('stays on the page, also when nothing else can be loaded', async () => {
    const { chat, line, lines } = await openPage(['Hello.']);
    line.next('POST', answerLost);
    line.next('POST', inUse);
    line.next('GET', answers(403));
    const sent = outcomeOf(chat.send('Hi'));
    await pass(SECOND);
    expect(sent.outcome).toBe('done');
    expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: { status: 403 } });
    expect(lines()).toEqual(['user: Hi']);

    chat.reload();
    expect(lines()).toEqual(['user: Hi']);
    await settle();
    expect(chat.getSnapshot().status).toBe('ready');
    expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });

  test('stays there too when the page is closed before it is loaded', async () => {
    const { chat, line, lines } = await openPage(['Hello.']);
    line.next('POST', answerLost);
    line.next('POST', inUse);
    line.next('GET', noAnswer);
    const sent = outcomeOf(chat.send('Hi'));
    await pass(SECOND);
    chat.close();
    await settle();
    expect(sent.outcome).toBe('done');
    expect(chat.getSnapshot().status).toBe('ready');
    expect(lines()).toEqual(['user: Hi']);
    chat.reload();
    await settle();
    expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });

  describe('but that its chat does not show yet', () => {
    test('it asks again until it does', async () => {
      const { chat, line, lines, history } = await openPage(['Hello.']);
      const { server } = line;
      let isBeginning = true;
      line.server = async (request) => {
        if (request.method !== 'POST' || !isBeginning) return server(request);
        if (line.starts().length === 1) {
          setTimeout(() => {
            isBeginning = false;
            server(request);
          }, 3 * SECOND);
        }
        return inUse(request, server);
      };
      history.length = 0;
      const sent = outcomeOf(chat.send('Hi'));
      await pass(2 * SECOND);
      expect(sent.outcome).toBe('open');
      expect(chat.getSnapshot().status).toBe('running');
      await pass(10 * SECOND);
      expect(sent.outcome).toBe('done');
      expect(chat.getSnapshot().status).toBe('ready');
      expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
      for (const { messages } of history) expect(messages[0]?.role).toBe('user');
      expect(line.starts().length).toBeLessThan(8);
    });

    test('it says so when it never does, and gives it back', async () => {
      const { chat, line } = await openPage([]);
      for (let n = 0; n < 20; n += 1) line.next('POST', inUse);
      const sent = outcomeOf(chat.send('Hi'));
      await pass(2 * MINUTE);
      expect(chat.getSnapshot()).toMatchObject({
        messages: [],
        status: 'failed',
        error: { kind: 'disconnected', message: expect.stringContaining('the chat does not') },
      });
      expect(sent).toEqual({ outcome: 'failed', error: chat.getSnapshot().error });
    });

    test('and also when another run goes on', async () => {
      const { chat, line, server, lines } = await openPage([never]);
      const other = server.openPage();
      await settle();
      await other.chat.send('First');
      await settle();
      for (let n = 0; n < 20; n += 1) line.next('POST', inUse);
      const sent = outcomeOf(chat.send('Hi'));
      await pass(2 * MINUTE);
      expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'disconnected' } });
      expect(chat.getSnapshot()).toMatchObject({ status: 'running', error: sent.error });
      expect(lines()).toEqual(['user: First']);
      await other.chat.stop();
    });
  });
});

describe('a message that is not taken, because a run of somebody else goes on', () => {
  const twoPages = async () => {
    const { opened, open: goOn } = gate();
    const server = await open([{ text: 'Hello.', waitFor: opened }, 'Bye.'], {
      whenBusy: 'reject',
    });
    const [one, two] = [server.openPage(), server.openPage()];
    await settle();
    await one.chat.send('From one');
    await settle();
    return { server, one, two, goOn, texts: () => server.line.starts().length };
  };
  /** What was written before the page looked comes once it is complete. */
  const answer = ['user: From one', 'assistant: Hello.'];

  test('is given back when the page finds the run as it looks', async () => {
    const { two, goOn, texts } = await twoPages();
    focus();
    const sent = outcomeOf(two.chat.send('From two'));
    expect(two.lines()).toEqual(['user: From two']);
    await settle();
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'busy' } });
    expect(two.chat.getSnapshot()).toMatchObject({ status: 'running' });
    expect(two.chat.getSnapshot()).not.toHaveProperty('error');
    expect(two.lines()).toEqual(['user: From one']);
    goOn();
    await settle();
    expect(two.lines()).toEqual(answer);
    expect(two.chat.getSnapshot().status).toBe('ready');
    expect(texts()).toBe(2);

    await two.chat.send('From two');
    await settle();
    expect(two.lines()).toEqual([...answer, 'user: From two', 'assistant: Bye.']);
  });

  test('and when it finds it as it loads', async () => {
    const { server, texts } = await twoPages();
    const page = server.openPage();
    const sent = outcomeOf(page.chat.send('Too early'));
    await settle();
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'busy' } });
    expect(page.lines()).toEqual(['user: From one']);
    expect(texts()).toBe(2);
  });

  test('a look that takes long does not hold it up', async () => {
    const { chat, line, methods, lines } = await openPage(['Hello.']);
    line.next('GET', noAnswer);
    focus();
    const sent = outcomeOf(chat.send('Hi'));
    await pass(SECOND / 2);
    expect(methods()).toEqual(['GET', 'GET']);
    await pass(SECOND);
    expect(sent.outcome).toBe('done');
    expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });

  test('a decision about a call that others have settled meanwhile is none', async () => {
    const { chat, server } = await openPage([{ toolCalls: [refunds(1)] }, never]);
    await chat.send('Refund me');
    await settle();
    const [part] = (chat.getSnapshot().messages[1]?.parts ?? []) as ChatToolPart[];
    const other = server.openPage();
    await settle();
    await other.chat.send('Never mind');

    // It waits for the run of the other page.
    const decided = outcomeOf(chat.decide(part?.toolCallId ?? '', true));
    await pass(MINUTE);
    expect(decided.outcome).toBe('done');
    await other.chat.stop();
    await pass(SECOND);
    expect(server.refunded).toEqual([]);
    expect(chat.getSnapshot().messages).toMatchObject([
      { role: 'user' },
      { status: 'interrupted', parts: [{ state: 'refused' }] },
      { role: 'user', parts: [{ text: 'Never mind' }] },
      { status: 'cancelled' },
    ]);
  });

  test('it does not wait for ever for the end of a run that was stopped', async () => {
    const { chat, line } = await openPage([never]);
    await chat.send('Hi');
    line.next('DELETE', answers(200, { cancelled: true }));
    await chat.stop();
    const sent = outcomeOf(chat.send('Something else'));
    await pass(MINUTE);
    expect(sent.outcome).toBe('open');
    await pass(2 * MINUTE);
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'busy' } });
    expect(chat.getSnapshot()).toMatchObject({ status: 'running', messages: [{}, {}] });
    expect(line.starts()).toHaveLength(1);
  });
});

describe('when nobody answers', () => {
  const failed = { status: 'failed', error: { kind: 'disconnected' } };

  test.each([
    ['no answer comes', noAnswer],
    ['an answer has no end', silentAfter(5)],
  ])('loading ends: %s', async (_, trouble) => {
    const server = await open([]);
    for (let n = 0; n < 5; n += 1) server.line.next('GET', trouble);
    const { chat } = server.openPage();
    await pass(29 * SECOND);
    expect(chat.getSnapshot()).toEqual({ messages: [], status: 'loading' });
    await pass(2 * MINUTE);
    expect(chat.getSnapshot()).toMatchObject(failed);
    server.line.clear();
    chat.reload();
    await settle();
    expect(chat.getSnapshot()).toEqual({ messages: [], status: 'ready' });
  });

  test('a big chat may take its time, as long as something comes', async () => {
    const server = await open([]);
    const text = JSON.stringify({ messages: [] }).padEnd(10);
    server.line.next('GET', async () => {
      let at = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          await new Promise((resolve) => setTimeout(resolve, 20 * SECOND));
          if (at === text.length) return controller.close();
          controller.enqueue(new TextEncoder().encode(text[at++]));
        },
      });
      return new Response(body);
    });
    const { chat } = server.openPage();
    await pass(4 * MINUTE);
    expect(chat.getSnapshot().status).toBe('loading');
    await pass(4 * MINUTE);
    expect(chat.getSnapshot().status).toBe('ready');
    expect(server.line.asked).toHaveLength(1);
  });

  test('a message is sent again, and in the end given back', async () => {
    const { chat, line } = await openPage([]);
    for (let n = 0; n < 5; n += 1) line.next('POST', noAnswer);
    const sent = outcomeOf(chat.send('Hi'));
    await pass(2 * MINUTE);
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'disconnected' } });
    expect(chat.getSnapshot()).toMatchObject({ ...failed, messages: [] });
    expect(line.starts()).toHaveLength(2);
  });

  test('a large message has the time that it takes', async () => {
    const { chat, line, lines } = await openPage(['Nice.']);
    line.next('POST', slow(5 * MINUTE));
    const files = [{ data: 'x'.repeat(4_000_000), mediaType: 'image/png' }];
    const sent = outcomeOf(chat.send('Look', { files }));
    await pass(4 * MINUTE);
    expect(sent.outcome).toBe('open');
    await pass(2 * MINUTE);
    expect(sent.outcome).toBe('done');
    expect(lines()).toEqual(['user: Look (image/png)', 'assistant: Nice.']);
    expect(line.starts()).toHaveLength(1);
  });

  test('stop() ends, and says that it does not know', async () => {
    const { chat, line, methods, lines } = await openPage(['Hello.', 'Bye.']);
    line.next('POST', noAnswer);
    for (let n = 0; n < 20; n += 1) line.next('DELETE', noAnswer);
    const sent = outcomeOf(chat.send('Hi'));
    await settle();
    const stopped = outcomeOf(chat.stop());
    const next = outcomeOf(chat.send('Something else'));
    await pass(3 * MINUTE);
    const unknown = { outcome: 'failed', error: { kind: 'disconnected' } };
    expect(stopped).toMatchObject(unknown);
    expect(sent).toMatchObject(unknown);
    expect(next).toMatchObject(unknown);
    expect(chat.getSnapshot()).toMatchObject({ ...failed, messages: [] });
    expect(methods().filter((it) => it === 'DELETE').length).toBeLessThan(12);

    line.clear();
    chat.send('Something else');
    await settle();
    expect(lines()).toEqual(['user: Something else', 'assistant: Hello.']);
  });

  test('stop() ends too when the server is gone in the middle of an answer', async () => {
    const { chat, line } = await openPage([never]);
    await chat.send('Hi');
    line.down();
    const stopped = outcomeOf(chat.stop());
    await pass(2 * MINUTE);
    expect(stopped).toMatchObject({ outcome: 'failed', error: { kind: 'disconnected' } });
    expect(chat.getSnapshot()).toMatchObject(failed);
  });
});

test('a refusal without a body is one, too', async () => {
  const { chat, line } = await openPage([]);
  line.next('POST', async () => new Response(null, { status: 401 }));
  await expect(chat.send('Hi')).rejects.toMatchObject({ kind: 'refused', status: 401 });
});

test('a server that does not say where its stream is has the message all the same', async () => {
  const { chat, line, lines } = await openPage([]);
  line.next('POST', async (request) => {
    const meta = { runId: new URL(request.url).searchParams.get('run'), contextId: '42' };
    const event = { name: 'chat.text-delta', meta, payload: { messageId: 'm', text: 'Hel' } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  await chat.send('Hi');
  expect(lines()).toEqual(['user: Hi', 'assistant: Hel']);
});

describe('the error of the snapshot', () => {
  const shownWith = (history: ReadonlyArray<ChatSnapshot>) =>
    history.filter(({ error }) => error).map(({ status }) => status);

  test('of a run that was stopped as it failed is not shown over the next answer', async () => {
    const { opened, open: goOn } = gate();
    const turns = [{ text: 'Hel', error: new Error('boom'), waitFor: opened }, 'Bye.'];
    const { chat, history, line, lines } = await openPage(turns);
    await chat.send('Hi');
    line.next('DELETE', slow(SECOND));
    chat.stop();
    chat.send('Something else');
    goOn();
    await pass(5 * SECOND);
    expect(chat.getSnapshot().status).toBe('ready');
    expect(lines()).toEqual([
      'user: Hi',
      'assistant: (failed)',
      'user: Something else',
      'assistant: Bye.',
    ]);
    expect(shownWith(history)).toEqual([]);
  });

  test('goes when the user writes, also before the chat could be loaded', async () => {
    const server = await open(['Hello.']);
    server.line.next('GET', answers(401));
    const { chat, history, lines } = server.openPage();
    await settle();
    expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: { status: 401 } });
    history.length = 0;
    await chat.send('Hi');
    await settle();
    expect(shownWith(history)).toEqual([]);
    expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });
});

describe('after stop()', () => {
  test('a message that never arrived is not sent any more', async () => {
    const { chat, line, methods, history } = await openPage(['Hello.']);
    line.down();
    const sent = outcomeOf(chat.send('Hi'));
    await pass(5 * SECOND);
    const stopped = outcomeOf(chat.stop());
    line.up();
    history.length = 0;
    await pass(5 * MINUTE);
    expect(methods()).not.toContain('POST');
    expect(methods()).toContain('DELETE');
    expect(stopped.outcome).toBe('done');
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'stopped' } });
    expect(chat.getSnapshot()).toEqual({ messages: [], status: 'ready' });
    // The user has pressed stop, so nothing went wrong.
    for (const { error } of history) expect(error).toBeUndefined();
  });

  test('one that did arrive is stopped, and stays', async () => {
    const { chat, line, lines } = await openPage([never]);
    line.next('POST', answerStuck);
    const sent = outcomeOf(chat.send('Hi'));
    await settle();
    await chat.stop();
    await pass(MINUTE);
    expect(sent.outcome).toBe('done');
    expect(chat.getSnapshot().status).toBe('ready');
    // With what it had said until then.
    expect(lines()).toEqual(['user: Hi', 'assistant: Hel (cancelled)']);
    expect(line.starts()).toHaveLength(1);
  });

  test('one that is still waiting is given back', async () => {
    const server = await open([]);
    server.line.next('GET', slow(5 * SECOND));
    const { chat } = server.openPage();
    const sent = outcomeOf(chat.send('Hi'));
    await chat.stop();
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'stopped' } });
    expect(chat.getSnapshot()).toEqual({ messages: [], status: 'loading' });
    await pass(MINUTE);
    expect(chat.getSnapshot()).toEqual({ messages: [], status: 'ready' });
    expect(server.line.starts()).toEqual([]);
  });

  test('the page may be left: the server is still told', async () => {
    const { chat, line, leave, methods, server } = await openPage([never]);
    const kept: Array<boolean | undefined> = [];
    const { fetch } = line;
    const page = server.openPage({
      fetch: (url, init) => {
        if (init.method === 'DELETE') kept.push(init.keepalive);
        return fetch(url, init);
      },
    });
    leave();
    await page.chat.send('Hi');
    line.next('DELETE', lostOnTheWay);
    const stopped = outcomeOf(page.chat.stop());
    page.leave();
    await pass(10 * SECOND);
    expect(stopped.outcome).toBe('done');
    expect(kept).toEqual([true, true]);
    expect(methods().filter((it) => it === 'DELETE')).toHaveLength(2);
    chat.reload();
    await settle();
    expect(chat.getSnapshot()).toMatchObject({
      status: 'ready',
      messages: [{ role: 'user' }, { status: 'cancelled' }],
    });
  });
});

test('after close() nothing goes on for the page, also when somebody still looks at it', async () => {
  const { chat, line, history } = await openPage([never]);
  await chat.send('Hi');
  await settle();
  expect(chat.getSnapshot().status).toBe('running');
  chat.close();
  expect(chat.getSnapshot().status).toBe('ready');
  expect(history.at(-1)).toBe(chat.getSnapshot());
  await settle();
  expect(line.count()).toBe(0);

  chat.reload();
  chat.close();
  expect(chat.getSnapshot().status).toBe('ready');
});

describe('headers that cannot be made', () => {
  test.each([
    [
      'throws',
      () => {
        throw new Error('The session is over');
      },
    ],
    ['rejects', () => Promise.reject(new Error('The session is over'))],
    ['makes none', () => ({ 'no header': 'x' })],
  ])('fail at once, and say so: the function %s', async (_, make) => {
    const server = await open(['Hello.']);
    const isOver = { is: true };
    const headers = vi.fn((): HeadersInit | Promise<HeadersInit> => (isOver.is ? make() : {}));
    const { chat } = server.openPage({ headers });
    await settle();
    const failure = { kind: 'refused', message: expect.stringContaining('"headers" failed') };
    expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: failure });
    expect(headers).toHaveBeenCalledOnce();
    expect(server.line.asked).toEqual([]);

    const sent = outcomeOf(chat.send('Hi'));
    await settle();
    expect(sent).toMatchObject({ outcome: 'failed', error: failure });
    expect(sent.error?.cause).toBeInstanceOf(Error);
    isOver.is = false;
    await chat.send('Hi');
  });
});

describe('a server that has too much to do', () => {
  const later = (after: string) => answers(429, {}, { 'retry-after': after });

  test.each([
    ['in seconds', () => '20'],
    ['as a date', () => new Date(Date.now() + 20 * SECOND).toUTCString()],
  ])('is asked again when it says: %s', async (_, after) => {
    const { chat, line, lines } = await openPage(['Hello.']);
    line.next('POST', later(after()));
    chat.send('Hi');
    await pass(18 * SECOND);
    expect(line.starts()).toHaveLength(1);
    await pass(4 * SECOND);
    expect(line.starts()).toHaveLength(2);
    expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });

  test('is not waited for when that takes too long', async () => {
    const { chat, line } = await openPage([]);
    line.next('POST', later('3600'));
    const sent = outcomeOf(chat.send('Hi'));
    await settle();
    expect(sent).toMatchObject({ outcome: 'failed', error: { status: 429 } });
    expect(line.starts()).toHaveLength(1);
  });

  test.each(['soon', '-5', ''])('is asked again as usual when it says "%s"', async (after) => {
    const { chat, line, lines } = await openPage(['Hello.']);
    line.next('POST', later(after));
    chat.send('Hi');
    await pass(SECOND);
    expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });
});

describe('files', () => {
  /** One that takes a while to read, or to say that it cannot be read. */
  const slowFile = ({ isGone = false } = {}) => {
    const file = new File(['hi'], 'hi.txt', { type: 'text/plain' });
    const { opened, open: read } = gate();
    const bytes = file.arrayBuffer.bind(file);
    const gone = () => Promise.reject(new Error('The file is gone'));
    file.arrayBuffer = () => opened.then(isGone ? gone : bytes);
    return { file, read };
  };

  test('are shown with their message once they are read, and the text at once', async () => {
    const { chat, lines } = await openPage(['Nice.']);
    const { file, read } = slowFile();
    const sent = chat.send('Look', { files: [file, { data: 'aGk=', mediaType: 'image/png' }] });
    expect(lines()).toEqual(['user: Look (image/png)']);
    expect(chat.getSnapshot().status).toBe('running');
    read();
    await sent;
    await settle();
    expect(lines()).toEqual(['user: Look (hi.txt) (image/png)', 'assistant: Nice.']);
  });

  test('that are read after stop() go nowhere', async () => {
    const { chat, line } = await openPage([]);
    const { file, read } = slowFile();
    const sent = outcomeOf(chat.send('Look', { files: [file] }));
    await chat.stop();
    read();
    await pass(SECOND);
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'stopped' } });
    expect(line.starts()).toEqual([]);
  });

  test('that cannot be read hold up nothing that was sent after them', async () => {
    const { chat, lines } = await openPage(['Hello.']);
    const { file, read } = slowFile({ isGone: true });
    const sent = outcomeOf(chat.send('Look', { files: [file] }));
    const next = outcomeOf(chat.send('Hi'));
    await pass(SECOND);
    expect(next.outcome).toBe('open');
    read();
    await settle();
    expect(sent).toMatchObject({ outcome: 'failed', error: { kind: 'refused' } });
    expect(next.outcome).toBe('done');
    expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });
});

test('an error goes when the page finds that the chat goes on', async () => {
  const { chat, line } = await openPage([{ error: new Error('boom') }]);
  await chat.send('Hi');
  await settle();
  const { status, messages } = chat.getSnapshot();
  expect(status).toBe('failed');
  // A run that has done nothing yet that a page shows, such as one with a decision.
  line.next('GET', answers(200, { messages, lastEventId: '42/other/1' }));
  line.next('POST', noAnswer);
  focus();
  await settle();
  expect(chat.getSnapshot()).toEqual({ messages, status: 'running' });
});

test('an answer that is cut after its headers does not lose the message', async () => {
  const { chat, line, lines, history } = await openPage(['Hello.']);
  line.next('POST', cutAfter(0));
  line.next('GET', silentAfter(0));
  history.length = 0;
  const sent = outcomeOf(chat.send('Hi'));
  await pass(2 * MINUTE);
  expect(sent.outcome).toBe('done');
  expect(lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  for (const { messages } of history) expect(messages[0]?.role).toBe('user');
});
