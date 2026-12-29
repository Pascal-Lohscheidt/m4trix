// @vitest-environment node
/** A chat in which messages wait for their turn: what the server says of it, and what pages show. */
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { onEachWrite } from '../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import type { ModelRequest } from '../model/chat-model.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatMessage } from './chat-message.js';
import { ApprovalDecided, AssistantMessage } from './events.js';
import { type FollowedEvent, followRun } from './follow-run.js';
import { approvalDecided, type ChatStartEvent, userMessage } from './page-events.js';
import type { StoredChat } from './stored-chat.js';
import { answersOnCue, gate, refunds, saidIn, supportChat } from './support-chat.spec-helper.js';
import { lines, testPages } from './test-page.spec-helper.js';

const inShort = (messages: ReadonlyArray<ChatMessage>) =>
  lines(messages).map((line, at) => {
    const message = messages[at];
    return message?.role === 'user' && message.isWaiting ? `${line} (waits)` : line;
  });

const running: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.stop()));
});

async function serve(options: ChatEndpointOptions = {}, store?: AgentNetworkStore) {
  const { script, answer } = answersOnCue();
  const support = supportChat(script, store);
  const app = await support.network.start();
  running.push(app);
  const { fetch } = chatEndpoint(app, options);
  const ask = (
    method: string,
    { run, chat = '42', tag }: { run?: string; chat?: string; tag?: string | null } = {},
    body?: ChatStartEvent,
  ) => {
    const url = `http://test/api?chat=${chat}${run ? `&run=${run}` : ''}`;
    return fetch(
      new Request(url, {
        method,
        headers: {
          ...(tag && { 'if-none-match': tag }),
          ...(body && { 'content-type': 'application/json' }),
        },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
  };
  /** Follows a run in the background: one that `start` begins, or from `lastEventId`. */
  const follow = (start: { run?: string; text?: string; lastEventId?: string }) => {
    const events: FollowedEvent[] = [];
    const line = new AbortController();
    const read = async () => {
      const { run = 'none', text, lastEventId } = start;
      for await (const event of followRun(`http://test/api?chat=42&run=${run}`, {
        ...(text !== undefined && { start: userMessage(text) }),
        lastEventId,
        signal: line.signal,
        fetch: (url, init) => fetch(new Request(url, init)),
      })) {
        events.push(event);
      }
    };
    const done = read();
    const says = (name: string) =>
      vi.waitFor(() => expect(events.map((event) => event.name)).toContain(name));
    return {
      events,
      names: () => events.map(({ name }) => name),
      says,
      done,
      leave: () => line.abort(),
    };
  };
  const load = async () => {
    const response = await ask('GET');
    return { tag: response.headers.get('etag'), ...((await response.json()) as StoredChat) };
  };
  return { ...support, app, answer, ask, follow, load };
}

/** `First` is being answered, and those after it wait, in runs with the same names. */
async function serveWithLine(texts: string[], options?: ChatEndpointOptions) {
  const server = await serve(options);
  const first = server.follow({ run: 'First', text: 'First' });
  await vi.waitFor(() => expect(server.model.requests).toHaveLength(1));
  const waiting = [];
  for (const text of texts) {
    const run = server.follow({ run: text, text });
    await run.says('m4trix:run.queued');
    waiting.push(run);
  }
  return { ...server, first, waiting };
}

const QUEUED = 'm4trix:run.queued';

describe('chatEndpoint, with messages that wait', () => {
  test('has them at the end of the chat, and says how to follow the run that goes on', async () => {
    const { load, first, waiting, answer, follow } = await serveWithLine(['Second', 'Third']);
    const [second, third] = waiting;
    const chat = await load();
    expect(inShort(chat.messages)).toEqual([
      'user: First',
      'user: Second (waits)',
      'user: Third (waits)',
    ]);
    expect(chat.lastEventId).toMatch(/^42\/First\/[^~]/);

    // A page that was loaded now goes from one to the next.
    const page = follow({ lastEventId: chat.lastEventId });
    answer('First');
    await page.done;
    expect(page.names()).toEqual(['chat.assistant-message', 'm4trix:run.completed']);
    await second?.says('chat.text-delta');
    const next = await load();
    expect(inShort(next.messages)).toEqual([
      'user: First',
      'assistant: re: First',
      'user: Second',
      'user: Third (waits)',
    ]);
    // The same entries, by the same ids.
    expect(next.messages.map(({ id }) => id)).toEqual([
      chat.messages[0]?.id,
      expect.anything(),
      chat.messages[1]?.id,
      chat.messages[2]?.id,
    ]);
    expect(next.lastEventId).toMatch(/^42\/Second\/[^~]/);

    answer('Second');
    answer('Third');
    await Promise.all([first.done, second?.done, third?.done]);
    const { tag: _, ...done } = await load();
    expect(inShort(done.messages)).toHaveLength(6);
    expect(done).not.toHaveProperty('lastEventId');
    expect(JSON.stringify(done)).not.toContain('isWaiting');
  });

  test('says how to follow the next one when none goes on yet', async () => {
    const { opened, open } = gate();
    let isSlow = true;
    const store = onEachWrite(createInMemoryNetworkStore(), async (_event, goOn) => {
      if (isSlow) await opened;
      isSlow = false;
      await goOn();
    });
    const { network, load, follow, answer } = await serve({}, store);
    const first = follow({ run: 'First', text: 'First' });
    await vi.waitFor(() => expect(network.getRunRegistry().size()).toBe(1));
    const second = follow({ run: 'Second', text: 'Second' });
    await second.says(QUEUED);

    const { messages, lastEventId } = await load();
    expect(inShort(messages)).toEqual(['user: Second (waits)']);
    expect(lastEventId).toMatch(/^42\/Second\/~/);
    const page = follow({ lastEventId });
    await page.says(QUEUED);
    open();
    answer('First');
    answer('Second');
    await Promise.all([page.done, first.done]);
    expect(page.names()).toEqual([
      QUEUED,
      'chat.user-message',
      'chat.text-delta',
      'chat.assistant-message',
      'm4trix:run.completed',
    ]);
  });

  test('is another chat for its tag when one waits, and when one does no longer', async () => {
    const { ask, load, follow, answer, first, waiting } = await serveWithLine(['Second', 'Third']);
    const tags = [(await load()).tag];
    const isAsKnown = async () => (await ask('GET', { tag: tags.at(-1) })).status === 304;
    expect(await isAsKnown()).toBe(true);

    const fourth = follow({ run: 'Fourth', text: 'Fourth' });
    await fourth.says(QUEUED);
    expect(await isAsKnown()).toBe(false);
    tags.push((await load()).tag);
    expect(await isAsKnown()).toBe(true);

    expect((await ask('DELETE', { run: 'Third' })).status).toBe(200);
    expect(await isAsKnown()).toBe(false);
    tags.push((await load()).tag);
    expect(await isAsKnown()).toBe(true);

    // The last one that waited begins, so the newest event is another one as well.
    for (const text of ['First', 'Second', 'Fourth']) answer(text);
    await Promise.all([first.done, ...waiting.map(({ done }) => done), fourth.done]);
    expect(await isAsKnown()).toBe(false);
    tags.push((await load()).tag);
    expect(new Set(tags).size).toBe(4);
    expect(tags.at(-1)).not.toContain('~');
  });

  test('stops them: the one that is named, or all', async () => {
    const { ask, load, model, first, waiting } = await serveWithLine(['Second', 'Third', 'Fourth']);
    const [second, third, fourth] = waiting;
    expect((await ask('DELETE', { run: 'Third', chat: '43' })).status).toBe(404);
    expect((await ask('DELETE', { run: 'Third' })).status).toBe(200);
    await third?.done;
    expect(third?.events.at(-1)).toMatchObject({
      name: 'm4trix:run.cancelled',
      payload: { reason: 'requested' },
    });
    expect((await ask('DELETE', { run: 'Third' })).status).toBe(404);
    expect(inShort((await load()).messages)).toEqual([
      'user: First',
      'user: Second (waits)',
      'user: Fourth (waits)',
    ]);

    expect((await ask('DELETE')).status).toBe(200);
    await Promise.all([first.done, second?.done, fourth?.done]);
    expect(inShort((await load()).messages)).toEqual([
      'user: First',
      'assistant: re: First (cancelled)',
    ]);
    // None of them had its turn in between.
    expect(model.requests).toHaveLength(1);
    expect((await ask('DELETE')).status).toBe(404);
  });

  test('takes the id of one that waits only once', async () => {
    const { ask, load } = await serveWithLine(['Second']);
    const again = await ask('POST', { run: 'Second' }, userMessage('Second'));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'run_id_in_use' });
    expect((await load()).messages).toHaveLength(2);
  });

  test.each([
    20, 40, 60, 80,
  ])('does not say that it has one when the app stops as it comes (after %i ticks)', async (ticks) => {
    const { app, ask, load } = await serveWithLine([]);
    const asked = ask('POST', { run: 'Second' }, userMessage('Second'));
    for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
    const stopped = app.stop();
    const text = await (await asked).text();
    await stopped;
    // The place before it: nothing is stored of it.
    expect(text).toMatch(/^id: 42\/Second\/~/m);
    expect(text).toContain('"reason":"shutdown"');
    expect(inShort((await load()).messages)).toEqual(['user: First', expect.any(String)]);
  });

  test('shows messages only, and only where the endpoint has them', async () => {
    const { ask, load, waiting } = await serveWithLine(['Second']);
    expect(waiting).toHaveLength(1);
    // Nothing awaits it, but that is known once it has its turn.
    const decided = await ask('POST', { run: 'decides' }, approvalDecided('call', true));
    expect(decided.status).toBe(200);
    expect(inShort((await load()).messages)).toEqual(['user: First', 'user: Second (waits)']);
    await decided.body?.cancel();

    const without = await serveWithLine(['Second'], { events: [AssistantMessage.name] });
    expect(await without.load()).toMatchObject({ messages: [] });
  });

  test('does with a message what `whenBusy` says', async () => {
    const refusing = await serveWithLine([], { whenBusy: 'reject' });
    const refused = await refusing.ask('POST', { run: 'Second' }, userMessage('Second'));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'conversation_busy', runId: 'First' });

    // A decision interrupts nobody, a message does.
    const byEvent = await serveWithLine([], {
      whenBusy: ({ name }) => (name === ApprovalDecided.name ? 'queue' : 'interrupt'),
    });
    const second = byEvent.follow({ run: 'Second', text: 'Second' });
    await byEvent.first.done;
    expect(byEvent.first.events.at(-1)).toMatchObject({ payload: { reason: 'interrupted' } });
    byEvent.answer('Second');
    await second.done;
    expect(inShort((await byEvent.load()).messages)).toEqual([
      'user: First',
      'assistant: re: First (cancelled)',
      'user: Second',
      'assistant: re: Second',
    ]);
    // The model reads the half answer as well.
    expect(byEvent.model.requests[1]?.messages).toMatchObject([
      { role: 'user', content: 'First' },
      { role: 'assistant', content: [{ type: 'text', text: 're: First' }] },
      { role: 'user' },
    ]);
  });
});

