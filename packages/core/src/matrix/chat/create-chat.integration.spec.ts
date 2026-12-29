// @vitest-environment node
import { setMaxListeners } from 'node:events';
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { subAgentTool } from '../loop-agent/sub-agent-tool.js';
import { Tool } from '../tool.js';
import { withoutSubAgents } from './chat-history.spec-helper.js';
import type { ChatMessage, ChatToolPart } from './chat-message.js';
import { type ChatSnapshot, createChat } from './create-chat.js';
import { AssistantMessage, UserMessage } from './events.js';
import { userMessage } from './page-events.js';
import { gate, refunds } from './support-chat.spec-helper.js';
import {
  answerLost,
  answers,
  answersPage,
  cutAfter,
  lines,
  lostOnTheWay,
  testPages,
} from './test-page.spec-helper.js';

const open = testPages(afterEach);

const calls = ({ messages }: ChatSnapshot): ChatToolPart[] =>
  messages.flatMap(({ parts }) => [...parts]).filter((part) => part.type === 'tool-call');

const ids = (messages: ReadonlyArray<ChatMessage>) => messages.map(({ id }) => id);

/** What a page shows that is opened now: what the server has. */
const reloaded = async ({ openPage }: Pick<Awaited<ReturnType<typeof open>>, 'openPage'>) => {
  const page = openPage();
  const snapshot = await page.until(({ status }) => status !== 'loading' && status !== 'running');
  page.leave();
  return snapshot;
};

// Node has no window: this is what `addEventListener` of a page does.
const target = new EventTarget();
setMaxListeners(0, target);
vi.stubGlobal('addEventListener', target.addEventListener.bind(target));
vi.stubGlobal('dispatchEvent', target.dispatchEvent.bind(target));

/** The user comes back to the page. */
const focus = () => globalThis.dispatchEvent(new Event('focus'));

/** The user comes back, and the page has looked at the server: it only looks again after that. */
const looked = async (asked: ReadonlyArray<unknown>) => {
  const { length } = asked;
  await vi.waitFor(() => {
    focus();
    expect(asked.length).toBeGreaterThan(length + 1);
  });
};

