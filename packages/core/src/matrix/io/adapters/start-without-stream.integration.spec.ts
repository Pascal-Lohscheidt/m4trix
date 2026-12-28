import { EventEmitter } from 'node:events';
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../../agent-network/agent-network-event.js';
import type { Envelope } from '../../agent-network/envelope.js';
import { RunLifecycleEvent } from '../../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../../agent-network/running-network.js';
import type { AgentNetworkStore } from '../../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../../agent-network/stores/inmemory-network-store.js';
import { ExposeNotAcceptableError } from '../expose-errors.js';
import { registerSSEStream, type SseProxyConsumerOptions } from '../proxy-consumer.js';
import type { AcceptedRun, ExposedAPI, ExposeRequest } from '../types.js';
import { ExpressEndpoint, type ExpressRequest, type ExpressResponse } from './express-endpoint.js';
import { FetchEndpoint } from './fetch-endpoint.js';

/** A request that accepts JSON and no event stream begins a run and gets no stream: a 202. */

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const { completed, cancelled } = RunLifecycleEvent;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** Answers each `ask` once `letGo` was called. */
function createNetwork(options: AgentNetworkSetupOptions = {}) {
  let letGo = (): void => {};
  const wait = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
    registerAgent(
      Agent.of('answerer')
        .listensTo([Ask])
        .emits([Answer])
        .logic(async ({ triggerEvent, emit }) => {
          await wait;
          emit(Answer.make(triggerEvent.payload));
        }),
    )
      .subscribe(mainChannel)
      .publishTo(createChannel('client').proxy(proxy.sse()));
  }, options);
  return { network, letGo };
}

async function start(options: SseProxyConsumerOptions = {}, setup: AgentNetworkSetupOptions = {}) {
  const { network, letGo } = createNetwork(setup);
  const app: RunningNetwork = await network.start();
  apps.push(app);
  const api = app.expose(registerSSEStream({ triggerEvents: [Ask], ...options }));
  const eventsIn = async (contextId = 'chat') =>
    (await app.history({ contextId }).context()).events.map(({ name }) => name);
  return { network, app, api, letGo, eventsIn };
}

type Sent = { readonly accept?: string; readonly body?: string; readonly lastEventId?: string };
type Answered = { readonly status: number; readonly type: string | null; readonly text: string };
/** Sends a request to a handler and reads its answer to the end. */
type Send = (api: ExposedAPI, sent: Sent) => Promise<Answered>;

const ids = { requestToContextId: () => 'chat', requestToRunId: () => 'run' };
const ASK = '{"text":"hi"}';
const headersOf = ({ accept, lastEventId }: Sent): Record<string, string> => ({
  'content-type': 'application/json',
  ...(accept !== undefined && { accept }),
  ...(lastEventId !== undefined && { 'last-event-id': lastEventId }),
});

const toFetch: Send = async (api, sent) => {
  const headers = headersOf(sent);
  const init = { method: 'POST', headers, body: sent.body ?? ASK };
  const response = await FetchEndpoint.from(api, ids).handler()(new Request('http://x/', init));
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    text: await response.text(),
  };
};

const toExpress: Send = async (api, sent) => {
  const headers: Record<string, unknown> = {};
  let status = 200;
  let text = '';
  const over = new Promise<void>((resolve) => {
    const res: ExpressResponse = Object.assign(new EventEmitter(), {
      setHeader: (name: string, value: unknown) => {
        headers[name.toLowerCase()] = value;
      },
      status: (code: number) => {
        status = code;
        return res;
      },
      write: (chunk: Uint8Array) => {
        text += new TextDecoder().decode(chunk);
      },
      send: (body: string) => {
        text = body;
        res.end();
      },
      end: () => {
        resolve();
        // As Node does once a response is over.
        (res as unknown as EventEmitter).emit('close');
      },
    });
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      headers: headersOf(sent),
      body: JSON.parse(sent.body ?? ASK),
    });
    const next = (error: unknown): void => {
      status = 500;
      text = String(error);
      resolve();
    };
    void ExpressEndpoint.from(api, ids).handler()(req as unknown as ExpressRequest, res, next);
  });
  await over;
  return { status, type: (headers['content-type'] as string | undefined) ?? null, text };
};

