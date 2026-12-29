// @vitest-environment node
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import type { ScriptedTurn } from '../../testing/scripted-model.js';
import { scriptedModel } from '../../testing/scripted-model.js';
import type { EventMeta } from '../agent-network/agent-network-event.js';
import { storeKeyOf } from '../agent-network/history.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { DependencyLayer } from '../dependency-layer.js';
import { FetchEndpoint, type FetchHandler } from '../io/adapters/fetch-endpoint.js';
import { sseEventId } from '../io/expose.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { AuthContext, ExposeRequest } from '../io/types.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { type SubAgentTool, subAgentTool } from '../loop-agent/sub-agent-tool.js';
import type { Principal } from '../principal.js';
import {
  type ChatAuthResult,
  type ChatEndpoint,
  type ChatEndpointOptions,
  chatEndpoint,
} from './chat-endpoint.js';
import type { ChatToolPart } from './chat-message.js';
import { AssistantMessage, UserMessage } from './events.js';
import { approvalDecided, type ChatStartEvent, userMessage } from './page-events.js';
import { sseParser } from './sse-parser.js';
import type { StoredChat } from './stored-chat.js';
import { gate, refunds, supportChat } from './support-chat.spec-helper.js';

const api = 'http://test/api/chat';
const running: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((app) => app.stop()));
});

/** An endpoint for the script, and a page that asks it as `user`. */
async function serve(
  turns: ScriptedTurn[],
  options: ChatEndpointOptions = {},
  subAgents: ReadonlyArray<SubAgentTool> = [],
  store?: AgentNetworkStore,
) {
  const support = supportChat(turns, store, subAgents);
  const app = await support.network.start();
  running.push(app);
  const endpoint = chatEndpoint(app, options);
  return { ...support, app, endpoint, ...asking(endpoint) };
}

type Asking = {
  chat?: string;
  run?: string;
  user?: string;
  lastEventId?: string;
  tag?: string;
  key?: string;
};

