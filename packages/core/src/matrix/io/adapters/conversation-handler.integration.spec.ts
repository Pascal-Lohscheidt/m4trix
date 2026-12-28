import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Schema as S, SchemaGetter } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../../agent-network/agent-network-event.js';
import { childContextPrefix } from '../../agent-network/child-context.js';
import type { Envelope } from '../../agent-network/envelope.js';
import { sseEventId } from '../../agent-network/event-position.js';
import { RunLifecycleEvent } from '../../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../../agent-network/running-network.js';
import type { AgentNetworkStore } from '../../agent-network/stores/agent-network-store.js';
import { onEachWrite } from '../../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../../agent-network/stores/inmemory-network-store.js';
import { noopNetworkTracer } from '../../tracing/network-tracer.js';
import { registerSSEStream, type SseProxyConsumerOptions } from '../proxy-consumer.js';
import type { ExposedAPI } from '../types.js';
import {
  ExpressEndpoint,
  type ExpressEndpointOptions,
  type ExpressRequest,
  type ExpressResponse,
} from './express-endpoint.js';
import { FetchEndpoint } from './fetch-endpoint.js';
import type { ExposedAPISource } from './handle-source.js';

/** `conversationHandler()`: a conversation as SSE, across its runs. */

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.String }));
const Token = AgentNetworkEvent.of('token', S.Struct({ text: S.String }), { transient: true });
const Noted = AgentNetworkEvent.of('noted', S.Struct({ at: S.Date }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const Look = AgentNetworkEvent.of('look', S.Struct({}));
const Found = AgentNetworkEvent.of('found', S.Struct({}));

const { completed, cancelled, failed, childStarted, childEnded } = RunLifecycleEvent;
const at = new Date('2026-01-02T03:04:05.000Z');

/** Something that waits until it is let go. */
function gate() {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const scope = { contextId: 'chat' };

/** What has to be ended after a test, the newest first. */
const open: Array<() => unknown> = [];
afterEach(async () => {
  for (const end of open.splice(0).reverse()) await end();
});

/**
 * Answers each `ask` on the channel of the client: a token, a note, a token and an answer. Asked to
 * be "slow" it waits before that until it is let go, "look" has a child run, and "fail" throws.
 */
function createNetwork(options: AgentNetworkSetupOptions = {}) {
  const release = gate();
  const store = options.store ?? createInMemoryNetworkStore();
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(
        Agent.of('answerer')
          .listensTo([Ask])
          .emits([Token, Noted, Answer, Look])
          .logic(async ({ triggerEvent, emit, run }) => {
            const { text } = triggerEvent.payload;
            emit(Token.make({ text: `${text}-1` }));
            await emit(Noted.make({ at }));
            emit(Token.make({ text: `${text}-2` }));
            if (text === 'slow') await release.wait;
            if (text === 'fail') throw new Error('the key is sk-123');
            if (text === 'look') await run(Look.make({}), { until: Found });
            if (text === 'look here') await run(Look.make({}), { until: Found, ...scope });
            emit(Answer.make({ text }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(client);
      registerAgent(
        Agent.of('looker')
          .listensTo([Look])
          .emits([Found])
          .logic(async ({ emit }) => emit(Found.make({}))),
      )
        .subscribe(mainChannel)
        .publishTo(client);
    },
    { ...options, store },
  );
  return { network, store, release };
}

/**
 * Whether the runs begin in another process than the one that is asked for the conversation. For who
 * reads that makes no difference, but for what is not stored.
 */
let isElsewhere = false;

/** The network as an app, and a handle of it. */
async function start(options: SseProxyConsumerOptions = {}, setup: AgentNetworkSetupOptions = {}) {
  const startOne = async (more: AgentNetworkSetupOptions) => {
    const made = createNetwork({ ...more, ...setup });
    const app: RunningNetwork = await made.network.start();
    open.push(() => app.stop());
    const api = app.expose(registerSSEStream({ triggerEvents: [Ask], ...options }));
    return { ...made, app, api };
  };
  if (!isElsewhere) return startOne({});
  const store = createInMemoryNetworkStore({ durable: true });
  // A short lease: it looks more often then for what others do.
  const shared = { name: 'app', store, lease: '500 millis' } as const;
  const [asked, other] = [await startOne(shared), await startOne(shared)];
  const { createStream, startRun } = other.api;
  return {
    ...asked,
    app: { ...asked.app, start: other.app.start },
    api: { ...asked.api, createStream, startRun },
  };
}

/* ─── Clients ─── */

/** What a request for a conversation says. */
type Following = {
  readonly conversation?: string;
  readonly lastEventId?: string;
  /** Say it as a parameter of the URL. */
  readonly isInUrl?: boolean;
  /** What a request that begins a run would have. */
  readonly payload?: string;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly method?: 'GET' | 'HEAD';
  /** Default: that of the conversation. The other one is that of its runs. */
  readonly path?: '/events' | '/chat';
};
type Client = {
  readonly follow: (following?: Following) => Promise<Response>;
  readonly send: (text: string, conversation?: string) => Promise<Response>;
};
type Options = Pick<ExpressEndpointOptions, 'heartbeat' | 'logger'>;

const conversationIn = (url: string | undefined): string =>
  new URL(url ?? '', 'http://test').searchParams.get('conversation') ?? '';

function clientOf(request: (path: string, init: RequestInit) => Promise<Response>): Client {
  return {
    follow: ({ conversation = 'chat', lastEventId, isInUrl, payload, headers, ...rest } = {}) => {
      const { signal, method, path = '/events' } = rest;
      const query = new URLSearchParams({ conversation, ...(payload && { payload }) });
      if (lastEventId !== undefined && isInUrl) query.set('lastEventId', lastEventId);
      return request(`${path}?${query}`, {
        method,
        headers: {
          ...headers,
          ...(lastEventId !== undefined && !isInUrl && { 'Last-Event-ID': lastEventId }),
        },
        signal,
      });
    },
    send: (text, conversation = 'chat') =>
      request(`/chat?${new URLSearchParams({ conversation })}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      }),
  };
}

async function onFetch(source: ExposedAPISource, options: Options = {}): Promise<Client> {
  const endpoint = FetchEndpoint.from(source, {
    ...options,
    requestToContextId: ({ url }) => conversationIn(url),
  });
  const routes = { '/events': endpoint.conversationHandler(), '/chat': endpoint.handler() };
  return clientOf(async (path, init) => {
    const request = new Request(`http://test${path}`, init);
    return routes[new URL(request.url).pathname as keyof typeof routes](request);
  });
}

/** Express on a Node server: its own request and response, with what Express adds to them. */
async function onExpress(source: ExposedAPISource, options: Options = {}): Promise<Client> {
  const endpoint = ExpressEndpoint.from(source, {
    ...options,
    requestToContextId: ({ url }) => conversationIn(url),
  });
  const routes = { '/events': endpoint.conversationHandler(), '/chat': endpoint.handler() };
  const server: Server = createServer((incoming: IncomingMessage, outgoing: ServerResponse) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const body = text === '' ? {} : JSON.parse(text);
      const res: ExpressResponse = Object.assign(outgoing, {
        status: (code: number) => {
          outgoing.statusCode = code;
          return res;
        },
        send: (answer: string) => {
          outgoing.end(answer);
        },
      });
      const path = new URL(incoming.url ?? '', 'http://test').pathname;
      void routes[path as keyof typeof routes](
        Object.assign(incoming, { body }) as ExpressRequest,
        res,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  open.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as AddressInfo;
  return clientOf((path, init) => fetch(`http://127.0.0.1:${port}${path}`, init));
}

type Frame = { readonly id?: string; readonly event?: string; readonly data?: Envelope };

/** Reads a stream as it comes. */
function read(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = '';
  let isOver = false;
  const done = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    isOver = true;
  })();
  // Whoever leaves does not look at it.
  done.catch(() => {});
  /** Everything between two empty lines: comments, positions and events. */
  const blocks = (): string[] => text.split('\n\n').slice(0, -1);
  const frames = (): Frame[] =>
    blocks().map((block) => {
      const fields = block.split('\n').map((line): [string, string] => {
        const colon = line.indexOf(': ');
        return [line.slice(0, colon), line.slice(colon + 2)];
      });
      const { id, event, data } = Object.fromEntries(fields);
      return { id, event, ...(data !== undefined && { data: JSON.parse(data) as Envelope }) };
    });
  const events = () => frames().filter((frame) => frame.event !== undefined);
  return {
    blocks,
    frames,
    events,
    names: () => events().map(({ event }) => event),
    /** The position that a client of the stream would come back with. */
    position: () =>
      frames()
        .filter(({ id }) => id !== undefined)
        .at(-1)?.id as string,
    done,
    isOver: () => isOver,
    leave: () => reader.cancel(),
  };
}

const wholeRun = ['token', 'noted', 'token', 'answer', completed];
const lasting = (names: ReadonlyArray<string>): string[] =>
  names.filter((name) => name !== 'token');

describe.each([
  ['FetchEndpoint', onFetch, false],
  ['ExpressEndpoint', onExpress, false],
  // The adapters are the same for both.
  ['FetchEndpoint, with its runs in another process', onFetch, true],
] as const)('%s: a conversation', (named, serve, isThere) => {
  beforeEach(() => {
    isElsewhere = isThere;
  });
  afterEach(() => {
    isElsewhere = false;
  });
  const [adapter] = named.split(',') as ['FetchEndpoint' | 'ExpressEndpoint'];
  /** What a reader gets of `names`. */
  const gets = (names: ReadonlyArray<string>): string[] => (isThere ? lasting(names) : [...names]);
  const run = gets(wholeRun);

  test('has what the streams of its runs have, byte for byte, whoever began them', async () => {
    const { api, app } = await start();
    const client = await serve(api);
    const following = read(await client.follow());

    const streams = [];
    for (const text of ['one', 'fail', 'two']) {
      const stream = read(await client.send(text));
      await stream.done;
      streams.push(stream);
    }
    await (await client.send('elsewhere', 'other')).text();
    const all = [...run, ...gets(['token', 'noted', 'token', failed]), ...run];
    await vi.waitFor(() => expect(following.names()).toHaveLength(all.length));
    expect(following.names()).toEqual(all);

    // Before anything has happened, too, it says where to go on.
    expect(following.blocks().slice(0, 2)).toEqual([': open', 'id: chat//']);
    // Theirs begin with the event that began them.
    const theirs = streams
      .flatMap((stream) => stream.blocks().slice(2))
      .filter((block) => !isThere || !block.includes('event: token'));
    expect(following.blocks().slice(2)).toEqual(theirs);
    expect(theirs.join()).not.toContain('sk-123');

    await (await app.start(Ask.make({ text: 'by the app' }), scope)).outcome();
    await vi.waitFor(() => expect(following.names()).toHaveLength(all.length + run.length));
    // The next one that comes begins where this one is.
    const next = read(await client.follow());
    await vi.waitFor(() => expect(next.position()).toBe(following.position()));
    expect(next.names()).toEqual([]);
  });

  test('goes on after each id that it gave, with all that is stored', async () => {
    const { api } = await start();
    const client = await serve(api);
    const first = read(await client.follow());
    for (const text of ['one', 'two']) await (await client.send(text)).text();
    await vi.waitFor(() => expect(first.names()).toEqual([...run, ...run]));

    const stored = first.events().filter(({ id }) => id !== undefined);
    expect(stored.map(({ event }) => event)).toEqual(lasting([...run, ...run]));
    expect(stored[0]?.data?.payload).toEqual({ at: at.toISOString() });
    for (const [index, lastEventId] of ['chat//', ...stored.map(({ id }) => id)].entries()) {
      const again = read(await client.follow({ lastEventId, isInUrl: index % 2 === 1 }));
      const left = stored.slice(index);
      // It says at once where it is, also when there is nothing to tell.
      await vi.waitFor(() => expect(again.frames()[1]).toEqual({ id: lastEventId }));
      await vi.waitFor(() => expect(again.events()).toEqual(left));
      await again.leave();
    }

    // And then with what happens.
    const last = read(await client.follow({ lastEventId: first.position() }));
    await (await client.send('three')).text();
    await vi.waitFor(() => expect(last.names()).toEqual(run));
  });

  test('has no ends of runs in it: it goes on, and ends with the app after its last events', async () => {
    const { api, app } = await start({}, slowToTell());
    const client = await serve(api);
    const following = read(await client.follow());
    await app.start(Ask.make({ text: 'one' }), scope);
    await app.start(Ask.make({ text: 'slow' }), scope);
    await vi.waitFor(() => expect(following.names().filter((n) => n === 'noted')).toHaveLength(2));
    await vi.waitFor(() => expect(following.names()).toContain(completed));
    expect(following.isOver()).toBe(false);

    await app.stop();
    await following.done;
    // The runs of another process go on.
    expect(following.names().at(-1)).toBe(isThere ? 'noted' : cancelled);

    // No error for who comes back meanwhile: an `EventSource` that gets one stays away for good.
    const after = read(await client.follow({ lastEventId: 'chat//' }));
    await after.done;
    expect(after.events()).toEqual(following.events().filter(({ id }) => id !== undefined));
    const nothing = read(await client.follow());
    await nothing.done;
    expect(nothing.frames().slice(1)).toEqual([{ id: following.position() }]);
  });

  test('has each event once, whatever the store says about it when', async () => {
    // It has the event a while before it says so.
    const inner = createInMemoryNetworkStore({ durable: isThere });
    const store = onEachWrite(inner, async (_event, goOn) => {
      await goOn();
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
    const { api } = await start({}, { store });
    const client = await serve(api);
    const followers = [read(await client.follow())];
    const sent = Promise.all(['one', 'two', 'three'].map((text) => client.send(text)));
    // They come at any moment.
    for (let index = 0; index < 10; index++) {
      followers.push(read(await client.follow({ lastEventId: 'chat//' })));
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await Promise.all((await sent).map((response) => response.text()));

    for (const follower of followers) {
      await vi.waitFor(() =>
        expect(follower.names().filter((name) => name === completed)).toHaveLength(3),
      );
      const ids = follower.events().flatMap(({ id }) => id ?? []);
      expect(ids).toHaveLength(9);
      expect(new Set(ids).size).toBe(9);
      expect(ids).toEqual(followers[0]?.events().flatMap(({ id }) => id ?? []));
    }
  });

  /* ─── What a client may not ─── */

  test('refuses an id that is no position in it: 404', async () => {
    const { api, app, store } = await start();
    const client = await serve(api);
    for (const contextId of ['chat', 'other']) {
      await (await app.start(Ask.make({ text: 'one' }), { contextId })).outcome();
    }
    const idsIn = async (contextId: string): Promise<string[]> =>
      (await app.history({ contextId }).context()).events.map(({ meta }) => sseEventId(meta) ?? '');
    const [id = ''] = await idsIn('chat');
    const [ofOther = ''] = await idsIn('other');

    const ids = [ofOther, 'other//', `${id}0`, 'chat/x/y', 'chat/%/x', 'chat', '//', 'nonsense'];
    const refuses = async (lastEventId: string): Promise<void> => {
      const refused = await client.follow({ lastEventId });
      expect([lastEventId, refused.status]).toEqual([lastEventId, 404]);
      expect(refused.headers.get('content-type')).toBe('application/json');
      expect(await refused.json()).toEqual({ error: 'position_not_found' });
    };
    for (const wrong of ids) await refuses(wrong);
    await store.deleteContext?.({ namespace: 'anonymous', contextId: 'chat' });
    await refuses(id);
  });

  test('asks auth, which knows the conversation, and nobody reads that of somebody else', async () => {
    const auth = vi.fn<NonNullable<SseProxyConsumerOptions['auth']>>(async (req, { event }) => {
      expect(await event()).toBeUndefined();
      const headers = (req.request?.headers ??
        new Headers((req.req as { headers: Record<string, string> }).headers)) as Headers;
      const id = headers.get('x-user');
      return id === null
        ? { allowed: false, message: 'Who?' }
        : { allowed: true, principal: { id } };
    });
    const { api, app } = await start({ auth });
    const client = await serve(api);
    const as = (user: string): Following => ({ headers: { 'x-user': user } });

    const denied = await client.follow();
    expect([denied.status, await denied.text()]).toEqual([401, 'Who?']);
    expect(auth.mock.lastCall?.[0]).toMatchObject({ contextId: 'chat' });

    const his = read(await client.follow(as('bob')));
    const hers = read(await client.follow(as('eve')));
    const say = async (text: string, id: string) =>
      (await app.start(Ask.make({ text }), { ...scope, principal: { id } })).outcome();
    await say('one', 'bob');
    await say('two', 'eve');
    await vi.waitFor(() => expect(his.names()).toEqual(run));
    await vi.waitFor(() => expect(hers.names()).toEqual(run));
    expect(JSON.stringify(hers.frames())).not.toContain('one');

    // One that somebody else has is answered like one that nobody has.
    const answers = [];
    for (const conversation of ['chat', 'nobodys']) {
      const position = his.position().replace('chat', conversation);
      const come = async (following: Following) => {
        const response = await client.follow({ ...as('mallory'), conversation, ...following });
        if (response.status !== 200) return [response.status, await response.text()];
        const reading = read(response);
        await vi.waitFor(() => expect(reading.blocks()).toHaveLength(2));
        return reading.blocks().join().replace(conversation, 'the one');
      };
      answers.push([await come({}), await come({ lastEventId: position })]);
    }
    expect(answers[0]).toEqual([
      ': open,id: the one//',
      [404, JSON.stringify({ error: 'position_not_found' })],
    ]);
    expect(answers[1]).toEqual(answers[0]);
  });

  test('refuses a request that names none, or that of a child run', async () => {
    const { api } = await start();
    const client = await serve(api);
    const follow = async (conversation: string) => {
      const response = await client.follow({ conversation });
      return [response.status, await response.json()];
    };
    const path = 'contextId';
    const message = expect.stringContaining('1 to 255 characters') as string;
    const issues = { error: 'invalid_request', issues: [{ path, message }] };
    expect(await follow('')).toEqual([400, issues]);
    expect(await follow('x'.repeat(256))).toEqual([400, issues]);
    const handler = FetchEndpoint.from(api, {
      requestToContextId: () => null,
    }).conversationHandler();
    expect(await (await handler(new Request('http://test/'))).json()).toEqual(issues);
    // Whether there is one or not.
    expect(await follow(`${childContextPrefix('chat')}call/1`)).toEqual([
      404,
      { error: 'conversation_not_found' },
    ]);
  });

  test('begins no run, whatever the request says', async () => {
    const onRequest = vi.fn();
    const { api, app } = await start({ triggerEvents: [], onRequest });
    const client = await serve(api);
    const following = read(await client.follow({ payload: '{"text":"mine"}' }));
    // Of a page on another origin, too: it only reads, if that lets it (CORS).
    const elsewhere = { 'sec-fetch-site': 'cross-site' };
    const other = read(await client.follow({ headers: elsewhere }));
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    await vi.waitFor(() => expect(other.names()).toEqual(run));
    await vi.waitFor(() => expect(following.names()).toEqual(run));
    expect(onRequest).not.toHaveBeenCalled();
  });

  test.each([
    '/events',
    '/chat',
  ] as const)('answers a HEAD of %s with the headers alone: nobody is there to read', async (path) => {
    // Servers that have no route for it give it to that for GET, and drop the body.
    const auth = vi.fn(async () => ({ allowed: true }));
    const { api, app, network } = await start({ auth });
    const client = await serve(api);
    const asked: Following = { path, method: 'HEAD', payload: '{"text":"mine"}' };
    const { status, headers, text } = await client.follow(asked).then(async (response) => ({
      status: response.status,
      headers: response.headers,
      text: await Promise.race([response.text(), sleep(200).then(() => 'goes on')]),
    }));
    expect([status, headers.get('content-type'), text]).toEqual([200, 'text/event-stream', '']);
    expect(auth).toHaveBeenCalledOnce();
    expect(network.getRunRegistry().watchers()).toBe(0);
    expect((await app.history(scope).context()).events).toEqual([]);

    auth.mockResolvedValue({ allowed: false });
    expect((await client.follow(asked)).status).toBe(401);
  });

  /* ─── Which events ─── */

  test('has what the handle lets through: its events, its messages', async () => {
    const { api } = await start({
      events: ['answer'],
      errorMessage: ({ message }) => `Sorry: ${message.length}`,
    });
    const client = await serve(api);
    const following = read(await client.follow());
    for (const text of ['one', 'fail']) await (await client.send(text)).text();
    // The ends of runs always come: a client has to know.
    await vi.waitFor(() => expect(following.names()).toEqual(['answer', completed, failed]));
    const { payload } = following.events().at(-1)?.data as Envelope;
    expect(payload).toMatchObject({ error: { message: 'Sorry: 17' } });
  });

  test('says of child runs that they began and ended, and with `children` all', async () => {
    const without = await start();
    const having = await start({ children: true });
    const inside = [childStarted, 'found', completed, childEnded];

    const [client, all] = [await serve(without.api), await serve(having.api)];
    const [following, followingAll] = [read(await client.follow()), read(await all.follow())];
    const [stream, streamOfAll] = [read(await client.send('look')), read(await all.send('look'))];
    await Promise.all([stream.done, streamOfAll.done]);

    const names = (between: string[]) =>
      gets([...wholeRun.slice(0, 3), ...between, ...wholeRun.slice(3)]);
    const blocks = (stream: ReturnType<typeof read>) =>
      stream
        .blocks()
        .slice(2)
        .filter((block) => !isThere || !block.includes('event: token'));
    await vi.waitFor(() => expect(following.names()).toEqual(names([childStarted, childEnded])));
    await vi.waitFor(() => expect(followingAll.names()).toEqual(names(inside)));
    expect(blocks(following)).toEqual(blocks(stream));
    expect(blocks(followingAll)).toEqual(blocks(streamOfAll));

    // A client that gets none of their events is not told where they are.
    expect(JSON.stringify(following.frames())).not.toContain('m4trix:child/');
    expect(JSON.stringify(followingAll.frames())).toContain('m4trix:child/');
    // An event of a child run is no position in the conversation.
    const withoutId = followingAll.events().filter(({ id }) => id === undefined);
    expect(withoutId.map(({ event }) => event)).toEqual(
      gets(['token', 'token', 'found', completed]),
    );
    // Coming back before the child run brings all of it again.
    const { id } = followingAll.events().find(({ event }) => event === 'noted') as Frame;
    const again = read(await all.follow({ lastEventId: id }));
    await vi.waitFor(() => expect(again.names()).toEqual([...inside, 'answer', completed]));
  });

  test('says no more of a child run in the conversation itself, which has ids for it', async () => {
    const without = await start();
    const having = await start({ children: true });
    const [client, all] = [await serve(without.api), await serve(having.api)];
    const [following, followingAll] = [read(await client.follow()), read(await all.follow())];
    for (const each of [client, all]) await (await each.send('look here')).text();
    const names = (between: string[]) =>
      gets([
        ...wholeRun.slice(0, 3),
        ...[childStarted, ...between, childEnded],
        ...wholeRun.slice(3),
      ]);
    await vi.waitFor(() => expect(following.names()).toEqual(names([])));
    await vi.waitFor(() => expect(followingAll.names()).toEqual(names(['found', completed])));
    const found = followingAll.events().find(({ event }) => event === 'found') as Frame;
    const again = read(await all.follow({ lastEventId: found.id }));
    await vi.waitFor(() =>
      expect(again.names()).toEqual([completed, childEnded, 'answer', completed]),
    );
  });

  /* ─── Its reader ─── */

  test.skipIf(isThere).each([20, 0])(
    'is a reader of the runs in it (reconnectWindow %i)',
    async (reconnectWindow) => {
      const { api, release } = await start({ reconnectWindow });
      const client = await serve(api);
      const following = read(await client.follow());
      const sending = read(await client.send('slow'));
      await vi.waitFor(() => expect(sending.names()).toHaveLength(3));
      // The page that began it is gone, and longer than the window.
      await sending.leave();
      await new Promise((resolve) => setTimeout(resolve, 60));
      release.open();
      await vi.waitFor(() => expect(following.names()).toEqual(run));

      // Nobody is left.
      const other = await start({ reconnectWindow });
      const second = await serve(other.api);
      const last = read(await second.follow());
      const alone = read(await second.send('slow'));
      await vi.waitFor(() => expect(alone.names()).toHaveLength(3));
      await alone.leave();
      await last.leave();
      await vi.waitFor(async () => {
        const { events } = await other.app.history(scope).context();
        expect(events.at(-1)?.name).toBe(cancelled);
      });
    },
  );

  test('gives up its place as soon as its client is gone', async () => {
    const { api, network } = await start();
    const client = await serve(api);
    const { watchers } = network.getRunRegistry();
    expect(watchers()).toBe(0);

    const controller = new AbortController();
    const aborted = read(await client.follow({ signal: controller.signal }));
    const cancelledBody = read(await client.follow());
    expect(watchers()).toBe(2);
    // Nothing happens in the conversation meanwhile.
    controller.abort();
    await vi.waitFor(() => expect(watchers()).toBe(1));
    await cancelledBody.leave();
    await vi.waitFor(() => expect(watchers()).toBe(0));
    expect(aborted.names()).toEqual([]);

    // Gone before it got an answer.
    const early = new AbortController();
    const following = client.follow({ signal: early.signal });
    early.abort();
    await following.catch(() => {});
    await vi.waitFor(() => expect(watchers()).toBe(0));
  });

  /* ─── When something fails ─── */

  // With its runs elsewhere nothing says that there is more to read: it just looks again.
  test.skipIf(isThere)(
    'ends without a word about a run when the store fails, and its client misses nothing',
    async () => {
      const store = createInMemoryNetworkStore();
      let isAway = false;
      const readContext: AgentNetworkStore['readContext'] = async (...args) => {
        if (isAway) throw new Error('the store is away');
        return store.readContext(...args);
      };
      const { api, app } = await start({}, { store: { ...store, readContext } });
      const logger = { warn: vi.fn(), error: vi.fn() };
      const client = await serve(api, { logger });
      const following = read(await client.follow());
      const say = async (text: string) => (await app.start(Ask.make({ text }), scope)).outcome();
      await say('one');
      await vi.waitFor(() => expect(following.names()).toEqual(run));
      isAway = true;
      await say('two');
      // Who comes back meanwhile is told where it is, and to come back again: after an error an
      // `EventSource` would stay away for good. Who comes for the first time has no position yet.
      const refused = client.follow().catch(() => null);
      const back = [following.position(), 'chat//'].map(async (lastEventId) => {
        const again = read(await client.follow({ lastEventId }));
        await again.done;
        expect(again.frames().slice(1)).toEqual([{ id: lastEventId }]);
      });
      await Promise.all(back);
      await following.done;
      expect(following.names()).not.toContain(failed);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('SSE stream failed'),
        expect.objectContaining({ message: 'the store is away' }),
      );

      expect((await refused)?.ok ?? false).toBe(false);
      isAway = false;
      const again = read(await client.follow({ lastEventId: following.position() }));
      const seen = () => [...following.events(), ...again.events()];
      await vi.waitFor(() =>
        expect(seen().flatMap(({ id, event }) => (id ? [event] : []))).toEqual(
          lasting([...run, ...run]),
        ),
      );
    },
    20_000,
  );

  test('ends when the conversation is dropped, and is a 404 for who comes back', async () => {
    const { api, app, store } = await start();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const client = await serve(api, { logger });
    const following = read(await client.follow());
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    await vi.waitFor(() => expect(following.names()).toEqual(run));
    await store.deleteContext?.({ namespace: 'anonymous', contextId: 'chat' });
    await app.start(Ask.make({ text: 'two' }), scope);
    await following.done;
    expect(following.names()).toEqual(run);
    expect(logger.error).not.toHaveBeenCalled();
    expect((await client.follow({ lastEventId: following.position() })).status).toBe(404);
  });

  test('sends its first bytes and a heartbeat while nothing happens', async () => {
    const { api } = await start();
    const client = await serve(api, { heartbeat: 5 });
    const following = read(await client.follow());
    await vi.waitFor(() => expect(following.blocks().length).toBeGreaterThan(4));
    expect(following.blocks().slice(0, 4)).toEqual([': open', 'id: chat//', ': ping', ': ping']);
  });

  /* ─── Setup ─── */

  test.skipIf(isThere)(
    'also of `network.expose`: the runs of its requests, while they go on here',
    async () => {
      const { network } = createNetwork();
      const api = network.expose(registerSSEStream({ triggerEvents: [Ask] }));
      const client = await serve(async () => api);
      const following = read(await client.follow());
      for (const text of ['one', 'two']) await (await client.send(text)).text();
      await vi.waitFor(() => expect(following.names()).toEqual([...run, ...run]));
      const again = read(await client.follow({ lastEventId: 'chat//' }));
      await vi.waitFor(() => expect(again.names()).toEqual(lasting([...run, ...run])));
    },
  );

  test('needs a requestToContextId, and a handle that can', async () => {
    const { api } = await start();
    const { createConversationStream: _, ...without } = api;
    const Endpoint = { FetchEndpoint, ExpressEndpoint }[adapter] as typeof FetchEndpoint;
    expect(() => Endpoint.from(api).conversationHandler()).toThrow(
      `${adapter}.conversationHandler: ${adapter}.from() needs requestToContextId`,
    );
    const from = (source: ExposedAPI) =>
      Endpoint.from(source, { requestToContextId: () => 'chat' }).conversationHandler();
    expect(() => from(without)).toThrow(
      `${adapter}.conversationHandler: the handle has no createConversationStream()`,
    );
    expect(from(api)).toBeInstanceOf(Function);
  });
});

test('an event that cannot be written ends the stream it was for, and nothing else', async () => {
  // An invalid date is one, and has no ISO string.
  const Moment = S.String.pipe(
    S.decodeTo(S.instanceOf(Date), {
      decode: SchemaGetter.transform((text) => new Date(text)),
      encode: SchemaGetter.transform((date) => date.toISOString()),
    }),
  );
  const Tick = AgentNetworkEvent.of('tick', S.Struct({ at: Moment }), { transient: true });
  const heard: string[] = [];
  const logger = { warn: vi.fn(), error: vi.fn() };
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      registerAgent(
        Agent.of('clock')
          .listensTo([Ask])
          .emits([Tick, Answer])
          .logic(async ({ emit }) => {
            emit(Tick.make({ at: new Date(Number.NaN) }));
            await emit(Answer.make({ text: 'late' }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
      registerAgent(
        Agent.of('listener')
          .listensTo([Tick, Answer])
          .logic(async ({ triggerEvent }) => void heard.push(triggerEvent.name)),
      ).subscribe(mainChannel);
    },
    { logger },
  );
  const app = await network.start();
  open.push(() => app.stop());
  const client = await onFetch(app.expose(registerSSEStream({})));
  const following = read(await client.follow());
  const run = await app.start(Ask.make({ text: 'time' }), scope);
  expect((await run.outcome()).status).toBe('completed');
  await following.done;

  expect(following.names()).toEqual(['ask']);
  expect(heard).toEqual(['tick', 'answer']);
  expect(logger.error).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('SSE stream failed'),
    expect.any(Error),
  );
  // It comes back, and goes on after that.
  const again = read(await client.follow({ lastEventId: following.position() }));
  await vi.waitFor(() => expect(again.names()).toEqual(['answer', completed]));
});

test.each([
  ['comes back', true],
  ['is new', false],
])('the store is not asked any more for a client that %s and leaves before its answer', async (_, isBack) => {
  const inner = createInMemoryNetworkStore();
  const client = new AbortController();
  let pages = 0;
  const readContext: AgentNetworkStore['readContext'] = async (...args) => {
    pages += 1;
    if (pages === (isBack ? 2 : 1)) client.abort();
    if (!isBack) throw new Error('the store is away');
    return inner.readContext(...args);
  };
  const { api, network } = await start({}, { store: { ...inner, readContext } });
  const idOf = (index: number) => ({ runId: 'r', contextId: 'chat', eventId: `e${index}` });
  for (let index = 0; index < 450; index++) {
    const event = { name: 'answer', meta: idOf(index), payload: { text: 'one' } };
    await inner.append({ namespace: 'anonymous', contextId: 'chat' }, event);
  }
  const headers = isBack ? { 'Last-Event-ID': sseEventId(idOf(0)) as string } : undefined;
  const request = new Request('http://test', { headers, signal: client.signal });
  const seen: Envelope[] = [];
  await api.createConversationStream({ request, ...scope }, async (stream) => {
    for await (const event of stream) seen.push(event);
  });
  await sleep(150);
  expect(pages).toBe(isBack ? 2 : 1);
  expect(seen).toEqual([]);
  expect(network.getRunRegistry().watchers()).toBe(0);
});

/** Every event takes a while to be told. */
const slowToTell = (): AgentNetworkSetupOptions => ({
  networkTracer: {
    ...noopNetworkTracer,
    onEventPublish: () => new Promise<void>((resolve) => setTimeout(resolve, 10)),
  },
});