describe('createChat', () => {
  test('loads the chat, sends, and shows the answer as it is written', async () => {
    const { opened, open: goOn } = gate();
    const server = await open([{ text: ['Hel', 'lo.'], waitFor: opened }, 'Bye.']);
    const { chat, history, untilSays, untilStatus, lines: shown } = server.openPage();
    expect(chat.getSnapshot()).toEqual({ messages: [], status: 'loading' });
    await untilStatus('ready');

    const sent = chat.send('Hi');
    expect(chat.getSnapshot().status).toBe('running');
    expect(shown()).toEqual(['user: Hi']);
    await sent;
    const { messages } = await untilSays('Hello.');
    expect(messages[1]).toMatchObject({ parts: [{ type: 'text', streaming: true }] });

    goOn();
    const done = await untilStatus('ready');
    expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
    expect(done).not.toHaveProperty('error');
    expect(history.map(({ status }) => status)).toEqual(
      expect.arrayContaining(['running', 'ready']),
    );

    await chat.send('Go');
    await untilStatus('ready');
    expect(shown().slice(2)).toEqual(['user: Go', 'assistant: Bye.']);
    expect((await reloaded(server)).messages).toEqual(chat.getSnapshot().messages);
  });

  test('a snapshot stays the same until something changes', async () => {
    const { openPage } = await open(['Hello.']);
    const { chat, untilStatus } = openPage();
    await untilStatus('ready');
    const before = chat.getSnapshot();
    expect(chat.getSnapshot()).toBe(before);
    chat.send('Hi');
    expect(chat.getSnapshot()).not.toBe(before);
    expect(before.messages).toEqual([]);
    expectTypeOf(chat.getSnapshot).returns.toEqualTypeOf<ChatSnapshot>();
  });

  test('asks nobody before it is used, so it may be made on a server', async () => {
    const { line } = await open([]);
    const chat = createChat({ url: '/api/chat?chat=42', fetch: line.fetch });
    chat.close();
    await chat.stop();
    await chat.decide('call', true);
    expect(chat.getSnapshot()).toEqual({ messages: [], status: 'loading' });
    expect(line.asked).toEqual([]);
  });

  test('a page may send without subscribing', async () => {
    const { line } = await open(['Hello.']);
    const chat = createChat({ url: '/api/chat?chat=42', fetch: line.fetch });
    await chat.send('Hi');
    await vi.waitFor(() => expect(chat.getSnapshot().status).toBe('ready'));
    expect(lines(chat.getSnapshot().messages)).toEqual(['user: Hi', 'assistant: Hello.']);
    chat.close();
  });

  describe('a reload in the middle of an answer', () => {
    test('goes on: nothing twice, nothing missing but the deltas before it', async () => {
      const [first, second] = [gate(), gate()];
      const server = await open([
        { text: 'Let me see.', toolCalls: [{ toolName: 'nope' }], waitFor: first.opened },
        { text: 'Here it is.', waitFor: second.opened },
      ]);
      const before = server.openPage();
      await before.chat.send('Hi');
      await before.untilSays('Let me see.');
      before.leave();

      const { chat, history, until, untilSays, untilStatus } = server.openPage();
      expect(await untilStatus('running')).toMatchObject({ messages: [{ role: 'user' }] });
      first.open();
      await untilSays('Here it is.');
      second.open();
      await untilStatus('ready');
      expect(lines(chat.getSnapshot().messages)).toEqual([
        'user: Hi',
        'assistant: Let me see. [failed] Here it is.',
      ]);
      expect((await reloaded(server)).messages).toEqual(chat.getSnapshot().messages);
      // It never went back: neither to fewer messages, nor to a chat where nothing goes on.
      const counts = history.map(({ messages }) => messages.length);
      expect(counts).toEqual([...counts].sort());
      const statuses = history.map(({ status }) => status);
      expect(statuses.filter((it, at) => it !== statuses[at - 1])).toEqual(['running', 'ready']);
      expect(server.line.starts()).toHaveLength(1);
      await until(({ status }) => status === 'ready');
    });

    test('stop() stops the run that another page has started', async () => {
      const server = await open([{ text: 'Hel', waitFor: new Promise(() => {}) }]);
      const before = server.openPage();
      await before.chat.send('Hi');
      before.leave();
      const { chat, untilStatus } = server.openPage();
      await untilStatus('running');
      await chat.stop();
      expect(await untilStatus('ready')).not.toHaveProperty('error');
    });
  });

  describe('when the connection is lost', () => {
    test('in the middle of an answer, it goes on', async () => {
      const { opened, open: goOn } = gate();
      const { line, openPage } = await open([{ text: 'Hello.', waitFor: opened }]);
      const { chat, untilSays, untilStatus, lines: shown } = openPage();
      await chat.send('Hi');
      await untilSays('Hello.');
      line.down();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(chat.getSnapshot()).toMatchObject({ status: 'running' });
      line.up();
      goOn();
      await untilStatus('ready');
      expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
      expect(line.starts()).toHaveLength(1);
    });

    test.each([
      ['on the way to the server', lostOnTheWay],
      ['before its answer', answerLost],
      ['before the first byte', cutAfter(0)],
      ['in the middle of the first frame', cutAfter(12)],
      ['in a gateway', answers(502)],
      ['by a server that is stopping', answers(503, { error: 'network_stopped' })],
    ])('%s, the message is there once', async (_when, trouble) => {
      const server = await open(['Hello.']);
      const { chat, untilStatus } = server.openPage();
      await untilStatus('ready');
      server.line.next('POST', trouble);
      const sent = chat.send('Hi');
      expect(lines(chat.getSnapshot().messages)).toEqual(['user: Hi']);
      await sent;
      const { messages } = await untilStatus('ready');
      expect(lines(messages)).toEqual(['user: Hi', 'assistant: Hello.']);
      expect(server.model.requests).toHaveLength(1);
      expect(server.line.starts()).toHaveLength(2);
      expect((await reloaded(server)).messages).toEqual(messages);
    });

    test('at any byte of the answer, the page shows what the server has', async () => {
      const whole = await open([{ toolCalls: [{ toolName: 'nope' }] }, 'Hello.']);
      let size = 0;
      whole.line.next('POST', async (request, server) => {
        const text = await (await server(request)).text();
        size = new TextEncoder().encode(text).length;
        return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
      });
      await whole.openPage().chat.send('Hi');
      expect(size).toBeGreaterThan(1000);

      await Promise.all(
        Array.from({ length: 40 }, async (_, at) => {
          const server = await open([{ toolCalls: [{ toolName: 'nope' }] }, 'Hello.']);
          const { chat, untilStatus } = server.openPage();
          await untilStatus('ready');
          server.line.next('POST', cutAfter(Math.floor((size * at) / 39)));
          await chat.send('Hi');
          const { messages } = await untilStatus('ready');
          expect(lines(messages)).toEqual(['user: Hi', 'assistant: [failed] Hello.']);
          expect(server.model.requests).toHaveLength(2);
          expect((await reloaded(server)).messages).toEqual(messages);
        }),
      );
    });

    test('before its answer, and then the login expires: it has arrived all the same', async () => {
      const server = await open(['Hello.']);
      const { chat, untilStatus, lines: shown } = server.openPage();
      await untilStatus('ready');
      server.line.next('POST', answerLost);
      server.line.next('POST', answers(409, { error: 'run_id_in_use' }));
      server.line.next('GET', answers(401));
      await chat.send('Hi');
      expect(await untilStatus('failed')).toMatchObject({ error: { status: 401 } });
      chat.reload();
      await untilStatus('ready');
      expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
    });

    test('while it loads, it tries again', async () => {
      const { line, openPage } = await open([]);
      line.next('GET', lostOnTheWay);
      line.next('GET', answers(503));
      line.next('GET', cutAfter(5));
      const { history, untilStatus } = openPage();
      await untilStatus('ready');
      expect(history.every(({ error }) => error === undefined)).toBe(true);
    });
  });

  describe('a server that restarts', () => {
    test('has the chat, and takes the next message', async () => {
      const server = await open(['Hello.']);
      const { chat, untilStatus, lines: shown } = server.openPage();
      await chat.send('Hi');
      await untilStatus('ready');
      await server.restart(['Bye.']);
      await chat.send('Go');
      await untilStatus('ready');
      expect(shown().slice(2)).toEqual(['user: Go', 'assistant: Bye.']);
    });

    test('in the middle of an answer: the run failed, and the user may write again', async () => {
      const server = await open([{ text: 'Hel', waitFor: new Promise(() => {}) }]);
      const { chat, untilSays, untilStatus, lines: shown } = server.openPage();
      await chat.send('Hi');
      await untilSays('Hel');
      await server.restart(['Hello again.']);
      const { error } = await untilStatus('failed');
      expect(error).toMatchObject({ kind: 'failed', message: 'The run was cancelled: shutdown' });
      expect(shown()).toEqual(['user: Hi', 'assistant: Hel (cancelled)']);

      await chat.send('Are you there?');
      expect(await untilStatus('ready')).not.toHaveProperty('error');
      // What it had said by then is kept.
      expect(shown()).toEqual([
        'user: Hi',
        'assistant: Hel (cancelled)',
        'user: Are you there?',
        'assistant: Hello again.',
      ]);
    });
  });

  test('a server that is killed in the middle of an answer: nobody knows how the run ended', async () => {
    const server = await open([{ text: 'Hel', waitFor: new Promise(() => {}) }]);
    const { chat, untilSays, untilStatus, lines: shown } = server.openPage();
    await chat.send('Hi');
    await untilSays('Hel');
    await server.restart(['Hello again.'], { isKilled: true });
    const failed = await untilStatus('failed');
    expect(failed.error).toMatchObject({ failure: { kind: 'run-unavailable' } });
    expect(shown()).toEqual(['user: Hi']);
    await looked(server.line.asked);
    expect(chat.getSnapshot()).toBe(failed);

    await chat.send('Are you there?');
    expect(await untilStatus('ready')).not.toHaveProperty('error');
    expect(shown().slice(-1)).toEqual(['assistant: Hello again.']);
  });

  describe('stop', () => {
    const never = { text: 'Hel', waitFor: new Promise(() => {}) };

    test('ends the run, and one may write again at once', async () => {
      const server = await open([never, 'Bye.']);
      const { chat, untilSays, untilStatus, lines: shown } = server.openPage();
      await chat.send('Hi');
      await untilSays('Hel');
      const stopped = chat.stop();
      const sent = chat.send('Something else');
      expect(shown()).toEqual(['user: Hi', 'user: Something else']);
      await Promise.all([stopped, sent]);
      expect(await untilStatus('ready')).not.toHaveProperty('error');
      expect(shown()).toEqual([
        'user: Hi',
        'assistant: Hel (cancelled)',
        'user: Something else',
        'assistant: Bye.',
      ]);
      expect((await reloaded(server)).messages).toEqual(chat.getSnapshot().messages);
    });

    test('works before the server has the message', async () => {
      const { openPage, line } = await open([never]);
      const { chat, untilStatus } = openPage();
      await untilStatus('ready');
      const { opened, open: goOn } = gate();
      line.next('POST', async (request, server) => {
        await opened;
        return server(request);
      });
      chat.send('Hi');
      const stopped = chat.stop();
      await vi.waitFor(() =>
        expect(line.asked.some(({ method }) => method === 'DELETE')).toBe(true),
      );
      goOn();
      await stopped;
      await untilStatus('ready');
    });

    test('tries again when the request is lost', async () => {
      const { openPage, line } = await open([never]);
      const { chat, untilStatus } = openPage();
      await chat.send('Hi');
      line.next('DELETE', lostOnTheWay);
      await chat.stop();
      await untilStatus('ready');
    });

    test('says so when the server refuses, while the run goes on', async () => {
      const { openPage, line } = await open([never]);
      const { chat, untilStatus } = openPage();
      await chat.send('Hi');
      line.next('DELETE', answers(401));
      await expect(chat.stop()).rejects.toMatchObject({ kind: 'refused', status: 401 });
      expect(chat.getSnapshot()).toMatchObject({ status: 'running', error: { status: 401 } });
      await chat.stop();
      expect(await untilStatus('ready')).not.toHaveProperty('error');
    });

    test('says so when something else answers, such as the page of a login', async () => {
      const { openPage, line } = await open([never]);
      const { chat, untilStatus } = openPage();
      await chat.send('Hi');
      line.next('DELETE', answersPage);
      await expect(chat.stop()).rejects.toMatchObject({ kind: 'refused', status: 200 });
      expect(chat.getSnapshot()).toMatchObject({ status: 'running', error: { status: 200 } });
      await chat.stop();
      expect(await untilStatus('ready')).not.toHaveProperty('error');
    });

    test('counts for the run it was pressed for, not for the next one', async () => {
      const server = await open([never, never]);
      const [one, two] = [server.openPage(), server.openPage()];
      await two.untilStatus('ready');
      await one.chat.send('Hi');
      await one.chat.stop();
      await one.untilStatus('ready');
      await two.chat.send('And now?');
      one.chat.reload();
      await one.untilStatus('running');
      await one.chat.stop();
      await Promise.all([one.untilStatus('ready'), two.untilStatus('ready')]);
      expect(two.lines()).toEqual(['user: And now?', expect.stringContaining('(cancelled)')]);
    });

    test('stops all that a page can have sent: one run, and 100 messages that wait', async () => {
      const { openPage } = await open(() => ({ text: 'Never.', waitFor: gate().opened }));
      const { chat, untilStatus } = openPage();
      await Promise.all(Array.from({ length: 101 }, (_, index) => chat.send(`Message ${index}`)));
      const waiting = ({ messages } = chat.getSnapshot()) =>
        messages.filter((it) => it.role === 'user' && it.isWaiting);
      expect(waiting()).toHaveLength(100);

      await chat.stop();

      await untilStatus('ready');
      expect(waiting()).toEqual([]);
      expect(chat.getSnapshot()).not.toHaveProperty('error');
      expect(waiting(await reloaded({ openPage }))).toEqual([]);
    });

    test('does nothing when nothing goes on', async () => {
      const { openPage, line } = await open([]);
      const { chat, untilStatus } = openPage();
      await untilStatus('ready');
      await chat.stop();
      expect(line.asked.map(({ method }) => method)).toEqual(['GET']);
    });
  });

  test('what is sent before the server has the message before it comes after that', async () => {
    const { openPage, line } = await open(['Hello.', 'Yes?']);
    const { chat, untilStatus, lines: shown } = openPage();
    const sent = [chat.send('Hi'), chat.send('Hello?')];
    expect(shown()).toEqual(['user: Hi', 'user: Hello?']);
    expect(chat.getSnapshot().messages).toMatchObject([{ role: 'user' }, { isWaiting: true }]);
    await Promise.all(sent);
    await untilStatus('ready');
    expect(shown()).toEqual(['user: Hi', 'assistant: Hello.', 'user: Hello?', 'assistant: Yes?']);
    expect(chat.getSnapshot()).not.toHaveProperty('error');
    expect(line.starts()).toHaveLength(2);
  });

  describe('of runs that others have begun', () => {
    const says = (name: string, payload: unknown, meta = {}) =>
      `data: ${JSON.stringify({ name, payload, meta: { runId: 'run-1', contextId: '42', ...meta } })}\n\n`;
    const end = says('m4trix:run.completed', { reason: 'agent', agentId: 'a' });
    const streams =
      (...events: string[]) =>
      async () =>
        new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
    const asked = { id: 'e1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] };
    const at = '42/run-1/e1';
    const goesOn = { messages: [asked], after: at, lastEventId: at };

    test('it does not follow one again that has ended, whatever the server says', async () => {
      const { openPage, line } = await open([]);
      line.server = async (request) =>
        request.headers.has('last-event-id') ? streams(end)() : Response.json(goesOn);
      const { chat, untilStatus, lines: shown } = openPage();
      await untilStatus('ready');
      const asked = () => line.asked.map(({ lastEventId }) => lastEventId);
      expect(asked()).toEqual([null, at]);
      expect(shown()).toEqual(['user: Hi']);
      await looked(line.asked);
      expect(asked().filter((it) => it === at)).toHaveLength(1);
      chat.reload();
      await untilStatus('ready');
      expect(asked().filter((it) => it === at)).toHaveLength(2);
    });
  });

  test('shows what a sub-agent does while it is at work, also when the user looks elsewhere', async () => {
    const { opened, open: goOn } = gate();
    const research = subAgentTool('research', {
      description: 'Looks things up',
      model: scriptedModel([{ text: ['Look', 'ing.'], waitFor: opened }]),
    });
    const task = { toolName: 'research', input: { task: 'Dig' } };
    const turns = [{ toolCalls: [task] }, { toolCalls: [refunds(10)] }];
    const server = await open(turns, { children: true }, [research]);
    const { chat, until, untilStatus } = server.openPage();
    await chat.send('Hi');
    const said = (snapshot: ChatSnapshot) => lines(calls(snapshot)[0]?.messages ?? []);
    await until((snapshot) => said(snapshot).includes('assistant: Looking.'));
    expect(chat.getSnapshot().status).toBe('running');
    server.line.cut();

    goOn();
    const done = await untilStatus('awaiting-approval');
    expect(calls(done)).toMatchObject([
      { toolName: 'research', state: 'done', output: 'Looking.' },
      { toolName: 'refund' },
    ]);
    expect(said(done)).toEqual(['assistant: Looking.']);

    // Only those who follow the run see it, and a look at the server does not take it away.
    await looked(server.line.asked);
    expect(chat.getSnapshot()).toBe(done);
    expect(calls(await reloaded(server))[0]).not.toHaveProperty('messages');
  });

  test('shows three sub-agents of one call, the same to who comes back in the middle', async () => {
    const { opened, open: goOn } = gate();
    const research = subAgentTool('research', {
      description: 'Looks things up',
      model: scriptedModel(({ messages }) => {
        const topic = ['Cats', 'Dogs', 'Birds'].find((it) => JSON.stringify(messages).includes(it));
        return { text: [`${topic} `, 'sleep', '.'], waitFor: opened };
      }),
    });
    const task = AgentNetworkEvent.of('chat.task.research', UserMessage.payload);
    const team = Tool.of({ name: 'team', description: 'Looks three things up at once' })
      .input(S.Struct({}))
      .output(S.String)
      .emits([task])
      .define(async ({ run }) => {
        const about = (text: string) => run(task.make({ text }), { until: AssistantMessage });
        const answers = await Promise.all([about('Cats'), about('Dogs'), about('Birds')]);
        return answers.map(({ text }) => text).join(' ');
      });
    const server = await open(
      [{ toolCalls: [{ toolName: 'team', input: {} }] }, { toolCalls: [refunds(10)] }],
      { children: true },
      [{ ...team, agents: research.agents } as never],
    );
    const said = (snapshot: ChatSnapshot) => calls(snapshot)[0]?.messages ?? [];
    const isAtWork = (snapshot: ChatSnapshot) =>
      ['Cats', 'Dogs', 'Birds'].every((it) =>
        lines(said(snapshot)).includes(`assistant: ${it} sleep.`),
      );
    const byId = (snapshot: ChatSnapshot) =>
      [...said(snapshot)].sort((a, b) => (a.id < b.id ? -1 : 1));

    const page = server.openPage();
    await page.chat.send('Hi');
    const atWork = await page.until(isAtWork);
    expect(said(atWork)).toHaveLength(3);
    // The one loads the page, and gets what is being written at the end. The other loses the line.
    const after = server.openPage();
    await after.untilStatus('running');
    server.line.cut();

    goOn();
    const done = await page.untilStatus('awaiting-approval');
    expect(calls(done)[0]).toMatchObject({
      toolName: 'team',
      output: 'Cats sleep. Dogs sleep. Birds sleep.',
    });
    expect(said(done)).toMatchObject(Array.from({ length: 3 }, () => ({ status: 'done' })));
    expect(ids(byId(done))).toEqual(ids(byId(atWork)));
    expect(byId(await after.untilStatus('awaiting-approval'))).toEqual(byId(done));

    const { messages } = await reloaded(server);
    expect(messages).toEqual(withoutSubAgents(done.messages));
  });

  describe('approvals', () => {
    test('one is asked about, and decided', async () => {
      const server = await open([{ text: 'One moment.', toolCalls: [refunds(10)] }, 'Done.']);
      const { chat, untilStatus } = server.openPage();
      await chat.send('Refund me');
      const [asked] = calls(await untilStatus('awaiting-approval'));
      expect(asked).toMatchObject({ state: 'awaiting-approval', input: { amount: 10 } });

      const { toolCallId } = asked as ChatToolPart;
      const decided = chat.decide(toolCallId, true);
      expect(chat.getSnapshot().status).toBe('running');
      expect(calls(chat.getSnapshot())).toMatchObject([{ state: 'running', approved: true }]);
      // A double click.
      await chat.decide(toolCallId, true);
      await decided;
      const { messages } = await untilStatus('ready');
      expect(lines(messages)).toEqual(['user: Refund me', 'assistant: One moment. [done] Done.']);
      expect(server.refunded).toEqual([10]);
      expect(server.line.starts()).toHaveLength(2);
      expect((await reloaded(server)).messages).toEqual(messages);
    });

    test('two are decided at the same time', async () => {
      const server = await open([{ toolCalls: [refunds(10), refunds(20)] }, 'Half of it.']);
      const { chat, untilStatus } = server.openPage();
      await chat.send('Refund me');
      const [ten, twenty] = calls(await untilStatus('awaiting-approval'));
      const decided = Promise.all([
        chat.decide((ten as ChatToolPart).toolCallId, true),
        chat.decide((twenty as ChatToolPart).toolCallId, false, 'Too much'),
      ]);
      expect(calls(chat.getSnapshot())).toMatchObject([
        { state: 'running', approved: true },
        { state: 'refused', reason: 'Too much' },
      ]);
      await decided;
      const { messages } = await untilStatus('ready');
      expect(lines(messages)[1]).toBe('assistant: [done] [refused] Half of it.');
      expect(server.refunded).toEqual([10]);
      expect((await reloaded(server)).messages).toEqual(messages);
    });

    test('after a reload it still awaits them, and one may write something else', async () => {
      const server = await open([{ toolCalls: [refunds(10)] }, 'As you like.']);
      const before = server.openPage();
      await before.chat.send('Refund me');
      await before.untilStatus('awaiting-approval');
      before.leave();
      const { chat, untilStatus } = server.openPage();
      await untilStatus('awaiting-approval');
      await chat.send('Never mind');
      const { messages } = await untilStatus('ready');
      expect(lines(messages)).toEqual([
        'user: Refund me',
        'assistant: [refused]',
        'user: Never mind',
        'assistant: As you like.',
      ]);
    });
  });

  describe('a second tab with the same chat', () => {
    test('shows what happened in the first when the user comes to it', async () => {
      const { opened, open: goOn } = gate();
      const server = await open([{ toolCalls: [refunds(10)] }, { text: 'Done.', waitFor: opened }]);
      const [one, two] = [server.openPage(), server.openPage()];
      await two.untilStatus('ready');
      await one.chat.send('Refund me');
      const [asked] = calls(await one.untilStatus('awaiting-approval'));
      focus();
      expect(calls(await two.untilStatus('awaiting-approval'))).toMatchObject([asked]);

      await one.chat.decide((asked as ChatToolPart).toolCallId, true);
      focus();
      await two.untilStatus('running');
      goOn();
      await Promise.all([one.untilStatus('ready'), two.untilStatus('ready')]);
      expect(two.lines()).toEqual(['user: Refund me', 'assistant: [done] Done.']);
      expect(two.chat.getSnapshot().messages).toEqual(one.chat.getSnapshot().messages);
    });

    test('a decision that comes too late changes nothing, and the page catches up', async () => {
      const server = await open([{ toolCalls: [refunds(10)] }, 'As you like.']);
      const [one, two] = [server.openPage(), server.openPage()];
      await one.chat.send('Refund me');
      const [asked] = calls(await one.untilStatus('awaiting-approval'));
      const { toolCallId } = asked as ChatToolPart;
      two.chat.reload();
      await two.untilStatus('awaiting-approval');

      await one.chat.decide(toolCallId, false);
      await one.untilStatus('ready');
      await two.chat.decide(toolCallId, true);
      await two.untilStatus('ready');
      expect(server.refunded).toEqual([]);
      expect(two.lines()).toEqual(['user: Refund me', 'assistant: [refused] As you like.']);
    });

    test('looks quietly: the same messages, and no trouble with the network', async () => {
      const server = await open(['Hello.']);
      const { chat, untilStatus } = server.openPage();
      await chat.send('Hi');
      const before = await untilStatus('ready');
      const { asked } = server.line;
      const { length } = asked;

      server.line.next('GET', lostOnTheWay);
      focus();
      focus();
      await vi.waitFor(() => expect(asked).toHaveLength(length + 1));
      await looked(asked);
      expect(chat.getSnapshot()).toBe(before);
    });

    test('gets the chat again only when something has happened', async () => {
      const server = await open(['Hello.', 'Bye.']);
      const { chat, untilStatus, untilSays } = server.openPage();
      await chat.send('Hi');
      const before = await untilStatus('ready');
      chat.reload();
      await untilStatus('ready');
      const answers: Array<{ status: number; size: number }> = [];
      const { server: handler } = server.line;
      server.line.server = async (request) => {
        const response = await handler(request);
        const { length: size } = await response.clone().text();
        if (request.method === 'GET') answers.push({ status: response.status, size });
        return response;
      };
      await looked(server.line.asked);
      expect(chat.getSnapshot().messages).toBe(before.messages);
      expect(answers).toEqual(answers.map(() => ({ status: 304, size: 0 })));

      const other = server.openPage();
      await other.untilStatus('ready');
      await other.chat.send('Go');
      await other.untilStatus('ready');
      other.chat.close();
      answers.length = 0;
      focus();
      await untilSays('Bye.');
      expect(answers).toMatchObject([{ status: 200 }]);
    });

    test('follows the run that goes on, also when it has the chat already', async () => {
      const { opened, open: goOn } = gate();
      const server = await open([{ text: 'Hello.', waitFor: opened }]);
      await server.openPage().chat.send('Hi');
      const statuses: number[] = [];
      const { server: handler } = server.line;
      server.line.server = async (request) => {
        const response = await handler(request);
        if (!request.headers.has('last-event-id')) statuses.push(response.status);
        return response;
      };
      const { chat, untilStatus, lines: shown } = server.openPage();
      await untilStatus('running');
      chat.close();
      chat.reload();
      await untilStatus('running');
      expect(statuses).toEqual([200, 304]);
      goOn();
      await untilStatus('ready');
      expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
    });

    test('works with a server that has no tags', async () => {
      const server = await open(['Hello.', 'Bye.']);
      const { server: handler } = server.line;
      const tags: Array<string | null> = [];
      server.line.server = async (request) => {
        if (request.method === 'GET') tags.push(request.headers.get('if-none-match'));
        const response = await handler(request);
        const headers = new Headers(response.headers);
        headers.delete('etag');
        return new Response(response.body, { status: response.status, headers });
      };
      const { chat, untilStatus } = server.openPage();
      await chat.send('Hi');
      const before = await untilStatus('ready');
      await looked(server.line.asked);
      expect(chat.getSnapshot()).toBe(before);
      expect(new Set(tags)).toEqual(new Set([null]));
    });

    test('not while it is hidden', async () => {
      const { openPage, line } = await open([]);
      await openPage().untilStatus('ready');
      vi.stubGlobal('document', { visibilityState: 'hidden' });
      focus();
      vi.stubGlobal('document', { visibilityState: 'visible' });
      expect(line.asked).toHaveLength(1);
      focus();
      await vi.waitFor(() => expect(line.asked).toHaveLength(2));
    });

    test('finds out that the login has expired', async () => {
      const { openPage, line } = await open([]);
      const { untilStatus } = openPage();
      await untilStatus('ready');
      line.next('GET', answers(401));
      focus();
      expect(await untilStatus('failed')).toMatchObject({ error: { status: 401 } });
      await vi.waitFor(() => {
        focus();
        expect(line.asked).toHaveLength(3);
      });
      expect(await untilStatus('ready')).not.toHaveProperty('error');
    });

    test('a run that is gone is told once, not whenever the user comes back', async () => {
      const lost = {
        messages: [{ id: 'm', role: 'user', parts: [] }],
        after: '42/run-1/event-1',
        lastEventId: '42/run-1/event-1',
      };
      const { openPage, line } = await open([]);
      line.server = async (request) => {
        if (!request.headers.has('last-event-id')) return Response.json(lost);
        return new Response(
          `data: ${JSON.stringify({
            name: 'm4trix:run.failed',
            meta: { runId: 'run-1', contextId: '42' },
            payload: { error: { name: 'E', message: 'gone', kind: 'run-unavailable' } },
          })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      };
      const { chat, untilStatus } = openPage();
      const failed = await untilStatus('failed');
      expect(failed.error).toMatchObject({ kind: 'failed', failure: { kind: 'run-unavailable' } });
      await looked(line.asked);
      expect(chat.getSnapshot()).toBe(failed);
      chat.reload();
      await untilStatus('running');
      await untilStatus('failed');
    });

    test('a run that is gone, and that a server has when the user comes back, goes on', async () => {
      const { openPage, line } = await open([]);
      let position = '42/run-1/event-1';
      const says = (event: object): Response =>
        new Response(
          `data: ${JSON.stringify({ meta: { runId: 'run-1', contextId: '42' }, ...event })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      const gone = { error: { name: 'E', message: 'gone', kind: 'run-unavailable' } };
      line.server = async ({ headers }) => {
        const from = headers.get('last-event-id');
        const messages = [{ id: 'm', role: 'user', parts: [] }];
        if (!from) return Response.json({ messages, after: position, lastEventId: position });
        return from.endsWith('event-1')
          ? says({ name: 'm4trix:run.failed', payload: gone })
          : says({ name: 'm4trix:run.completed', payload: { reason: 'agent', agentId: 'a' } });
      };
      const { history, untilStatus } = openPage();
      await untilStatus('failed');
      history.length = 0;
      // Another server has taken it, and says so in the chat.
      position = '42/run-1/event-2';
      await looked(line.asked);
      expect(await untilStatus('ready')).not.toHaveProperty('error');
      expect(history.map(({ status }) => status)).toEqual(['running', 'ready']);
    });
  });

  test('a run that fails says why, and the user may write again', async () => {
    const server = await open([{ text: 'Hel', error: new Error('boom') }, 'Hello.']);
    const { chat, untilStatus, lines: shown } = server.openPage();
    await chat.send('Hi');
    const { error } = await untilStatus('failed');
    expect(error).toMatchObject({ kind: 'failed', failure: { kind: 'agent-error' } });
    expect(shown()).toEqual(['user: Hi', 'assistant: (failed)']);
    focus();
    await chat.send('Again');
    expect(await untilStatus('ready')).not.toHaveProperty('error');
    expect(shown().slice(2)).toEqual(['user: Again', 'assistant: Hello.']);
  });

  describe('a login that has expired', () => {
    test('while loading', async () => {
      const { openPage, line } = await open([]);
      line.next('GET', answers(401));
      const { chat, untilStatus } = openPage();
      const { error } = await untilStatus('failed');
      expect(error).toMatchObject({ kind: 'refused', status: 401 });
      chat.reload();
      expect(chat.getSnapshot()).toEqual({ messages: [], status: 'loading' });
      chat.reload();
      await untilStatus('ready');
      expect(line.asked).toHaveLength(2);
    });

    test('while sending: the message is given back', async () => {
      const { openPage, line } = await open(['Hello.']);
      const { chat, untilStatus, lines: shown } = openPage();
      await untilStatus('ready');
      line.next('POST', answers(401, { error: 'expired' }));
      const refused = { kind: 'refused', status: 401, code: 'expired' };
      await expect(chat.send('Hi')).rejects.toMatchObject(refused);
      expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: refused });
      expect(shown()).toEqual([]);
      await chat.send('Hi');
      expect(await untilStatus('ready')).not.toHaveProperty('error');
      expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
    });

    test('what was wrong with a message is told until the user does something', async () => {
      const { openPage, line } = await open(['Hello.']);
      const { chat, untilStatus } = openPage();
      await untilStatus('ready');
      line.next('POST', answers(413));
      await expect(chat.send('x'.repeat(100))).rejects.toMatchObject({ status: 413 });
      await looked(line.asked);
      expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: { status: 413 } });
      await chat.send('Hi');
      expect(await untilStatus('ready')).not.toHaveProperty('error');
    });

    test('in the middle of an answer: the run goes on, and so does the page after the login', async () => {
      const { opened, open: goOn } = gate();
      const { openPage, line } = await open([{ text: 'Hello.', waitFor: opened }]);
      const { chat, untilSays, untilStatus, lines: shown } = openPage();
      await chat.send('Hi');
      await untilSays('Hello.');
      line.next('POST', answers(401));
      line.cut();
      expect(await untilStatus('failed')).toMatchObject({ error: { status: 401 } });
      chat.reload();
      await untilStatus('running');
      goOn();
      await untilStatus('ready');
      expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
    });

    test('a login page in place of the chat', async () => {
      const { openPage, line } = await open([]);
      line.next(
        'GET',
        async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
      );
      expect(await openPage().untilStatus('failed')).toMatchObject({
        error: { kind: 'refused', status: 200 },
      });
    });
  });

  test('gives up on a server that stopped and stays that way', async () => {
    const { openPage, app, line } = await open([]);
    const { chat, untilStatus } = openPage();
    await untilStatus('ready');
    await app.stop();
    vi.useFakeTimers();
    try {
      const sent = chat.send('Hi').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await sent).toMatchObject({ kind: 'disconnected', code: 'network_stopped' });
      expect(line.starts()).toHaveLength(11);
    } finally {
      vi.useRealTimers();
    }
  });

  test('gives up when the server stays away: the message is given back', async () => {
    vi.useFakeTimers();
    try {
      const { openPage, line } = await open(['Hello.']);
      const { chat, untilStatus, lines: shown } = openPage();
      await untilStatus('ready');
      line.down();
      const sent = chat.send('Hi').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await sent).toMatchObject({ kind: 'disconnected' });
      expect(chat.getSnapshot()).toMatchObject({ status: 'failed', messages: [] });
      chat.reload();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(chat.getSnapshot()).toMatchObject({
        status: 'failed',
        error: { kind: 'disconnected' },
      });
      line.up();
      chat.send('Hi');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('close', () => {
    test('stops following, and the next subscriber opens it again', async () => {
      const { opened, open: goOn } = gate();
      const { openPage, line } = await open([{ text: 'Hello.', waitFor: opened }]);
      const { chat, leave, untilSays, untilStatus, lines: shown } = openPage();
      await chat.send('Hi');
      await untilSays('Hello.');
      leave();
      leave();
      const { length } = line.asked;
      const stop = chat.subscribe(() => {});
      expect(chat.getSnapshot().status).toBe('loading');
      await untilStatus('running');
      goOn();
      await untilStatus('ready');
      expect(shown()).toEqual(['user: Hi', 'assistant: Hello.']);
      // How the chat stands, and its line from there on.
      const asked = line.asked.slice(length);
      expect(asked.map(({ lastEventId }) => lastEventId !== null)).toEqual([false, true]);
      stop();
    });

    test('at once after subscribing, as React does in development', async () => {
      const { openPage } = await open(['Hello.']);
      const { chat, leave, untilStatus } = openPage();
      leave();
      chat.subscribe(() => {})();
      chat.subscribe(() => {});
      expect(await untilStatus('ready')).toEqual({ messages: [], status: 'ready' });
    });

    test('a message that was sent is still brought to the server', async () => {
      const { opened, open: goOn } = gate();
      const server = await open([{ text: 'Hello.', waitFor: opened }]);
      const { chat, leave } = server.openPage();
      server.line.next('POST', async (request, handler) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return handler(request);
      });
      const sent = chat.send('Hi');
      leave();
      await sent;
      await vi.waitFor(() => expect(server.line.count()).toBe(0));
      goOn();
      const { messages } = await reloaded(server);
      expect(lines(messages)).toEqual(['user: Hi', 'assistant: Hello.']);
    });

    test('also when only the answer to it was lost', async () => {
      const server = await open(['Hello.']);
      const { chat, leave, untilStatus } = server.openPage();
      await untilStatus('ready');
      server.line.next('POST', answerLost);
      const { opened, open: goOn } = gate();
      server.line.next('POST', async (request, handler) => {
        await opened;
        return handler(request);
      });
      const sent = chat.send('Hi');
      await vi.waitFor(() => expect(server.line.starts()).toHaveLength(2));
      leave();
      goOn();
      await sent;
      const stop = chat.subscribe(() => {});
      expect((await untilStatus('ready')).messages).toHaveLength(2);
      stop();
    });

    test('but not again and again, when it is lost', async () => {
      const { openPage, line } = await open([]);
      const { chat, leave, untilStatus } = openPage();
      await untilStatus('ready');
      line.next('POST', lostOnTheWay);
      const sent = chat.send('Hi');
      leave();
      await expect(sent).rejects.toMatchObject({ kind: 'disconnected' });
      expect(line.starts()).toHaveLength(1);
      const stop = chat.subscribe(() => {});
      expect(chat.getSnapshot()).toEqual({ messages: [], status: 'loading' });
      stop();
    });
  });

  describe('files', () => {
    test('of an input or read already, go with the message', async () => {
      const server = await open(['Nice.', 'Bye.']);
      const { chat, untilStatus } = server.openPage();
      const big = new Uint8Array(100_000).map((_, at) => at % 256);
      await chat.send('Look', {
        files: [
          new File(['hi'], 'hi.txt', { type: 'text/plain' }),
          new Blob([big]),
          { data: 'aGk=', mediaType: 'image/png' },
        ],
      });
      const { messages } = await untilStatus('ready');
      expect(messages[0]?.parts).toEqual([
        { type: 'text', text: 'Look' },
        { type: 'file', data: 'aGk=', mediaType: 'text/plain', filename: 'hi.txt' },
        {
          type: 'file',
          data: Buffer.from(big).toString('base64'),
          mediaType: 'application/octet-stream',
        },
        { type: 'file', data: 'aGk=', mediaType: 'image/png' },
      ]);
      expect((await reloaded(server)).messages).toEqual(messages);

      // An input that nothing was chosen in.
      type Files = NonNullable<Parameters<typeof chat.send>[1]>['files'];
      expectTypeOf<HTMLInputElement['files']>().toExtend<Files>();
      await chat.send('Thanks', { files: null });
      expect(server.line.starts()[1]).toEqual(userMessage('Thanks'));
    });

    test('one that cannot be read: nothing is sent', async () => {
      const { openPage, line } = await open([]);
      const { chat, untilStatus } = openPage();
      const gone = new File(['hi'], 'hi.txt');
      gone.arrayBuffer = () => Promise.reject(new DOMException('gone', 'NotReadableError'));
      await expect(chat.send('Look', { files: [gone] })).rejects.toMatchObject({
        kind: 'refused',
        message: 'A file could not be read',
      });
      await untilStatus('failed');
      expect(line.starts()).toEqual([]);
    });
  });

  test('sends its headers with every request, and works with any url', async () => {
    const chats: string[] = [];
    const server = await open([{ text: 'Hel', waitFor: new Promise(() => {}) }], {
      chatId: (request) => new URL(request.url).pathname.split('/')[3],
      auth: ({ request }) => {
        chats.push(`${request.method} ${new URL(request.url).pathname}`);
        return request.headers.get('authorization') === 'Bearer 1'
          ? { allowed: true, principal: { id: 'ada' } }
          : { allowed: false };
      },
    });
    const { chat, untilStatus } = server.openPage({
      url: '/api/chats/7',
      headers: () => ({ Authorization: 'Bearer 1' }),
    });
    await chat.send('Hi');
    await chat.stop();
    await untilStatus('ready');
    expect(chats).toEqual(['GET /api/chats/7', 'POST /api/chats/7', 'DELETE /api/chats/7']);
  });

  test('says so when what comes is no chat', async () => {
    const { openPage, line } = await open([]);
    line.next('GET', answers(200, { messages: 'none' }));
    const { chat, untilStatus } = openPage();
    expect((await untilStatus('failed')).error).toMatchObject({ kind: 'refused', status: 200 });

    line.next('POST', async () => {
      const event = { name: 'chat.text-delta', meta: {}, payload: null };
      const text = `id: 42/r/e\n\ndata: ${JSON.stringify(event)}\n\n`;
      return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
    });
    await chat.send('Hi');
    expect((await untilStatus('failed')).error).toMatchObject({
      kind: 'failed',
      cause: expect.any(TypeError),
    });
  });

  test('ids are those of the server once it has the message', async () => {
    const server = await open(['Hello.']);
    const { chat, untilStatus } = server.openPage();
    await chat.send('Hi');
    const { messages } = await untilStatus('ready');
    expect(ids(messages)).toEqual(ids((await reloaded(server)).messages));
    expect(new Set(ids(messages)).size).toBe(2);
  });
});