describe('createChat, with messages that wait', () => {
  const open = testPages(afterEach);

  /** Two pages of a chat, both loaded before the first one has sent something. */
  const twoPages = async (options?: ChatEndpointOptions) => {
    const { script, answer } = answersOnCue();
    const server = await open(script, options);
    const [one, two] = [server.openPage(), server.openPage()];
    await Promise.all([one.untilStatus('ready'), two.untilStatus('ready')]);
    await one.chat.send('First');
    await one.untilSays('re: First');
    const shown = (page: typeof one) => inShort(page.chat.getSnapshot().messages);
    return { ...server, one, two, answer, shown };
  };
  const waits = ({ messages }: { messages: ReadonlyArray<ChatMessage> }) =>
    inShort(messages).join().includes('(waits)');

  test('shows that a message waits for the run of another page, then its answer, then all', async () => {
    const { two, answer, shown, openPage } = await twoPages();
    // The server has it, so the text field of the page is free again.
    await two.chat.send('Second');
    const [waiting] = (await two.until(waits)).messages;
    expect(shown(two)).toEqual(['user: Second (waits)']);
    expect(two.chat.getSnapshot().status).toBe('running');
    // What it waits for comes while it does.
    await two.untilSays('user: First');
    expect(shown(two)).toEqual(['user: First', 'user: Second (waits)']);
    answer('First');
    await two.untilSays('re: Second');
    expect(shown(two)).toEqual([
      'user: First',
      'assistant: re: First',
      'user: Second',
      'assistant: re: Second',
    ]);
    answer('Second');
    const { messages } = await two.untilStatus('ready');
    expect(shown(two)).toEqual([
      'user: First',
      'assistant: re: First',
      'user: Second',
      'assistant: re: Second',
    ]);
    // A page may use the id as a key: it is the same while the message waits, and after a reload.
    expect(messages[2]?.id).toBe(waiting?.id);
    expect((await openPage().untilStatus('ready')).messages).toEqual(messages);
  });

  /** `two` was loaded when a refund awaited its approval. The page of `one` has given it. */
  const refundOfAnotherPage = async (last: ScriptedTurn) => {
    const { opened, open: goOn } = gate();
    const { openPage } = await open([
      { toolCalls: [refunds(10)] },
      { text: 'Refunded.', waitFor: opened },
      last,
    ]);
    const one = openPage();
    await one.untilStatus('ready');
    await one.chat.send('My money back');
    await one.untilStatus('awaiting-approval');
    const two = openPage();
    const { messages } = await two.untilStatus('awaiting-approval');
    const call = messages[1]?.parts.find((part) => part.type === 'tool-call');
    await one.chat.decide(call?.toolCallId ?? '', true);
    await one.untilSays('Refunded.');
    await two.chat.send('Never mind');
    await two.until(waits);
    goOn();
    return { two, openPage };
  };

  test('shows what the run before its message did, once that is answered', async () => {
    const { two } = await refundOfAnotherPage('Too late.');
    const { messages } = await two.untilStatus('ready');
    expect(inShort(messages)).toEqual([
      'user: My money back',
      'assistant: [done] Refunded.',
      'user: Never mind',
      'assistant: Too late.',
    ]);
  });

  test('shows it as well when its own run fails, and says why that did', async () => {
    const { two, openPage } = await refundOfAnotherPage({ error: new Error('boom') });
    const { messages, error } = await two.untilStatus('failed');
    expect(error).toMatchObject({ kind: 'failed', failure: { kind: 'agent-error' } });
    expect(inShort(messages).slice(0, 3)).toEqual([
      'user: My money back',
      'assistant: [done] Refunded.',
      'user: Never mind',
    ]);
    expect((await openPage().untilStatus('ready')).messages).toEqual(messages);
  });

  test('an answer that is interrupted is no error, and the page goes on with the chat', async () => {
    const { one, two, answer, openPage } = await twoPages({ whenBusy: 'interrupt' });
    const three = openPage();
    await three.untilStatus('running');
    await two.chat.send('Second');
    for (const page of [one, three]) await page.untilSays('Second');
    answer('Second');
    for (const page of [one, two, three]) {
      const { messages } = await page.untilStatus('ready');
      expect(inShort(messages)).toEqual([
        'user: First',
        'assistant: re: First (cancelled)',
        'user: Second',
        'assistant: re: Second',
      ]);
      expect(page.history.map(({ status }) => status)).not.toContain('failed');
      expect(page.history.some(({ error }) => error)).toBe(false);
    }
  });

  test('a message that is interrupted before its turn stays in the chat, without an answer', async () => {
    const { one, two, answer, openPage, line } = await twoPages({
      whenBusy: ({ payload }) =>
        (payload as { text: string }).text === 'Third' ? 'interrupt' : 'queue',
    });
    await two.chat.send('Second');
    await two.until(waits);
    const three = openPage();
    await three.until(waits);
    const third = await line.fetch('/api/chat?chat=42&run=third', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userMessage('Third')),
    });
    await third.body?.cancel();
    answer('Third');
    for (const page of [one, two, three]) {
      await page.untilSays('Third');
      expect(inShort((await page.untilStatus('ready')).messages)).toEqual([
        'user: First',
        'assistant: re: First (cancelled)',
        'user: Second',
        'assistant: (cancelled)',
        'user: Third',
        'assistant: re: Third',
      ]);
      expect(page.history.some(({ error }) => error)).toBe(false);
    }
  });

  test('a page that is loaded now shows all of it, from one run to the next', async () => {
    const { two, answer, shown, openPage } = await twoPages();
    await two.chat.send('Second');
    await two.until(waits);
    const three = openPage();
    await three.until(waits);
    expect(shown(three)).toEqual(['user: First', 'user: Second (waits)']);
    answer('First');
    await three.untilSays('re: Second');
    expect(shown(three)).toEqual([
      'user: First',
      'assistant: re: First',
      'user: Second',
      'assistant: re: Second',
    ]);
    answer('Second');
    const { messages } = await three.untilStatus('ready');
    expect(openPage().chat.getSnapshot().messages).toEqual([]);
    const four = openPage();
    expect((await four.untilStatus('ready')).messages).toEqual(messages);
  });

  test('a line that breaks while it waits is taken up again, and nothing is sent twice', async () => {
    const { two, answer, shown, line } = await twoPages();
    await two.chat.send('Second');
    await two.untilSays('user: First');
    const cameBack = () => line.asked.filter(({ lastEventId }) => lastEventId !== null);
    const { length } = cameBack();
    line.cut();
    // Both pages, one of them to the whole chat.
    await vi.waitFor(() => expect(cameBack()).toHaveLength(length + 2), 5_000);
    answer('First');
    await two.untilSays('re: Second');
    expect(shown(two)).toEqual([
      'user: First',
      'assistant: re: First',
      'user: Second',
      'assistant: re: Second',
    ]);
    expect(line.starts()).toHaveLength(2);
  });

  /** `Second` waits, and what the models are asked is `asked`. The server can be replaced. */
  const waitingPage = async () => {
    const { script, answer } = answersOnCue();
    const asked: string[] = [];
    const counting = (request: ModelRequest) => {
      asked.push(saidIn(request));
      return script(request);
    };
    const server = await open(counting, undefined, undefined, 'support');
    const page = server.openPage();
    await page.untilStatus('ready');
    const first = await server.line.fetch('/api/chat?chat=42&run=First', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userMessage('First')),
    });
    await vi.waitFor(() => expect(asked).toEqual(['First']));
    // It answers on, but the page does not hear of it.
    first.body?.pipeTo(new WritableStream()).catch(() => {});
    await page.chat.send('Second');
    await page.until(waits);
    const shown = () => inShort(page.chat.getSnapshot().messages);
    return { ...server, ...page, answer, asked, shown, script: counting };
  };

  test('a message that waited in a server which restarts is sent again', async () => {
    const { restart, script, answer, asked, line, shown, history, untilSays, untilStatus } =
      await waitingPage();
    answer('Second');
    await restart(script);
    await untilSays('re: Second');
    const { messages } = await untilStatus('ready');
    expect(shown()).toEqual([
      'user: First',
      'assistant: re: First (cancelled)',
      'user: Second',
      'assistant: re: Second',
    ]);
    expect(asked).toEqual(['First', 'Second']);
    expect(new Set(line.starts().map(({ payload }) => payload.text))).toEqual(
      new Set(['First', 'Second']),
    );
    expect(history.some(({ error }) => error)).toBe(false);
    expect(messages.filter(({ role }) => role === 'user')).toHaveLength(2);
  });

  // Both servers have it by then. The first one answers it, and the page has its line to the other:
  // that says that the message does not wait any more, and the page asks the chat.
  test('and also when the page gets to another server, while the first one goes on', {
    timeout: 5_000,
  }, async () => {
    const { restart, script, answer, asked, history, shown, until, untilStatus, line } =
      await waitingPage();
    await restart(script, { isKilled: true });
    await vi.waitFor(() => expect(line.starts()).toHaveLength(3), 5_000);
    await until(waits);
    answer('First');
    answer('Second');
    await untilStatus('ready');
    expect(shown()).toEqual([
      'user: First',
      'assistant: re: First',
      'user: Second',
      'assistant: re: Second',
    ]);
    // Both servers had it, and one of them answered.
    expect(asked).toEqual(['First', 'Second']);
    expect(history.some(({ error }) => error)).toBe(false);
  });

  test.each([
    ['does not know yet that the server is gone', false],
    ['has tried to send it again', true],
  ])('but not when the user stops it: the page %s', async (_name, hasTried) => {
    const { app, restart, script, chat, asked, history, shown, untilStatus, line } =
      await waitingPage();
    if (hasTried) {
      await app.stop();
      await vi.waitFor(() => expect(line.starts().length).toBeGreaterThan(2), 5_000);
    }
    line.down();
    line.asked.length = 0;
    const stopped = chat.stop();
    await restart(script);
    await stopped;
    await untilStatus('ready');
    expect(shown()).toEqual(['user: First', 'assistant: re: First (cancelled)']);
    expect(line.starts()).toEqual([]);
    expect(asked).toEqual(['First']);
    expect(history.some(({ error }) => error)).toBe(false);
  });

  test('nor when the page is closed', async () => {
    const { restart, script, chat, asked, line } = await waitingPage();
    line.down();
    chat.close();
    await restart(script);
    expect(line.starts()).toHaveLength(2);
    expect(asked).toEqual(['First']);
  });

  test('stop takes it back while it waits, and stops nothing else', async () => {
    const { one, two, answer, shown, model, network } = await twoPages();
    await two.chat.send('Second');
    await two.until(waits);
    await two.chat.stop();
    // What it waited for goes on, and now the page shows that.
    await two.untilSays('First');
    expect(shown(two)).toEqual(['user: First']);
    expect(two.chat.getSnapshot().status).toBe('running');
    answer('First');
    for (const page of [one, two]) {
      await page.untilStatus('ready');
      expect(shown(page)).toEqual(['user: First', 'assistant: re: First']);
    }
    expect(model.requests).toHaveLength(1);
    await vi.waitFor(async () => {
      expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
    });
  });
});
