// @vitest-environment node
/**
 * A chat over HTTP whose agent has given tasks to sub-agents in the background: what "Stop" stops, and
 * how a page stops one of the tasks.
 */
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { type ScriptedTurn, scriptedModel } from '../../testing/scripted-model.js';
import { subAgentTool } from '../loop-agent/sub-agent-tool.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import type { Chat, ChatSnapshot } from './create-chat.js';
import { ChatEventName } from './event-names.js';
import { gate, refunds } from './support-chat.spec-helper.js';
import { answers, lostOnTheWay, testPages } from './test-page.spec-helper.js';

const serve = testPages(afterEach);

const begins = (...tasks: string[]): ScriptedTurn => ({
  toolCalls: tasks.map((task) => ({ toolName: 'research', input: { task } })),
});
type Page = { readonly getSnapshot: () => Pick<ChatSnapshot, 'messages'> };
/** The call on the page whose input has this value. */
const callIn = ({ getSnapshot }: Page, value: unknown): ChatToolPart => {
  const parts = getSnapshot().messages.flatMap(({ parts: all }) => [...all]);
  const calls = parts.filter((part): part is ChatToolPart => part.type === 'tool-call');
  return calls.find(({ input }) => Object.values(input as object).includes(value)) as ChatToolPart;
};
const idIn = (page: Page, value: unknown): string => callIn(page, value).toolCallId;
/** What the page says of a task. */
const taskIn = (page: Page, task: string) => {
  const { background, output } = callIn(page, task);
  return [background, output];
};
/** What came of a task that was stopped: the sub-agent was in the middle of its answer. */
const stopped = (task: string) => [
  'failed',
  `It stopped because it was cancelled; this is what it had: About ${task}.`,
];

/** A chat whose agent gives these turns first, and then says that it has read something. */
async function open(turns: ScriptedTurn[], options?: ChatEndpointOptions) {
  const gates = new Map<string, ReturnType<typeof gate>>();
  const gateOf = (task: string) => {
    const known = gates.get(task) ?? gate();
    gates.set(task, known);
    return known;
  };
  const child = scriptedModel(({ messages }) => {
    const task = messages[0]?.content as string;
    return { text: `About ${task}.`, waitFor: gateOf(task).opened };
  });
  const description = 'Looks into a question';
  const research = subAgentTool('research', { description, model: child, background: true });
  const left = [...turns];
  const server = await serve(() => left.shift() ?? 'I have read it.', options, [research]);
  const page = server.openPage();
  const runs = () => server.network.getRunPlaces().inspect();
  return {
    ...server,
    ...page,
    /** Lets the sub-agent answer that has this task. */
    finish: (task: string) => gateOf(task).open(),
    /** `DELETE`, with `query` in place of the id of a run. */
    ends: (query: string, chat = '42') =>
      server.line.server(
        new Request(`http://test/api/chat?chat=${chat}${query}`, { method: 'DELETE' }),
      ),
    /** A page that is loaded now, once so few runs go on. */
    loaded: async (open = 0): Promise<Chat> => {
      await vi.waitFor(async () => expect(await runs()).toEqual({ open, inLine: 0 }));
      const opened = server.openPage();
      await opened.until(({ status }) => status !== 'loading');
      return opened.chat;
    },
    /** Resolves once so much waits until the agent has time. */
    inLine: (count: number) =>
      vi.waitFor(async () => expect(await runs()).toMatchObject({ inLine: count })),
  };
}