const JSON_ONLY = { accept: 'application/json' };

describe.each([
  ['FetchEndpoint', toFetch],
  ['ExpressEndpoint', toExpress],
])('%s: a request that accepts JSON and no event stream', (_, send) => {
  test('is answered as soon as its run has begun, with where its events are', async () => {
    const { app, api, letGo, eventsIn } = await start();
    const { status, type, text } = await send(api, JSON_ONLY);
    expect([status, type]).toEqual([202, 'application/json']);
    const accepted = JSON.parse(text) as AcceptedRun;
    // It goes on, and what it began with is stored.
    const [begun] = (await app.history({ contextId: 'chat' }).context()).events;
    expect(begun).toMatchObject({ name: 'ask', payload: { text: 'hi' } });
    const lastEventId = `chat/run/${begun?.meta.eventId}`;
    expect(accepted).toEqual({ runId: 'run', contextId: 'chat', lastEventId });

    // Its events come after that position: on a stream of the conversation, and on one of its own.
    const follow = FetchEndpoint.from(api, ids).conversationHandler();
    const get = (handler: typeof follow) =>
      handler(new Request('http://x/', { headers: { 'last-event-id': lastEventId } }));
    const following = (await get(follow)).body?.getReader();
    const resumed = await get(FetchEndpoint.from(api, ids).handler());
    letGo();
    expect(namesIn(await resumed.text())).toEqual(['answer', completed]);
    expect(await eventsIn()).toEqual(['ask', 'answer', completed]);
    let seen = '';
    while (!seen.includes(completed)) {
      seen += new TextDecoder().decode((await following?.read())?.value);
    }
    expect(namesIn(seen)).toEqual(['answer', completed]);
    await following?.cancel();
  });

  test.each([
    ['application/json', true],
    ['Application/JSON; charset=utf-8, application/problem+json;q=0.5', true],
    ['application/*', true],
    ['application/json, text/event-stream;q=0', true],
    [undefined, false],
    ['', false],
    ['*/*', false],
    ['text/event-stream', false],
    ['application/json, text/plain, */*', false],
    ['application/json, text/event-stream', false],
    ['application/json, text/*;q=0.1', false],
    ['application/json;q=0', false],
    ['text/html', false],
  ])('is one with `accept: %s`: %s', async (accept, isOne) => {
    const { api, letGo } = await start();
    letGo();
    const { status, type } = await send(api, { accept });
    expect([status, type]).toEqual(isOne ? [202, 'application/json'] : [200, 'text/event-stream']);
  });

  test('gets the errors of any other', async () => {
    const auth = vi.fn<NonNullable<SseProxyConsumerOptions['auth']>>(async (_req, { event }) => {
      const sent = (await event()) as { payload: { text: string } } | undefined;
      return sent?.payload.text === 'no' ? { allowed: false } : { allowed: true };
    });
    const { app, api, letGo, eventsIn } = await start({ auth });
    expect(await send(api, { ...JSON_ONLY, body: '{"text":"no"}' })).toMatchObject({
      status: 401,
      text: 'Unauthorized',
    });
    const wrong = await send(api, { ...JSON_ONLY, body: '{"text":1}' });
    expect([wrong.status, JSON.parse(wrong.text).error]).toEqual([400, 'invalid_request']);
    expect(await eventsIn()).toEqual([]);

    expect((await send(api, JSON_ONLY)).status).toBe(202);
    expect(await send(api, JSON_ONLY)).toMatchObject({ status: 409 });
    letGo();
    await vi.waitFor(async () => expect(await eventsIn()).toContain(completed));
    await app.stop();
    expect(await send(api, JSON_ONLY)).toMatchObject({
      status: 503,
      text: '{"error":"network_stopped"}',
    });
  });

  test('is a 406 without an app: its run would be over with the answer', async () => {
    const { network } = createNetwork();
    const isAllowed = vi.fn(() => ({ allowed: false }) as const);
    const triggerEvents = [Ask];
    const refusing = network.expose(registerSSEStream({ triggerEvents, auth: isAllowed }));
    // Who may not ask is told that first.
    expect((await send(refusing, JSON_ONLY)).status).toBe(401);

    const store = createInMemoryNetworkStore();
    const append = vi.spyOn(store, 'append');
    const api = createNetwork({ store }).network.expose(registerSSEStream({ triggerEvents }));
    const { status, text } = await send(api, JSON_ONLY);
    expect([status, JSON.parse(text)]).toEqual([
      406,
      { error: 'not_acceptable', message: expect.stringContaining('app.expose') as string },
    ]);
    expect(append).not.toHaveBeenCalled();
  });

  test('that begins no run in `onRequest` is a 204', async () => {
    const { api } = await start({ triggerEvents: [], onRequest: () => {} });
    expect(await send(api, JSON_ONLY)).toMatchObject({ status: 204, text: '' });
  });

  test('that goes on with a run, or reads a channel, gets its stream all the same', async () => {
    const { app, api, letGo } = await start();
    const { text } = await send(api, JSON_ONLY);
    const { lastEventId } = JSON.parse(text) as AcceptedRun;
    letGo();
    const resumed = await send(api, { ...JSON_ONLY, lastEventId });
    expect([resumed.status, resumed.type]).toEqual([200, 'text/event-stream']);
    expect(namesIn(resumed.text)).toEqual(['answer', completed]);

    const isAsked = vi.fn(() => ({ allowed: true }) as const);
    const reading = send(app.expose(registerSSEStream({ auth: isAsked })), JSON_ONLY);
    await vi.waitFor(() => expect(isAsked).toHaveBeenCalled());
    await app.stop();
    expect(await reading).toMatchObject({ status: 200, type: 'text/event-stream' });
  });

  test('fails when what the run was to begin with could not be stored', async () => {
    const store = createInMemoryNetworkStore();
    const append = async (): Promise<never> => {
      throw new Error('the store is away');
    };
    const { api } = await start({}, { store: { ...store, append }, logger: silent });
    const answer = send(api, JSON_ONLY);
    // Fetch: the server answers it. Express: `next` does.
    if (send === toFetch) await expect(answer).rejects.toThrow('Could not write');
    else
      expect(await answer).toMatchObject({ status: 500, text: expect.stringContaining('store') });
  }, 20_000);

  test.each([
    ['is stored in the end', true],
    ['is not', false],
  ])('is told what became of its run when the app stops meanwhile: its event %s', async (_, isStored) => {
    const store = createInMemoryNetworkStore();
    let decide = (): void => {};
    const decided = new Promise<void>((resolve) => {
      decide = resolve;
    });
    const append = vi.fn<AgentNetworkStore['append']>(async (...args) => {
      await decided;
      if (!isStored) throw new Error('the store is away');
      return store.append(...args);
    });
    const { app, api, eventsIn } = await start({}, { store: { ...store, append }, logger: silent });
    const answer = send(api, JSON_ONLY);
    await vi.waitFor(() => expect(append).toHaveBeenCalled());
    const stopping = app.stop();
    await sleep(20);
    decide();
    // With a 503 the client may send it again, to the next process.
    const { status, text } = await answer;
    expect([status, JSON.parse(text)]).toEqual(
      isStored
        ? [202, expect.objectContaining({ runId: 'run' })]
        : [503, { error: 'network_stopped' }],
    );
    await stopping;
    expect(await eventsIn()).toEqual(isStored ? ['ask', cancelled] : []);
  });

  test('needs a reader for its run like any other: without one, it ends with the window', async () => {
    const { api, app, eventsIn } = await start({ reconnectWindow: 30 });
    await send(api, JSON_ONLY);
    await vi.waitFor(async () => expect(await eventsIn()).toEqual(['ask', cancelled]));

    // Who follows the conversation reads it.
    const second = await start({ reconnectWindow: 0 });
    const iterator = second.app.events({ contextId: 'chat' })[Symbol.asyncIterator]();
    const names: string[] = [];
    const reading = (async () => {
      while (!names.includes(completed))
        names.push(((await iterator.next()).value as Envelope).name);
    })();
    await send(second.api, JSON_ONLY);
    await vi.waitFor(() => expect(names).toEqual(['ask']));
    await sleep(20);
    second.letGo();
    await reading;
    expect(names).toEqual(['ask', 'answer', completed]);
    await iterator.return?.();
    expect(app).toBeDefined();
  });

  test('that begins several runs: each of them needs a reader, and none ends with another', async () => {
    const beginTwo = async (reconnectWindow: number) => {
      const started = await start({
        triggerEvents: [],
        reconnectWindow,
        onRequest: ({ emitStartEvent }) => {
          for (const id of ['first', 'second']) {
            emitStartEvent({ event: Ask.make({ text: id }), runId: id, contextId: id });
          }
        },
      });
      const iterator = started.app.events({ contextId: 'second' })[Symbol.asyncIterator]();
      const following = iterator.next();
      const accepted = JSON.parse((await send(started.api, JSON_ONLY)).text) as AcceptedRun;
      expect(accepted).toMatchObject({ runId: 'first', contextId: 'first' });
      await following;
      return { ...started, iterator };
    };

    const { app, eventsIn, letGo } = await beginTwo(Number.POSITIVE_INFINITY);
    await app.cancel('first');
    await sleep(20);
    expect(await eventsIn('second')).toEqual(['ask']);
    letGo();
    await vi.waitFor(async () =>
      expect(await eventsIn('second')).toEqual(['ask', 'answer', completed]),
    );

    const second = await beginTwo(30);
    await vi.waitFor(async () =>
      expect(await second.eventsIn('first')).toEqual(['ask', cancelled]),
    );
    await sleep(60);
    expect(await second.eventsIn('second')).toEqual(['ask']);
    await second.iterator.return?.();
    await vi.waitFor(async () =>
      expect(await second.eventsIn('second')).toEqual(['ask', cancelled]),
    );
  });
});