function asking(endpoint: ChatEndpoint) {
  const ask = (
    method: string,
    { chat = '42', run, user, lastEventId, tag, key }: Asking = {},
    body?: unknown,
  ): Promise<Response> => {
    const url = new URL(api);
    if (chat) url.searchParams.set('chat', chat);
    if (run) url.searchParams.set('run', run);
    return endpoint.fetch(
      new Request(url, {
        method,
        headers: {
          ...(user && { 'x-user': user }),
          ...(lastEventId && { 'last-event-id': lastEventId }),
          ...(tag && { 'if-none-match': tag }),
          ...(key && { 'idempotency-key': key }),
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
  };
  return {
    ask,
    load: async (about?: Asking) => (await (await ask('GET', about)).json()) as StoredChat,
    send: (event: ChatStartEvent, about?: Asking) => ask('POST', about, event),
  };
}

type Asked = ReturnType<typeof asking>;

const auth: ChatEndpointOptions['auth'] = ({ request }) => {
  const user = request.headers.get('x-user');
  return user ? { allowed: true, principal: { id: user } } : { allowed: false };
};

type Seen = { name: string; payload: Record<string, unknown>; meta: EventMeta };

/** The events of a stream, up to its end or the first `until`. */
async function eventsOf(response: Response, until?: string) {
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  const seen: Seen[] = [];
  let lastEventId = '';
  const parse = sseParser();
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    for (const { id = '', data } of parse(decoder.decode(chunk, { stream: true }))) {
      lastEventId = id;
      if (data) seen.push(JSON.parse(data));
    }
    if (seen.some(({ name }) => name === until)) break;
  }
  return { seen, names: seen.map(({ name }) => name), lastEventId };
}

const texts = ({ messages }: Pick<StoredChat, 'messages'>) =>
  messages.map(({ role, parts }) => [
    role,
    parts.map((part) => (part.type === 'text' ? part.text : part.type)).join(),
  ]);

describe('chatEndpoint', () => {
  test('streams the run that a message starts, and gives the chat back as JSON', async () => {
    const { ask, send, load } = await serve(['Hello.', 'Bye.']);
    expect(await load()).toEqual({ messages: [], after: '42//' });

    const { names } = await eventsOf(await send(userMessage('Hi')));
    expect(names).toEqual([
      'chat.user-message',
      'chat.text-delta',
      'chat.assistant-message',
      'm4trix:run.completed',
    ]);

    await eventsOf(await send(userMessage('Go')));
    const loaded = await ask('GET');
    expect(loaded.headers.get('cache-control')).toBe('no-store');
    expect(loaded.headers.get('content-type')).toContain('application/json');
    const chat = (await loaded.json()) as StoredChat;
    expect(chat).not.toHaveProperty('lastEventId');
    expect(texts(chat)).toEqual([
      ['user', 'Hi'],
      ['assistant', 'Hello.'],
      ['user', 'Go'],
      ['assistant', 'Bye.'],
    ]);
  });

  test('keeps the chats apart by their id', async () => {
    const { send, load } = await serve(['One.', 'Two.']);
    await eventsOf(await send(userMessage('1'), { chat: 'a/b' }));
    await eventsOf(await send(userMessage('2'), { chat: 'a' }));
    expect(texts(await load({ chat: 'a/b' }))).toEqual([
      ['user', '1'],
      ['assistant', 'One.'],
    ]);
    expect(texts(await load({ chat: 'a' }))).toEqual([
      ['user', '2'],
      ['assistant', 'Two.'],
    ]);
  });

  test('takes a decision, which starts a run as well', async () => {
    const { send, load, refunded } = await serve([{ toolCalls: [refunds(10)] }, 'Done.']);
    await eventsOf(await send(userMessage('Refund me')));
    const asked = (await load()).messages[1]?.parts[0] as ChatToolPart;
    expect(asked).toMatchObject({ state: 'awaiting-approval', input: { amount: 10 } });

    await eventsOf(await send(approvalDecided(asked.toolCallId, true)));
    expect(refunded).toEqual([10]);
    expect(texts(await load())[1]).toEqual(['assistant', 'tool-call,Done.']);
  });

  describe('while a run is going on', () => {
    const half = () => {
      const { opened, open } = gate();
      return { open, turn: { text: 'Hello.', waitFor: opened } };
    };

    test('the chat says from where to go on', async () => {
      const { open, turn } = half();
      const { send, load } = await serve([turn]);
      const first = await send(userMessage('Hi'), { run: 'run-1' });
      await eventsOf(first, 'chat.text-delta');

      const { messages, lastEventId } = await load();
      expect(texts({ messages })).toEqual([['user', 'Hi']]);
      expect(lastEventId).toMatch(/^42\/run-1\//);

      const again = eventsOf(await send(userMessage('ignored'), { lastEventId }));
      open();
      expect((await again).names).toEqual(['chat.assistant-message', 'm4trix:run.completed']);
      expect(await load()).not.toHaveProperty('lastEventId');
    });

    test('DELETE stops it: the one that is named, or what goes on in the chat', async () => {
      const { ask, send } = await serve([half().turn, half().turn]);
      for (const about of [{ run: 'run-1' }, {}]) {
        const stream = eventsOf(await send(userMessage('Hi'), { run: about.run }));
        await vi.waitFor(async () => {
          const response = await ask('DELETE', about);
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ cancelled: true });
        });
        expect((await stream).seen.pop()).toMatchObject({
          name: 'm4trix:run.cancelled',
          payload: { reason: 'requested' },
        });
      }
    });

    test('DELETE finds nothing else to stop', async () => {
      const { open, turn } = half();
      const { ask, send } = await serve([turn]);
      const stream = eventsOf(await send(userMessage('Hi'), { run: 'run-1' }));
      for (const about of [{ run: 'run-2' }, { chat: '43' }, { chat: '43', run: 'run-1' }]) {
        const response = await ask('DELETE', about);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'run_not_found' });
      }
      open();
      expect((await stream).names).toContain('m4trix:run.completed');
      expect((await ask('DELETE')).status).toBe(404);
    });

    test('DELETE takes the ids of 100 runs, and looks up none of more', async () => {
      let asked = 0;
      const store = new Proxy(createInMemoryNetworkStore(), {
        get: (all, name) => {
          const it = Reflect.get(all, name);
          if (typeof it !== 'function') return it;
          return (...args: unknown[]) => {
            asked += 1;
            return it.apply(all, args);
          };
        },
      });
      const { ask, send, endpoint } = await serve([half().turn], {}, [], store);
      const { seen } = await eventsOf(
        await send(userMessage('Hi'), { run: 'run-1' }),
        'chat.user-message',
      );
      expect(seen).toHaveLength(1);
      const stop = (count: number) => {
        const runs = Array.from({ length: count }, (_, index) => `&run=run-${count - index}`);
        return endpoint.fetch(new Request(`${api}?chat=42${runs.join('')}`, { method: 'DELETE' }));
      };
      const before = asked;

      const refused = await stop(101);

      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        error: 'invalid_request',
        issues: [{ path: 'run', message: 'Expected at most 100 ids of runs' }],
      });
      expect(asked).toBe(before);
      expect((await stop(100)).status).toBe(200);
      expect((await ask('DELETE')).status).toBe(404);
    });
  });

  test('a run id is taken once, also after a restart', async () => {
    const first = await serve(['Hello.']);
    const about = { run: 'run-1' };
    await eventsOf(await first.send(userMessage('Hi'), about));

    const { network } = supportChat(['Again.'], first.store);
    const app = await network.start();
    running.push(app);
    for (const { send } of [first, asking(chatEndpoint(app))]) {
      const response = await send(userMessage('Hi'), about);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'run_id_in_use' });
    }
    expect((await first.load()).messages).toHaveLength(2);
  });

  test('a message that is sent again with its key gets the answer of the first one', async () => {
    const { opened, open } = gate();
    const { send, load } = await serve([{ text: 'Hello.', waitFor: opened }]);
    const about = { run: 'run-1', key: 'key-1' };
    const first = eventsOf(await send(userMessage('Hi'), about));
    const second = eventsOf(await send(userMessage('Hi'), about));
    expect((await send(userMessage('Hi'), { ...about, key: 'key-2' })).status).toBe(409);
    open();
    const { names, seen } = await first;
    const again = [await second, await eventsOf(await send(userMessage('Hi'), about))];
    // What was written before the second one came is not kept word by word.
    const kept = names.filter((name) => name !== 'chat.text-delta');
    for (const other of again) {
      expect(other.names.filter((name) => name !== 'chat.text-delta')).toEqual(kept);
      expect(other.seen.at(-1)).toEqual(seen.at(-1));
    }
    expect((await load()).messages).toHaveLength(2);
  });

  test('the server may make the key of what is sent', async () => {
    const { send, load } = await serve(['Hello.', 'Bye.'], {
      idempotencyKey: (event) => {
        expectTypeOf(event.name).toEqualTypeOf<'chat.user-message' | 'chat.approval-decided'>();
        return event.name === 'chat.user-message' ? event.payload.text : undefined;
      },
    });
    for (const text of ['Hi', 'Hi', 'Bye']) await eventsOf(await send(userMessage(text)));
    expect(texts(await load())).toEqual([
      ['user', 'Hi'],
      ['assistant', 'Hello.'],
      ['user', 'Bye'],
      ['assistant', 'Bye.'],
    ]);
  });

  test('a store without runs does not know a run of before the restart: its id is in use', async () => {
    const { runs: _, ...store } = createInMemoryNetworkStore();
    const about = { run: 'run-1', key: 'key-1' };
    const chats = [];
    for (const turns of [['Hello.'], ['Again.']]) {
      const app = await supportChat(turns, store).network.start();
      running.push(app);
      chats.push(asking(chatEndpoint(app)));
    }
    const [before, after] = chats as [Asked, Asked];
    const { names } = await eventsOf(await before.send(userMessage('Hi'), about));
    expect((await eventsOf(await before.send(userMessage('Hi'), about))).names).toEqual(
      names.filter((name) => name !== 'chat.text-delta'),
    );
    const response = await after.send(userMessage('Hi'), about);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'run_id_in_use' });
    expect((await after.load()).messages).toHaveLength(2);
  });

  test('a server that began the run before it was restarted says that it cannot go on', async () => {
    const before = await serve([{ text: 'Hel', waitFor: new Promise(() => {}) }]);
    const { lastEventId } = await eventsOf(await before.send(userMessage('Hi')), 'chat.text-delta');
    const app = await supportChat([], before.store).network.start();
    running.push(app);
    const after = asking(chatEndpoint(app));
    const { seen } = await eventsOf(await after.send(userMessage(''), { lastEventId }));
    expect(seen).toMatchObject([{ payload: { error: { kind: 'run-unavailable' } } }]);
  });

  describe('a page that has the chat already', () => {
    const tagOf = async (response: Promise<Response>) =>
      (await response).headers.get('etag') as string;

    test('is told that nothing has happened, and the store is asked for one event', async () => {
      const { ask, send, store } = await serve(['Hello.', 'Bye.']);
      await eventsOf(await send(userMessage('Hi')));
      const tag = await tagOf(ask('GET'));
      expect(tag).toMatch(/^"[^"]+"$/);

      const whole = vi.spyOn(store, 'readContext');
      const same = await ask('GET', { tag });
      expect(same.status).toBe(304);
      expect(await same.text()).toBe('');
      expect(same.headers.get('etag')).toBe(tag);
      expect(same.headers.get('cache-control')).toBe('no-store');
      expect(whole).not.toHaveBeenCalled();

      await eventsOf(await send(userMessage('Go')));
      const changed = await ask('GET', { tag });
      expect(changed.status).toBe(200);
      expect(texts((await changed.json()) as StoredChat)).toHaveLength(4);
      expect(changed.headers.get('etag')).not.toBe(tag);
    });

    test('may say it in every way that HTTP has', async () => {
      const { ask, send } = await serve(['Hello.']);
      await eventsOf(await send(userMessage('Hi')));
      const tag = await tagOf(ask('GET'));
      const statusOf = async (known: string) => (await ask('GET', { tag: known })).status;
      expect(await statusOf(`W/${tag}`)).toBe(304);
      expect(await statusOf(`"other", W/${tag}`)).toBe(304);
      expect(await statusOf('*')).toBe(304);
      expect(await statusOf('"other"')).toBe(200);
      expect(await statusOf(tag.slice(1, -1))).toBe(200);
    });

    test('hears of every step of a run, of its end, and of a chat that was empty', async () => {
      const { opened, open: goOn } = gate();
      const { ask, send, load } = await serve([{ text: 'Hello.', waitFor: opened }]);
      const tags = [await tagOf(ask('GET'))];
      expect((await ask('GET', { tag: tags[0] })).status).toBe(304);
      const answer = await send(userMessage('Hi'));
      tags.push(await tagOf(ask('GET')));
      expect((await load({ tag: 'none' })).lastEventId).toBeDefined();
      goOn();
      await eventsOf(answer);
      tags.push(await tagOf(ask('GET')));
      expect(new Set(tags).size).toBe(3);
    });

    test('of another user, or with other events, is not taken for it', async () => {
      const { ask, send, app } = await serve(['Hello.', 'Hello.'], { auth });
      await eventsOf(await send(userMessage('Hi'), { user: 'ada' }));
      await eventsOf(await send(userMessage('Hi'), { user: 'bob' }));
      const tag = await tagOf(ask('GET', { user: 'ada' }));
      expect((await ask('GET', { user: 'bob', tag })).status).toBe(200);
      const denied = await ask('GET', { tag });
      expect(denied.status).toBe(401);

      const few = asking(chatEndpoint(app, { auth, events: [UserMessage] }));
      expect((await few.ask('GET', { user: 'ada', tag })).status).toBe(200);
    });

    test('of an endpoint that names the same events is taken for it', async () => {
      const { send, app } = await serve(['Hello.'], { auth });
      await eventsOf(await send(userMessage('Hi'), { user: 'ada' }));
      const byName = asking(chatEndpoint(app, { auth, names: ['chat.user-message'] }));
      const byEvent = asking(chatEndpoint(app, { auth, events: [UserMessage] }));
      const tag = await tagOf(byName.ask('GET', { user: 'ada' }));
      expect((await byEvent.ask('GET', { user: 'ada', tag })).status).toBe(304);
      expect(texts(await byName.load({ user: 'ada' }))).toEqual([['user', 'Hi']]);
    });

    test('refuses names where definitions belong, at once', async () => {
      const { app } = await serve([]);
      const wrong = { events: ['chat.user-message'] } as unknown as ChatEndpointOptions;
      expect(() => chatEndpoint(app, wrong)).toThrow('chatEndpoint: events must be an array of');
      const both = { events: [UserMessage], names: ['chat.user-message'] };
      expect(() => chatEndpoint(app, both)).toThrow('chatEndpoint: pass events or names, not both');
    });
  });

  describe('what it refuses', () => {
    test('a request without a chat', async () => {
      const { ask, send } = await serve([]);
      for (const response of [
        await ask('GET', { chat: '' }),
        await send(userMessage('Hi'), { chat: '' }),
        await ask('DELETE', { chat: '' }),
      ]) {
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: 'invalid_request',
          issues: [{ path: 'chat', message: 'Expected the id of a chat' }],
        });
      }
    });

    test.each([
      ['one that is too long', 'r'.repeat(256)],
      ['one that no store takes', 'run\0'],
    ])('to stop a run by an id that is no id: %s', async (_what, run) => {
      const { ask, send } = await serve(['Hello.']);
      await eventsOf(await send(userMessage('Hi')));
      const response = await ask('DELETE', { run });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        issues: [{ path: 'run', message: 'Expected the id of a run' }],
      });
    });

    test.each([
      ['no event of a chat', { name: 'other', payload: {} }, 'name'],
      ['the end of a run', { name: 'm4trix:run.completed', payload: {} }, 'name'],
      ['an answer of the agent', { name: 'chat.assistant-message', payload: {} }, 'name'],
      ['a message without a text', { name: 'chat.user-message', payload: {} }, 'payload.text'],
    ])('%s', async (_what, event, path) => {
      const { send, load } = await serve([]);
      const response = await send(event);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ issues: [{ path }] });
      expect(await load()).toEqual({ messages: [], after: '42//' });
    });

    test('the conversation of a sub-agent, which is no chat', async () => {
      const research = subAgentTool('research', {
        description: 'Looks into it',
        model: scriptedModel(['Private words.']),
      });
      const call = { toolName: 'research', input: { task: 'Look into it' } };
      const { ask, send, store } = await serve(
        [{ toolCalls: [call] }, 'Done.', 'Still done.'],
        { children: true },
        [research],
      );
      const { seen } = await eventsOf(await send(userMessage('Hi')));
      const { meta } = seen.find(({ meta }) => meta.parentRunId !== undefined) as Seen;
      const { contextId: chat } = meta;
      expect(chat).not.toBe('42');
      const { events } = await store.readContext(storeKeyOf({ contextId: chat }));

      const lastEventId = sseEventId(meta);
      for (const response of [
        await ask('GET', { chat }),
        await send(userMessage('What did the tool say?'), { chat }),
        await send(userMessage('Hi'), { chat, lastEventId }),
        await ask('DELETE', { chat }),
      ]) {
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ issues: [{ path: 'chat' }] });
      }
      // Nor by way of the chat it works for.
      expect((await send(userMessage('Hi'), { lastEventId })).status).toBe(404);
      expect(await store.readContext(storeKeyOf({ contextId: chat }))).toMatchObject({ events });
    });

    test('a message from a page on another origin that its browser did not ask about', async () => {
      const { endpoint, load } = await serve(['Hello.']);
      const post = (type: string, site: string) =>
        endpoint.fetch(
          new Request(`${api}?chat=42`, {
            method: 'POST',
            headers: { 'content-type': type, 'sec-fetch-site': site },
            body: JSON.stringify(userMessage('Refund me')),
          }),
        );
      for (const type of ['text/plain; x=json', 'application/x-www-form-urlencoded']) {
        const response = await post(type, 'cross-site');
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: 'cross_origin' });
        expect((await post(type, 'same-origin')).status).toBe(400);
      }
      expect(await load()).toEqual({ messages: [], after: '42//' });
      // This one is asked about, so whoever gets this far was let in.
      await eventsOf(await post('application/json', 'cross-site'));
      expect((await load()).messages).toHaveLength(2);
    });

    test('a method it does not have', async () => {
      const { ask } = await serve([]);
      for (const method of ['PUT', 'PATCH', 'constructor']) {
        const response = await ask(method);
        expect(response.status).toBe(405);
        expect(response.headers.get('allow')).toBe('GET, POST, DELETE');
      }
    });

    test('anything once the app was stopped', async () => {
      const { app, send } = await serve([]);
      await app.stop();
      const response = await send(userMessage('Hi'));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'network_stopped' });
    });
  });

  describe('auth', () => {
    test('without a login, nothing: it is asked before the app is started', async () => {
      const start = vi.fn();
      const { ask, send } = asking(chatEndpoint(start, { auth }));
      for (const response of [
        await ask('GET'),
        await ask('GET', { chat: '' }),
        await send(userMessage('Hi')),
        await send(userMessage('Hi'), { lastEventId: '42/run-1/1' }),
        await ask('DELETE'),
      ]) {
        expect(response.status).toBe(401);
        expect(await response.text()).toBe('Unauthorized');
      }
      expect(start).not.toHaveBeenCalled();
    });

    test('answers what it says, and is asked once per request', async () => {
      const denied = vi.fn(() => ({ allowed: false, status: 402, message: 'No credit' }) as const);
      const { ask } = asking(chatEndpoint(vi.fn(), { auth: denied }));
      const response = await ask('GET');
      expect([response.status, await response.text()]).toEqual([402, 'No credit']);

      const asked = vi.fn(auth);
      const { send } = await serve(['Hello.'], { auth: asked });
      await eventsOf(await send(userMessage('Hi'), { user: 'ada' }));
      expect(asked).toHaveBeenCalledTimes(1);
    });

    test('nobody reads, continues, stops or decides in the chat of somebody else', async () => {
      const { opened, open } = gate();
      const { ask, send, load, refunded } = await serve(
        [{ toolCalls: [refunds(10)] }, 'Nothing to do.', { text: 'Sure.', waitFor: opened }, 'Hi.'],
        { auth },
      );
      const ada = { user: 'ada', run: 'run-1' };
      const bob = { user: 'bob' };
      await eventsOf(await send(userMessage('Refund me'), { user: 'ada' }));
      const { toolCallId } = (await load(ada)).messages[1]?.parts[0] as ChatToolPart;

      expect(await load(bob)).toEqual({ messages: [], after: '42//' });

      // Decides in a chat of their own, where there is nothing to decide.
      await eventsOf(await send(approvalDecided(toolCallId, true), bob));
      expect(refunded).toEqual([]);
      expect((await load(ada)).messages[1]).toMatchObject({ status: 'awaiting-approval' });

      await eventsOf(await send(userMessage('Never mind'), { user: 'ada' }));
      const stream = eventsOf(await send(userMessage('Hello?'), ada));
      const { lastEventId } = await load(ada);
      expect(lastEventId).toBeDefined();

      const resumed = await send(userMessage('Hi'), { ...bob, lastEventId });
      expect(resumed.status).toBe(404);
      expect((await ask('DELETE', { ...bob, run: 'run-1' })).status).toBe(404);
      expect((await ask('DELETE', bob)).status).toBe(404);

      open();
      expect((await stream).names).toContain('m4trix:run.completed');
    });

    test('a position in another chat is not found, even in one of the same user', async () => {
      const { endpoint, send, load } = await serve(['Hello.'], { auth });
      const { lastEventId } = await eventsOf(await send(userMessage('Hi'), { user: 'ada' }));
      const other = { user: 'ada', chat: '43' };
      expect((await send(userMessage('Hi'), { ...other, lastEventId })).status).toBe(404);
      const url = `${api}?chat=43&lastEventId=${encodeURIComponent(lastEventId)}`;
      const request = new Request(url, { method: 'POST', headers: { 'x-user': 'ada' } });
      expect((await endpoint.fetch(request)).status).toBe(404);
      expect(await load(other)).toEqual({ messages: [], after: '43//' });
    });

    test('can ask what is sent, and let only some decide', async () => {
      const { opened, open } = gate();
      const asked: unknown[] = [];
      const { ask, load, send, refunded } = await serve(
        [{ toolCalls: [refunds(10)] }, { text: 'Done.', waitFor: opened }],
        {
          auth: async ({ request }, { event }) => {
            const sent = await event();
            asked.push(sent);
            const isManager = request.headers.get('x-user') === 'manager';
            return sent?.name === 'chat.approval-decided' && !isManager
              ? { allowed: false, status: 403, message: 'Ask a manager' }
              : { allowed: true, principal: { id: 'shop' } };
          },
        },
      );
      const manager = { user: 'manager', run: 'run-1' };
      await eventsOf(await send(userMessage('Refund me')));
      const { toolCallId } = (await load()).messages[1]?.parts[0] as ChatToolPart;
      const decision = approvalDecided(toolCallId, true);
      expect(asked.splice(0)).toEqual([userMessage('Refund me'), undefined]);

      const refused = await send(decision);
      expect([refused.status, await refused.text()]).toEqual([403, 'Ask a manager']);
      expect((await load()).messages[1]).toMatchObject({ status: 'awaiting-approval' });
      expect(refunded).toEqual([]);

      // The page of anybody shows the run that the manager began: it reloads, goes on, and stops it.
      const answer = await send(decision, manager);
      await vi.waitFor(() => expect(refunded).toEqual([10]));
      expect(asked.splice(0)).toEqual([decision, undefined, decision]);
      const { lastEventId } = await load();
      expect(lastEventId).toBeDefined();
      const resumed = await ask('POST', { lastEventId });
      expect(resumed.status).toBe(200);
      expect((await ask('DELETE')).status).toBe(200);
      for (const stream of [answer, resumed]) {
        expect((await eventsOf(stream)).names).toContain('m4trix:run.cancelled');
      }
      expect(asked).toEqual([undefined, undefined, undefined]);
      open();
    });

    test('is told when what is sent is wrong, if it asks', async () => {
      const read = vi.fn();
      const { send, load, endpoint } = await serve([], {
        auth: async ({ request }, { event }) => {
          if (!request.headers.get('x-user')) return { allowed: false };
          read(await event());
          return { allowed: true, principal: { id: 'shop' } };
        },
      });
      const wrong = { name: 'chat.user-message', payload: {} };
      expect((await send(wrong)).status).toBe(401);
      const response = await send(wrong, { user: 'ada' });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ issues: [{ path: 'payload.text' }] });
      const form = new Request(`${api}?chat=42`, {
        method: 'POST',
        headers: { 'x-user': 'ada', 'sec-fetch-site': 'cross-site' },
        body: new URLSearchParams({ text: 'Hi' }),
      });
      expect((await endpoint.fetch(form)).status).toBe(403);
      expect(read).not.toHaveBeenCalled();
      expect(await load({ user: 'ada' })).toEqual({ messages: [], after: '42//' });
    });

    test('keeps the chats of others when one user begins ever new ones', async () => {
      const store = createInMemoryNetworkStore({ maxContexts: 5 });
      const { send, load } = await serve(Array(21).fill('Ok.'), { auth }, [], store);
      await eventsOf(await send(userMessage('Hi'), { user: 'ada' }));
      for (let i = 0; i < 20; i++) {
        await eventsOf(await send(userMessage('More'), { user: 'eve', chat: `chat-${i}` }));
      }

      expect(texts(await load({ user: 'ada' }))).toEqual([
        ['user', 'Hi'],
        ['assistant', 'Ok.'],
      ]);
      expect((await load({ user: 'eve', chat: 'chat-15' })).messages).toEqual([]);
      expect((await load({ user: 'eve', chat: 'chat-16' })).messages).toHaveLength(2);
    });

    test('can refuse a user who sends too much in a minute, as the security page shows', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: 0 });
      try {
        const requests = { minute: 0, byUser: new Map<string, number>() };
        const isTooMany = (userId: string): boolean => {
          const minute = Math.floor(Date.now() / 60_000);
          if (minute !== requests.minute) {
            requests.minute = minute;
            requests.byUser.clear();
          }
          const count = (requests.byUser.get(userId) ?? 0) + 1;
          requests.byUser.set(userId, count);
          return count > 2;
        };
        const { opened, open } = gate();
        const { ask, send, load } = await serve([{ text: 'Ok.', waitFor: opened }, 'Hi.', 'Yes.'], {
          auth: ({ request }) => {
            const id = request.headers.get('x-user') ?? '';
            return request.method !== 'DELETE' && isTooMany(id)
              ? { allowed: false, status: 429, message: 'Too many requests' }
              : { allowed: true, principal: { id } };
          },
        });
        const eve = { user: 'eve' };
        const first = await send(userMessage('1'), { ...eve, run: 'run-1' });
        expect((await load(eve)).messages).toHaveLength(1);
        const refused = await send(userMessage('2'), eve);
        expect([refused.status, await refused.text()]).toEqual([429, 'Too many requests']);

        await eventsOf(await send(userMessage('Hello'), { user: 'ada' }));
        expect((await ask('DELETE', { ...eve, run: 'run-1' })).status).toBe(200);
        open();
        expect((await eventsOf(first)).names).toContain('m4trix:run.cancelled');

        vi.setSystemTime(60_000);
        await eventsOf(await send(userMessage('3'), eve));
        expect(texts(await load(eve)).filter(([role]) => role === 'user')).toEqual([
          ['user', '1'],
          ['user', '3'],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    test('knows the events of a chat by their types', () => {
      const options: ChatEndpointOptions = {
        auth: async (_about, { event }) => {
          const sent = await event();
          expectTypeOf(sent?.name).toEqualTypeOf<
            'chat.user-message' | 'chat.approval-decided' | undefined
          >();
          if (sent?.name === 'chat.approval-decided') {
            expectTypeOf(sent.payload.approved).toEqualTypeOf<boolean>();
          }
          return { allowed: false };
        },
      };
      expect(options).toBeDefined();
      type About = Parameters<NonNullable<ChatEndpointOptions['auth']>>[0];
      expectTypeOf<About['request']>().toEqualTypeOf<Request>();
    });

    test('can guard a route of your own as well', async () => {
      const guard = async (
        { request }: ExposeRequest,
        { event }: AuthContext,
      ): Promise<ChatAuthResult> => {
        const user = request?.headers.get('x-user');
        return user && (await event())?.name !== 'chat.approval-decided'
          ? { allowed: true, principal: { id: user } }
          : { allowed: false };
      };
      const { app, ask, send, load } = await serve(['Hello.'], { auth: guard });
      expect((await ask('GET')).status).toBe(401);
      await eventsOf(await send(userMessage('Hi'), { user: 'ada' }));
      expect((await send(approvalDecided('call', true), { user: 'ada' })).status).toBe(401);
      expect(texts(await load({ user: 'ada' }))).toHaveLength(2);

      const exposed = app.expose(registerSSEStream({ auth: guard, triggerEvents: [UserMessage] }));
      const POST = FetchEndpoint.from(exposed).handler();
      const post = (headers: Record<string, string>) =>
        POST(
          new Request('http://test/route', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({ text: 'Hi' }),
          }),
        );
      expect((await post({})).status).toBe(401);
      const allowed = await post({ 'x-user': 'ada' });
      expect(allowed.status).toBe(200);
      await allowed.body?.cancel();
    });

    test('has to say who it is: nobody shares the chats of everybody by accident', async () => {
      const forgotten = (() => ({ allowed: true })) as unknown as ChatEndpointOptions['auth'];
      const { ask } = await serve([], { auth: forgotten });
      await expect(ask('GET')).rejects.toThrow('chatEndpoint auth: a principal needs');
      // @ts-expect-error no principal
      const options: ChatEndpointOptions = { auth: () => ({ allowed: true }) };
      expect(options).toBeDefined();
    });
  });

  describe('the app', () => {
    test('is started once, by the first request', async () => {
      const { network } = supportChat(['Hello.']);
      const start = vi.fn(async () => {
        const app = await network.start();
        running.push(app);
        return app;
      });
      const { ask, load } = asking(chatEndpoint(start));
      expect(start).not.toHaveBeenCalled();
      await Promise.all([ask('GET'), ask('GET'), ask('DELETE')]);
      expect(await load()).toEqual({ messages: [], after: '42//' });
      expect(start).toHaveBeenCalledTimes(1);
    });

    test('is started again by the next request when that failed', async () => {
      const { network } = supportChat([]);
      let tries = 0;
      const { ask } = asking(
        chatEndpoint(() => {
          tries += 1;
          if (tries === 1) throw new Error('The database is not up yet');
          return network.start().then((app) => {
            running.push(app);
            return app;
          });
        }),
      );
      await expect(ask('GET')).rejects.toThrow('The database is not up yet');
      expect((await ask('GET')).status).toBe(200);
      expect(tries).toBe(2);
    });

    test('may have layers, and the routes are those of a Next.js file', async () => {
      const Shop = DependencyLayer.of({ name: 'Shop' }).define<{ greeting: string }>();
      const greeter = LoopAgent.of('greeter', {
        model: scriptedModel(['Hello.']),
        dependsOn: [Shop],
        system: ({ layers }) => layers.Shop.greeting,
      });
      const network = LoopAgent.network(greeter);
      const { GET, POST, DELETE } = chatEndpoint(async () => {
        const app = await network.start({ layers: { Shop: Shop.make({ greeting: 'Hi' }) } });
        running.push(app as unknown as RunningNetwork);
        return app;
      });
      expectTypeOf({ GET, POST, DELETE }).toEqualTypeOf<
        Record<'GET' | 'POST' | 'DELETE', FetchHandler>
      >();
      const response = await POST(
        new Request(`${api}?chat=1`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(userMessage('Hi')),
        }),
      );
      expect((await eventsOf(response)).names).toContain('chat.assistant-message');
      expect((await GET(new Request(`${api}?chat=1`))).status).toBe(200);
      expect((await DELETE(new Request(`${api}?chat=1`, { method: 'DELETE' }))).status).toBe(404);
    });
  });

  describe('options', () => {
    test('the chat id may come from somewhere else', async () => {
      const chatId = vi.fn((request: Request) => new URL(request.url).pathname.split('/')[3]);
      const { endpoint } = await serve(['Hello.'], { chatId });
      const url = 'http://test/api/chat/7';
      const headers = { 'content-type': 'application/json' };
      const body = JSON.stringify(userMessage('Hi'));
      const { seen } = await eventsOf(
        await endpoint.POST(new Request(url, { method: 'POST', headers, body })),
      );
      expect(seen[0]?.meta).toMatchObject({ contextId: '7' });
      expect(chatId).toHaveBeenCalledTimes(1);
      expect((await endpoint.GET(new Request('http://test/api/chat'))).status).toBe(400);
    });

    test('those of a run and its stream go through', async () => {
      const never = { text: 'Hel', waitFor: new Promise(() => {}) };
      const { send } = await serve([never], { maxDuration: '20 millis', heartbeat: '5 millis' });
      const response = await send(userMessage('Hi'));
      const text = await response.text();
      expect(text).toContain(': ping');
      expect(text).toContain('"kind":"max-duration"');
    });

    test('events that are not streamed are not in the chat either', async () => {
      const events = [UserMessage, AssistantMessage];
      const { send, load } = await serve([{ toolCalls: [refunds(10)] }], { events });
      expect((await eventsOf(await send(userMessage('Hi')))).names).toEqual([
        'chat.user-message',
        'm4trix:run.completed',
      ]);
      expect(texts(await load())).toEqual([['user', 'Hi']]);
    });

    test('its principal is that of the run', async () => {
      const seen: Array<Principal | undefined> = [];
      const agent = LoopAgent.of('support', {
        model: scriptedModel(['Hello.']),
        system: ({ principal }) => {
          seen.push(principal);
          return 'Help.';
        },
      });
      const app = await LoopAgent.network(agent).start();
      running.push(app);
      const { send } = asking(
        chatEndpoint(app, {
          auth: async () => ({ allowed: true, principal: { id: 'ada', role: 'admin' } }),
        }),
      );
      await eventsOf(await send(userMessage('Hi')));
      expect(seen).toEqual([{ id: 'ada', role: 'admin' }]);
    });
  });
});