describe('DELETE of chatEndpoint', () => {
  test('stops the task of a call, and nothing else', async () => {
    const answer = gate();
    const both = [begins('cats', 'dogs'), { text: 'Wait.', waitFor: answer.opened }];
    const { chat, untilSays, untilStatus, ends, finish, loaded } = await open(both);
    await chat.send('Cats? Dogs?');
    await untilSays('Wait.');

    const response = await ends(`&call=${idIn(chat, 'cats')}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: true });
    expect(chat.getSnapshot().status).toBe('running');
    answer.open();
    await untilStatus('ready');
    finish('dogs');

    const after = await loaded();
    expect(taskIn(after, 'cats')).toEqual(stopped('cats'));
    expect(taskIn(after, 'dogs')).toEqual(['done', 'About dogs.']);
  });

  test('finds no task of a call that is over, does something else, or is not of the chat', async () => {
    const turns = [begins('cats', 'dogs'), 'Wait.', { toolCalls: [refunds(10)] }];
    const { chat, ends, finish, loaded, untilStatus } = await open(turns);
    await chat.send('Cats? Dogs?');
    await untilStatus('ready');
    finish('cats');
    const after = await loaded(1);
    expect(taskIn(after, 'cats')).toEqual(['done', 'About cats.']);
    expect(after.getSnapshot().status).toBe('awaiting-approval');

    expect((await ends(`&call=${idIn(chat, 'cats')}`)).status).toBe(404);
    expect((await ends(`&call=${idIn(after, 10)}`)).status).toBe(404);
    expect((await ends(`&call=${idIn(chat, 'dogs')}`, '43')).status).toBe(404);
    expect((await ends(`&call=${idIn(chat, 'dogs')}`)).status).toBe(200);
  });

  test('is only for those whose chat it is', async () => {
    const { line, chat, ends, untilStatus } = await open([begins('cats'), 'Wait.'], {
      auth: ({ request }) => {
        const user = request.headers.get('x-user') ?? 'ann';
        return { allowed: true, principal: { id: user } };
      },
    });
    await chat.send('Cats?');
    await untilStatus('ready');
    const asBob = new Request(`http://test/api/chat?chat=42&call=${idIn(chat, 'cats')}`, {
      method: 'DELETE',
      headers: { 'x-user': 'bob' },
    });
    expect((await line.server(asBob)).status).toBe(404);
    expect((await ends(`&call=${idIn(chat, 'cats')}`)).status).toBe(200);
  });

  test('stops the turn, and not what the agent is still to hear of a task', async () => {
    const answer = gate();
    const turns = [begins('cats'), { text: 'Wait.', waitFor: answer.opened }];
    const { chat, untilSays, untilStatus, ends, finish, inLine, loaded, model } = await open(turns);
    await chat.send('Cats?');
    await untilSays('Wait.');
    finish('cats');
    await inLine(1);
    expect((await ends('')).status).toBe(200);
    await untilStatus('ready');

    const after = await loaded();
    expect(taskIn(after, 'cats')).toEqual(['done', 'About cats.']);
    expect(after.getSnapshot().messages.at(-1)).toMatchObject({
      parts: [{ text: 'I have read it.' }],
    });
    expect(model.requests).toHaveLength(3);
  });
});