describe('startRun of a handle', () => {
  const request = (): ExposeRequest => ({
    request: new Request('http://x/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: ASK,
    }),
  });

  test('begins the run of a request; its ids are made when it has none', async () => {
    const { api, letGo, eventsIn } = await start();
    const accepted = (await api.startRun?.(request())) as AcceptedRun;
    expect(accepted.lastEventId.startsWith(`${accepted.contextId}/${accepted.runId}/`)).toBe(true);
    letGo();
    await vi.waitFor(async () => expect(await eventsIn(accepted.contextId)).toContain(completed));
    expectTypeOf(api.startRun).toEqualTypeOf<
      ((req: ExposeRequest) => Promise<AcceptedRun | undefined>) | undefined
    >();
  });

  test('is not there when its requests begin none, and rejects without an app', async () => {
    const { app } = await start();
    expect(app.expose(registerSSEStream()).startRun).toBeUndefined();
    const api = createNetwork().network.expose(registerSSEStream({ triggerEvents: [Ask] }));
    await expect(api.startRun?.(request())).rejects.toThrow(ExposeNotAcceptableError);
  });

  test('a run that is over by then is one, too', async () => {
    const { app, eventsIn } = await start();
    const contextId = 'chat';
    const api = app.expose(
      registerSSEStream({
        onRequest: async ({ emitStartEvent }) => {
          emitStartEvent({ event: Ask.make({ text: 'hi' }), runId: 'mine', contextId });
          await vi.waitFor(async () => expect(await eventsIn()).toEqual(['ask']));
          await app.cancel('mine');
        },
      }),
    );
    expect(await api.startRun?.(request())).toMatchObject({ runId: 'mine', contextId });
    expect(await eventsIn()).toEqual(['ask', cancelled]);
  });
});

const silent = { warn: () => {}, error: () => {} };
/** The names of the events of an SSE stream. */
const namesIn = (text: string): string[] =>
  [...text.matchAll(/^event: (.*)$/gm)].map(([, name]) => name as string);
