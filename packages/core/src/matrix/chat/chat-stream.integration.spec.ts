// @vitest-environment node
/** The stream of a whole chat, `GET` with `Accept: text/event-stream`: what it says, and to whom. */
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ModelScript } from '../../testing/scripted-model.js';
import type { Envelope } from '../agent-network/envelope.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { breakableConnection } from '../agent-network/stores/connection.spec-helper.js';
import { onEachWrite } from '../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { openPage } from '../io/page.spec-helper.js';
import type { AcceptedRun } from '../io/types.js';
import { applyChatEvent } from './apply-chat-event.js';
import { type ChatEndpointOptions, chatEndpoint } from './chat-endpoint.js';
import type { ChatMessage, ChatToolPart } from './chat-message.js';
import { AssistantMessage } from './events.js';
import { approvalDecided, type ChatStartEvent, userMessage } from './page-events.js';
import type { StoredChat } from './stored-chat.js';
import { answersOnCue, gate, refunds, supportChat } from './support-chat.spec-helper.js';

const api = 'http://test/api';
const RUNS = 'm4trix:chat.runs';
const QUEUED = 'm4trix:run.queued';
const RECOVERED = 'm4trix:run.recovered';
const COMPLETED = 'm4trix:run.completed';
const CANCELLED = 'm4trix:run.cancelled';

const cleanUps: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
});