describe('chat.stop({ toolCallId })', () => {
  test('stops one task, and the page says so at once', async () => {
    const { chat, untilStatus, finish, loaded, model, line } = await open([
      begins('cats', 'dogs'),
      'Wait.',
    ]);
    await chat.send('Cats? Dogs?');
    await untilStatus('ready');
    expect(taskIn(chat, 'cats')).toEqual(['running', undefined]);

    await chat.stop({ toolCallId: idIn(chat, 'cats') });
    expect(taskIn(chat, 'cats')).toEqual(['failed', undefined]);
    expect(taskIn(chat, 'dogs')).toEqual(['running', undefined]);
    expect(chat.getSnapshot()).toMatchObject({ status: 'ready' });
    expect(line.asked.at(-1)).toMatchObject({
      method: 'DELETE',
      url: `/api/chat?chat=42&call=${idIn(chat, 'cats')}`,
    });
    // The user knows, so the model has nothing to say about it.
    expect(model.requests).toHaveLength(2);
    // A page that is loaded now also has what the model was told.
    chat.reload();
    await untilStatus('ready');
    finish('dogs');
    expect(taskIn(await loaded(), 'cats')).toEqual(stopped('cats'));
  });

  test('another page that follows the chat shows it, too', async () => {
    const { chat, untilStatus, openPage } = await open([begins('cats', 'dogs'), 'Wait.']);
    const other = openPage({ follow: true });
    await chat.send('Cats? Dogs?');
    await untilStatus('ready');
    await vi.waitFor(() => expect(taskIn(other.chat, 'cats')).toEqual(['running', undefined]));

    await chat.stop({ toolCallId: idIn(chat, 'cats') });
    await vi.waitFor(() => expect(taskIn(other.chat, 'cats')).toEqual(stopped('cats')));
    expect(taskIn(other.chat, 'dogs')).toEqual(['running', undefined]);
    await other.untilStatus('ready');
    expect(other.history.some(({ error }) => error)).toBe(false);
  });

  test('the page does not forget it when the server has yet to hear of it', async () => {
    const { chat, untilStatus, line, app, loaded } = await open([begins('cats'), 'Wait.']);
    await chat.send('Cats?');
    await untilStatus('ready');
    const before = await chatEndpoint(app).GET(new Request('http://test/api/chat?chat=42'));
    await chat.stop({ toolCallId: idIn(chat, 'cats') });

    line.next('GET', answers(200, await before.json()));
    chat.reload();
    await untilStatus('ready');
    expect(taskIn(chat, 'cats')).toEqual(['failed', undefined]);
    await loaded();
    chat.reload();
    await untilStatus('ready');
    expect(taskIn(chat, 'cats')).toEqual(stopped('cats'));
  });

  test('leaves the turn alone that goes on, whose agent hears of it before it asks again', async () => {
    const answer = gate();
    const turns = [begins('cats'), { text: 'Wait.', waitFor: answer.opened }];
    const { chat, untilSays, untilStatus, loaded } = await open(turns);
    await chat.send('Cats?');
    await untilSays('Wait.');
    await chat.stop({ toolCallId: idIn(chat, 'cats') });

    expect(chat.getSnapshot().status).toBe('running');
    expect(taskIn(chat, 'cats')).toEqual(['failed', undefined]);
    answer.open();
    await untilStatus('ready');
    expect(taskIn(chat, 'cats')[0]).toBe('failed');
    expect((await loaded()).getSnapshot().messages).toHaveLength(2);
  });

  test('shows what came of a task that was over by then', async () => {
    const { chat, untilStatus, untilSays, finish, loaded } = await open([begins('cats'), 'Wait.']);
    await chat.send('Cats?');
    await untilStatus('ready');
    finish('cats');
    await loaded();
    expect(taskIn(chat, 'cats')).toEqual(['running', undefined]);

    await chat.stop({ toolCallId: idIn(chat, 'cats') });
    await untilSays('I have read it.');
    expect(taskIn(chat, 'cats')).toEqual(['done', 'About cats.']);
  });

  test('does nothing for a call that has no task at work', async () => {
    const { chat, untilStatus, line } = await open([{ toolCalls: [refunds(10)] }]);
    await chat.send('Refund it');
    await untilStatus('awaiting-approval');
    const before = line.asked.length;
    await chat.stop({ toolCallId: idIn(chat, 10) });
    await chat.stop({ toolCallId: 'nobody' });

    expect(line.asked).toHaveLength(before);
    expect(chat.getSnapshot().status).toBe('awaiting-approval');
  });

  test('tries again when the request is lost, and says when it did not work', async () => {
    const { chat, untilStatus, line, loaded } = await open([begins('cats', 'dogs'), 'Wait.']);
    await chat.send('Cats? Dogs?');
    await untilStatus('ready');
    line.next('DELETE', lostOnTheWay);
    await chat.stop({ toolCallId: idIn(chat, 'cats') });
    expect(taskIn(chat, 'cats')[0]).toBe('failed');

    line.next('DELETE', answers(403));
    const refused = chat.stop({ toolCallId: idIn(chat, 'dogs') });
    await expect(refused).rejects.toMatchObject({ kind: 'refused', status: 403 });
    expect(taskIn(chat, 'dogs')[0]).toBe('running');
    expect(chat.getSnapshot()).toMatchObject({ status: 'failed', error: { status: 403 } });
    // Another try works, and takes the error away.
    await chat.stop({ toolCallId: idIn(chat, 'dogs') });
    expect(chat.getSnapshot().status).toBe('ready');
    expect(taskIn(await loaded(), 'dogs')).toEqual(stopped('dogs'));
  });

  test('stop() without a call stops the turn, also as the handler of a click', async () => {
    const { chat, untilSays, untilStatus, finish, loaded } = await open([
      begins('cats'),
      { text: 'Wait.', waitFor: new Promise(() => {}) },
    ]);
    await chat.send('Cats?');
    await untilSays('Wait.');
    const onClick: (event: { readonly type: string }) => unknown = chat.stop;
    await onClick({ type: 'click' });
    await untilStatus('ready');

    expect(chat.getSnapshot().messages.at(-1)).toMatchObject({ status: 'cancelled' });
    expect(taskIn(chat, 'cats')).toEqual(['running', undefined]);
    finish('cats');
    expect(taskIn(await loaded(), 'cats')).toEqual(['done', 'About cats.']);
    // A call without an id would stop the turn, so the type does not allow it.
    expectTypeOf<Chat['stop']>().toBeCallableWith({ toolCallId: 'cats' });
    // @ts-expect-error
    expectTypeOf<Chat['stop']>().toBeCallableWith({ toolCallId: undefined });
  });
});

test('the events of the endpoint may leave the end of a task out', async () => {
  const { chat, untilStatus, finish, loaded } = await open([begins('cats'), 'Wait.'], {
    names: Object.values(ChatEventName).filter((name) => name !== ChatEventName.taskFinished),
  });
  await chat.send('Cats?');
  await untilStatus('ready');
  finish('cats');
  expect(taskIn(await loaded(), 'cats')).toEqual(['running', undefined]);
  await chat.stop({ toolCallId: idIn(chat, 'cats') });
  expect(taskIn(chat, 'cats')).toEqual(['running', undefined]);
});