async function serve(
  script: ModelScript,
  {
    store,
    name,
    ...options
  }: ChatEndpointOptions & {
    store?: AgentNetworkStore;
    name?: string;
  } = {},
) {
  const support = supportChat(script, store, [], name);
  const app: RunningNetwork = await support.network.start();
  cleanUps.push(() => app.stop());
  const { fetch } = chatEndpoint(app, options);
  type About = { chat?: string; user?: string; run?: string; lastEventId?: string };
  const requestFor = (
    method: string,
    { chat = '42', user, run, lastEventId }: About,
    headers: Record<string, string>,
    body?: ChatStartEvent,
  ) =>
    new Request(`${api}?chat=${chat}${run ? `&run=${run}` : ''}`, {
      method,
      headers: {
        ...headers,
        ...(user && { 'x-user': user }),
        ...(lastEventId !== undefined && { 'last-event-id': lastEventId }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  const json = { 'content-type': 'application/json', accept: 'application/json' };
  /** Sends something without a stream of its own. */
  const send = async (event: ChatStartEvent, run: string, about: About = {}) => {
    const response = await fetch(requestFor('POST', { ...about, run }, json, event));
    return { status: response.status, body: (await response.json()) as AcceptedRun };
  };
  const load = async (about: About = {}) => {
    const response = await fetch(requestFor('GET', about, {}));
    return (await response.json()) as StoredChat;
  };
  /** Follows the whole chat. */
  const follow = async (about: About = {}) => {
    const page = openPage(fetch, requestFor('GET', about, { accept: 'text/event-stream' }));
    cleanUps.unshift(() => page.leave());
    await vi.waitFor(() => expect(page.status()).toBeDefined());
    return {
      ...page,
      says: (...names: string[]) => vi.waitFor(() => expect(page.names()).toEqual(names)),
      runs: () => page.events().find(({ name }) => name === RUNS)?.payload,
      /** What a page shows that has `messages` and follows from there. */
      shown: (messages: ReadonlyArray<ChatMessage> = []) =>
        page.events().reduce(applyChatEvent, messages),
    };
  };
  const stop = (run: string) => fetch(requestFor('DELETE', { run }, {}));
  return { ...support, app, fetch, send, load, follow, stop };
}

const ofRun = (runId: string) => (event: Envelope) => event.meta.runId === runId;
const turn = ['chat.user-message', 'chat.text-delta', 'chat.assistant-message', COMPLETED];

describe('the stream of a chat', () => {
  test('goes from one run to the next, whoever begins them', async () => {
    const { follow, send, app } = await serve(['One.', 'Two.', 'Three.']);
    const page = await follow();
    await page.says(RUNS);
    expect(page.runs()).toEqual({ running: [], waiting: [] });
    const { status, body } = await send(userMessage('Hi'), 'r1');
    expect(status).toBe(202);
    expect(body).toMatchObject({ runId: 'r1', contextId: '42' });
    await page.says(RUNS, ...turn);
    // The server itself, for a job that is done.
    await app.start({ name: 'chat.user-message', payload: { text: 'Done' } }, { contextId: '42' });
    await page.says(RUNS, ...turn, ...turn);
    // And that in another chat is nobody's business here.
    await send(userMessage('Hi'), 'r2', { chat: '43' });
    expect(page.names()).toHaveLength(9);
  });

  test('goes on where the chat was when it was loaded, also when there was nothing in it', async () => {
    const { follow, send, load } = await serve(['One.', 'Two.']);
    const empty = await load();
    expect(empty).toEqual({ messages: [], after: '42//' });
    await send(userMessage('Hi'), 'r1');
    await vi.waitFor(async () => expect((await load()).messages).toHaveLength(2));
    const one = await load();
    expect(one.after).toMatch(/^42\/r1\/./);
    await vi.waitFor(async () => expect(await load()).not.toHaveProperty('lastEventId'));
    const { messages, after } = await load();
    await send(userMessage('Go'), 'r2');
    await vi.waitFor(async () => expect((await load()).messages).toHaveLength(4));

    const whole = [RUNS, 'chat.user-message', 'chat.assistant-message', COMPLETED];
    const [fromStart, fromOne] = await Promise.all([
      follow({ lastEventId: empty.after }),
      follow({ lastEventId: after }),
    ]);
    await fromStart.says(...whole, ...whole.slice(1));
    await fromOne.says(...whole);
    const chat = await load();
    expect(fromStart.shown()).toEqual(chat.messages);
    expect(fromOne.shown(messages)).toEqual(chat.messages);
  });

  test('has the messages that wait, with what they say', async () => {
    const { script, answer } = answersOnCue();
    const { follow, send, load, stop } = await serve(script);
    const early = await follow();
    await send(userMessage('First'), 'r1');
    await early.says(RUNS, 'chat.user-message', 'chat.text-delta');
    await send(userMessage('Second'), 'r2');
    await send(userMessage('Third'), 'r3');
    await early.says(RUNS, 'chat.user-message', 'chat.text-delta', QUEUED, QUEUED);
    // Who comes later is told the same.
    const { messages, after } = await load();
    const late = await follow({ lastEventId: after });
    await late.says(RUNS, QUEUED, QUEUED);
    expect(late.runs()).toEqual({ running: ['r1'], waiting: ['r2', 'r3'] });
    expect(late.events().at(-1)).toMatchObject({
      meta: { runId: 'r3', contextId: '42' },
      payload: { position: 2, event: { name: 'chat.user-message', payload: { text: 'Third' } } },
    });
    expect(messages.slice(1)).toMatchObject([
      { runId: 'r2', isWaiting: true, parts: [{ text: 'Second' }] },
      { runId: 'r3', isWaiting: true, parts: [{ text: 'Third' }] },
    ]);
    // But for what is being written, which only those have who were there.
    expect(early.shown().filter(({ role }) => role === 'user')).toEqual(messages);
    expect(late.shown(messages)).toEqual(messages);

    await stop('r2');
    answer('First');
    answer('Third');
    await vi.waitFor(() => expect(late.events().filter(ofRun('r3')).at(-1)?.name).toBe(COMPLETED));
    const chat = await load();
    expect(chat.messages.map(({ parts }) => (parts[0] as { text: string }).text)).toEqual([
      'First',
      're: First',
      'Third',
      're: Third',
    ]);
    expect(early.shown()).toEqual(chat.messages);
    expect(late.shown(messages)).toEqual(chat.messages);
    // Said once is enough.
    const words = late.events().filter(({ name }) => name === QUEUED);
    expect(words.filter(({ payload }) => 'event' in (payload as object))).toHaveLength(2);
  });

  test('says of a message only that it waits when no other server has answered it', async () => {
    const store = createInMemoryNetworkStore({ durable: true });
    const { script, answer } = answersOnCue();
    const server = () => serve(script, { store, name: 'support' });
    const [one, other] = [await server(), await server()];
    await one.send(userMessage('First'), 'r1');
    await one.send(userMessage('Second'), 'r2');
    for (const [run, text] of [
      ['r3', 'Third'],
      ['r2', 'Second'],
      ['r4', 'Fourth'],
    ] as const) {
      await other.send(userMessage(text), run);
    }
    answer('First');
    answer('Second');
    await vi.waitFor(() => expect(other.model.requests).toHaveLength(1), { timeout: 5_000 });
    // The server that still has it finds that out only when its turn has come.
    const page = await other.follow();
    await vi.waitFor(() => expect(page.runs()).toEqual({ running: ['r3'], waiting: ['r4'] }));
    const queued = () =>
      page.events().flatMap(({ name, meta }) => (name === QUEUED ? [meta.runId] : []));
    await vi.waitFor(() => expect(queued()).toContain('r4'));
    expect(queued()).toEqual(['r4']);
  });

  test('is not to be read for a message that another server has answered', async () => {
    const store = createInMemoryNetworkStore({ durable: true });
    const { script, answer } = answersOnCue();
    const server = () => serve(script, { store, name: 'support' });
    const [one, other] = [await server(), await server()];
    await one.send(userMessage('First'), 'r1');
    for (const { send } of [other, one]) await send(userMessage('Second'), 'r2');
    expect(await other.load()).toHaveProperty('lastEventId');
    answer('First');
    answer('Second');
    await vi.waitFor(async () => expect((await one.load()).messages).toHaveLength(4));
    await vi.waitFor(async () => expect(await one.load()).not.toHaveProperty('lastEventId'));
    // The other one has yet to find out that it was before its turn.
    expect(await other.load()).toEqual(await one.load());
  });

  test('has a decision that waits, until that is taken back', async () => {
    const { opened, open } = gate();
    const store = onEachWrite(createInMemoryNetworkStore(), async ({ name, meta }, goOn) => {
      if (meta.runId === 'r2' && name === COMPLETED) await opened;
      await goOn();
    });
    const { follow, send, load, stop, refunded } = await serve(
      [{ toolCalls: [refunds(5), refunds(7)] }, 'Refunded.'],
      { store },
    );
    await send(userMessage('Two refunds, please'), 'r1');
    await vi.waitFor(async () => {
      expect((await load()).messages.at(-1)).toMatchObject({ status: 'awaiting-approval' });
      expect(await load()).not.toHaveProperty('lastEventId');
    });
    const { messages, after } = await load();
    const [five, seven] = (messages.at(-1)?.parts ?? []) as ChatToolPart[];
    const states = async () =>
      (await load()).messages.at(-1)?.parts.map((part) => (part as ChatToolPart).state);
    const page = await follow({ lastEventId: after });
    await send(approvalDecided(five?.toolCallId ?? '', true), 'r2');
    await vi.waitFor(() => expect(page.names()).toContain('chat.approval-decided'));
    const no = approvalDecided(seven?.toolCallId ?? '', false, 'Too much');
    await send(no, 'r3');
    await vi.waitFor(() => expect(page.names()).toContain(QUEUED));
    expect(page.events().at(-1)?.payload).toEqual({ position: 1, event: no });
    expect(await states()).toEqual(['running', 'refused']);
    expect(page.shown(messages)).toEqual((await load()).messages);

    await stop('r3');
    await vi.waitFor(() => expect(page.events().filter(ofRun('r3')).at(-1)?.name).toBe(CANCELLED));
    expect(await states()).toEqual(['approved', 'awaiting-approval']);
    await send(no, 'r4');
    expect(await states()).toEqual(['running', 'refused']);
    const decided = await load();
    const late = await follow({ lastEventId: decided.after });
    open();
    await vi.waitFor(() => expect(late.events().filter(ofRun('r4')).at(-1)?.name).toBe(COMPLETED));
    expect(refunded).toEqual([5]);
    expect(late.shown(decided.messages)).toEqual((await load()).messages);
  });

  test('is only for those who may read the chat', async () => {
    const { fetch, follow, send, load } = await serve(['One.', 'Two.'], {
      auth: ({ request }) => {
        const user = request.headers.get('x-user');
        return user ? { allowed: true, principal: { id: user } } : { allowed: false };
      },
    });
    const nobody = await fetch(
      new Request(`${api}?chat=42`, { headers: { accept: 'text/event-stream' } }),
    );
    expect(nobody.status).toBe(401);
    const alice = await follow({ user: 'alice' });
    const eve = await follow({ user: 'eve' });
    await send(userMessage('Hi'), 'r1', { user: 'alice' });
    await alice.says(RUNS, ...turn);
    expect(eve.names()).toEqual([RUNS]);
    const { after } = await load({ user: 'alice' });
    const stolen = await follow({ user: 'eve', lastEventId: after });
    expect(stolen.status()).toBe(404);
    expect(await stolen.done).toEqual({ error: 'position_not_found' });
    const child = await follow({ user: 'alice', chat: '' });
    expect(child.status()).toBe(400);
  });

  test('says nothing of messages that the endpoint does not show', async () => {
    const { script, answer } = answersOnCue();
    const { follow, send, load } = await serve(script, { events: [AssistantMessage] });
    await send(userMessage('First'), 'r1');
    await send(userMessage('Second'), 'r2');
    const page = await follow({ lastEventId: '42//' });
    await page.says(RUNS, QUEUED);
    expect(JSON.stringify([page.events(), await load()])).not.toContain('Second');
    answer('First');
    answer('Second');
    await page.says(
      ...[RUNS, QUEUED, 'chat.assistant-message', COMPLETED],
      ...['chat.assistant-message', COMPLETED],
    );
  });

  test('says which runs go on side by side, and the chat says that one does', async () => {
    const { script, answer } = answersOnCue();
    const { follow, send, load } = await serve(script, { whenBusy: 'parallel' });
    await send(userMessage('First'), 'r1');
    await send(userMessage('Second'), 'r2');
    answer('Second');
    const page = await follow({ lastEventId: '42//' });
    await vi.waitFor(() => expect(page.events().filter(ofRun('r2')).at(-1)?.name).toBe(COMPLETED));
    // The one that has spoken last is over, the other one is not.
    await vi.waitFor(async () => expect((await load()).lastEventId).toMatch(/^42\/r1\//));
    const late = await follow({ lastEventId: (await load()).after });
    await late.says(RUNS);
    expect(late.runs()).toEqual({ running: ['r1'], waiting: [] });
    answer('First');
    await late.says(RUNS, 'chat.assistant-message', COMPLETED);
    await vi.waitFor(async () => expect(await load()).not.toHaveProperty('lastEventId'));
  });

  test('says nothing when its page leaves before the store has failed', async () => {
    const memory = createInMemoryNetworkStore();
    const asked = gate();
    const failed = gate();
    const readContext: typeof memory.readContext = async () => {
      asked.open();
      await failed.opened;
      throw new Error('The store is down');
    };
    const logger = { error: vi.fn(), warn: vi.fn() };
    const { fetch } = await serve([], { store: { ...memory, readContext }, logger });
    const page = new AbortController();
    const headers = { accept: 'text/event-stream' };
    const answer = fetch(new Request(`${api}?chat=42`, { headers, signal: page.signal }));
    await asked.opened;
    page.abort();
    failed.open();
    expect(await (await answer).text()).not.toContain('data:');
    expect([logger.error.mock.calls, logger.warn.mock.calls]).toEqual([[], []]);
  });

  test('has a message once that a run took from another server, where it had an id of its own', async () => {
    const store = createInMemoryNetworkStore({ durable: true });
    const { script, answer } = answersOnCue();
    const server = () => serve(script, { store, name: 'support', whenBusy: 'steer' });
    const [one, other, third] = [await server(), await server(), await server()];
    await one.send(userMessage('First'), 'r1');
    // The page has sent it a second time, as it heard nothing.
    for (const { send } of [other, third]) await send(userMessage('Second'), 'r2');
    const texts = async ({ load }: typeof one) =>
      (await load()).messages.map(({ parts }) => (parts[0] as { text: string }).text);
    for (const it of [other, third]) expect(await texts(it)).toEqual(['First', 'Second']);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    answer('First');
    const taken = expect.objectContaining({ runId: 'r1', sentAs: 'r2' });
    await vi.waitFor(async () => expect((await one.load()).messages).toContainEqual(taken));
    // One of them has yet to find out that the copy of the other one was taken.
    for (const it of [other, third]) expect(await texts(it)).toEqual(await texts(one));
    answer('Second');
  });

  describe('of a run that its server has left behind', () => {
    /** The run `r1` goes on by what the store has, but nobody works on it. */
    const withLost = async () => {
      const store = createInMemoryNetworkStore();
      const { runs: _, ...withoutLedger } = store;
      const never = answersOnCue();
      const first = await serve(never.script, { store: withoutLedger });
      await first.send(userMessage('First'), 'r1');
      await vi.waitFor(async () => expect((await first.load()).messages).toHaveLength(1));
      const next = answersOnCue();
      return { ...(await serve(next.script, { store: withoutLedger })), ...next };
    };

    test('says so, and goes on with what comes after it', async () => {
      const { load, follow, send, answer } = await withLost();
      const { after, lastEventId } = await load();
      expect(lastEventId).toBe(after);
      const page = await follow({ lastEventId: after });
      await page.says(RUNS, 'm4trix:run.failed');
      expect(page.runs()).toEqual({ running: [], waiting: [] });
      expect(page.events()[1]).toMatchObject({
        meta: { runId: 'r1' },
        payload: { error: { kind: 'run-unavailable' } },
      });
      answer('Second');
      await send(userMessage('Second'), 'r2');
      await page.says(RUNS, 'm4trix:run.failed', ...turn);
      // The chat goes on, whatever became of that run.
      expect(await load()).not.toHaveProperty('lastEventId');
      const later = await follow({ lastEventId: (await load()).after });
      await later.says(RUNS);
    });

    test('says that it goes on when this server has taken it', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'Date'] });
      cleanUps.push(() => vi.useRealTimers());
      const shared = createInMemoryNetworkStore({ durable: true });
      const { store, cut } = breakableConnection(shared);
      const gone = await serve(answersOnCue().script, { store, name: 'support' });
      await gone.send(userMessage('First'), 'r1');
      await vi.waitFor(async () => expect((await gone.load()).messages).toHaveLength(1));
      cut();

      const { load, follow } = await serve(['One.'], { store: shared, name: 'support' });
      const { after } = await load();
      const page = await follow({ lastEventId: after });
      // The store knows of it, whoever has it: it is not lost.
      await page.says(RUNS);
      expect(page.runs()).toEqual({ running: ['r1'], waiting: [] });
      await vi.advanceTimersByTimeAsync(60_000);
      await page.says(RUNS, RECOVERED, RUNS, ...turn.slice(1));
      expect(page.events()[2]?.payload).toEqual({ running: ['r1'], waiting: [] });
      // Whoever comes later hears that it was taken, but it does not go on any more.
      const late = await follow({ lastEventId: after });
      await late.says(RUNS, RECOVERED, 'chat.assistant-message', COMPLETED);
    });
  });
});
