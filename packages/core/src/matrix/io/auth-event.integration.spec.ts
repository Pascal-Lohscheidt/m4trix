/** What `auth` learns of the event that a request sends. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { ExpressEndpoint, type ExpressResponse } from './adapters/express-endpoint.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import { registerSSEStream, type SseProxyConsumer } from './proxy-consumer.js';
import type { AuthContext, AuthResult, SentEvent } from './types.js';

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.Trim, limit: S.NumberFromString }));
const Approve = AgentNetworkEvent.of('approve', S.Struct({ id: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({}));

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** The started network, whose agent notes the payloads it gets. */
async function started() {
  const got: unknown[] = [];
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('answers')
          .listensTo([Ask, Approve])
          .emits([Answer])
          .logic(async ({ triggerEvent, emit }) => {
            got.push(triggerEvent.payload);
            emit(Answer.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Answer);
    },
  );
  const app = await network.start();
  apps.push(app);
  return { network, app, got };
}

/** An app with `consumer`, and how it answers. */
async function exposed(consumer: SseProxyConsumer) {
  const { app, got } = await started();
  const endpoint = FetchEndpoint.from(app.expose(consumer));
  const handler = endpoint.handler();
  const send = async (init: RequestInit = {}, query = '') => {
    const response = await handler(new Request(`http://test/api${query}`, init));
    return { status: response.status, body: await response.text() };
  };
  return { app, got, endpoint, send };
}

const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const hi = { text: ' Hi ', limit: '3' };

/** An `auth` that lets everybody in, and what it read. */
function reads() {
  const read: unknown[] = [];
  const auth = async (_request: unknown, { event }: AuthContext): Promise<AuthResult> => {
    read.push(await event());
    return { allowed: true };
  };
  return { read, auth };
}

describe('auth', () => {
  test('gets the event as the agents do, and the run begins with it', async () => {
    const { read, auth } = reads();
    const { send, got } = await exposed(registerSSEStream({ triggerEvents: [Ask], auth }));
    expect((await send(post(hi))).status).toBe(200);
    const payload = encodeURIComponent(JSON.stringify(hi));
    expect((await send({}, `?payload=${payload}`)).status).toBe(200);
    expect(read).toEqual(Array(2).fill({ name: 'ask', payload: { text: 'Hi', limit: 3 } }));
    expect(got).toEqual(Array(2).fill({ text: 'Hi', limit: 3 }));
  });

  test('can let only some send one of several events', async () => {
    const auth = vi.fn();
    const { send, got } = await exposed(
      registerSSEStream({
        triggerEvents: [Ask, Approve],
        auth: async ({ request }, { event }) => {
          auth();
          const sent = await event();
          expectTypeOf(sent).toEqualTypeOf<
            | {
                readonly name: 'ask';
                readonly payload: { readonly text: string; readonly limit: number };
              }
            | { readonly name: 'approve'; readonly payload: { readonly id: string } }
            | undefined
          >();
          if (sent?.name === 'approve') expectTypeOf(sent.payload.id).toEqualTypeOf<string>();
          const isManager = request?.headers.get('x-user') === 'manager';
          return sent?.name === 'approve' && !isManager
            ? { allowed: false, status: 403, message: 'Ask a manager' }
            : { allowed: true };
        },
      }),
    );
    const approve = { name: 'approve', payload: { id: '7' } };
    expect(await send(post(approve))).toEqual({ status: 403, body: 'Ask a manager' });
    expect(got).toEqual([]);
    expect((await send(post(approve, { 'x-user': 'manager' }))).status).toBe(200);
    expect((await send(post({ name: 'ask', payload: hi }))).status).toBe(200);
    expect(got).toEqual([{ id: '7' }, { text: 'Hi', limit: 3 }]);
    expect(auth).toHaveBeenCalledTimes(3);
  });

  test('reads it once, however often it asks', async () => {
    const request = new Request('http://test/api', post(hi));
    const read = vi.spyOn(request.body as ReadableStream, 'getReader');
    const { app, got } = await started();
    const api = app.expose(
      registerSSEStream({
        triggerEvents: [Ask],
        auth: async (_request, { event }) => {
          const [one, other] = await Promise.all([event(), event()]);
          expect(one).toBe(other);
          return { allowed: true };
        },
      }),
    );
    await (await FetchEndpoint.from(api).handler()(request)).text();
    expect(got).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  describe('a body that is wrong', () => {
    const wrong: ReadonlyArray<readonly [string, RequestInit]> = [
      ['does not fit', post({ text: 1 })],
      ['is no JSON', post('{')],
      ['is not declared as JSON', post(hi, { 'content-type': 'text/plain' })],
    ];

    test.each(wrong)('%s: whoever may not ask is told nothing of it', async (_what, init) => {
      const { send } = await exposed(
        registerSSEStream({ triggerEvents: [Ask], auth: () => ({ allowed: false }) }),
      );
      expect(await send(init)).toEqual({ status: 401, body: 'Unauthorized' });
    });

    test.each(wrong)('%s: a 400 when auth asks for it, too', async (_what, init) => {
      const plain = await exposed(registerSSEStream({ triggerEvents: [Ask] }));
      const { read, auth } = reads();
      const { send, got } = await exposed(registerSSEStream({ triggerEvents: [Ask], auth }));
      const answer = await send(init);
      expect(answer.status).toBe(400);
      expect(answer).toEqual(await plain.send(init));
      expect([read, got]).toEqual([[], []]);
    });

    test('is a 400 also when auth does not care, or does not wait for the event', async () => {
      const careless = await exposed(
        registerSSEStream({
          triggerEvents: [Ask],
          auth: async (_request, { event }) => ({
            allowed: await event().then(Boolean, () => true),
          }),
        }),
      );
      expect((await careless.send(post('{'))).status).toBe(400);
      // An unhandled rejection would end the process.
      const hasty = await exposed(
        registerSSEStream({
          triggerEvents: [Ask],
          auth: (_request, { event }) => {
            void event();
            return { allowed: false };
          },
        }),
      );
      expect((await hasty.send(post('{'))).status).toBe(401);
    });

    test('from a page on another origin is a 403', async () => {
      const { read, auth } = reads();
      const { send } = await exposed(registerSSEStream({ triggerEvents: [Ask], auth }));
      const form = { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' };
      expect((await send(post(hi, form))).status).toBe(403);
      expect(read).toEqual([]);
    });
  });

  test('gets nothing from a request that begins no run', async () => {
    const { read, auth } = reads();
    const { app, send, endpoint } = await exposed(
      registerSSEStream({ triggerEvents: [Ask], auth }),
    );
    const { body } = await send(post(hi));
    expect(read.splice(0)).toHaveLength(1);
    const [, id = ''] = /^id: (.+)$/m.exec(body) ?? [];

    // Going on, with a body or without one, and stopping.
    expect((await send(post(hi, { 'last-event-id': id }))).status).toBe(200);
    expect((await send({ method: 'POST', headers: { 'last-event-id': id } })).status).toBe(200);
    expect((await send({}, `?lastEventId=${encodeURIComponent(id)}`)).status).toBe(200);
    const stop = new Request('http://test/api?runId=r1', { method: 'DELETE' });
    expect((await endpoint.cancelHandler()(stop)).status).toBe(404);
    expect(read).toEqual([undefined, undefined, undefined, undefined]);

    // Reading a channel.
    const api = app.expose(registerSSEStream({ auth }));
    await api.createStream({ request: new Request('http://test/api') }, async () => {});
    expect(await api.authorize({})).toBeUndefined();
    expect(read.slice(4)).toEqual([undefined, undefined]);
  });

  test('is told that it cannot know, where onRequest makes the event', async () => {
    const { read, auth } = reads();
    const { send, got } = await exposed(
      registerSSEStream({
        triggerEvents: [Ask],
        auth,
        onRequest: ({ emitStartEvent }) => emitStartEvent({ event: Approve.make({ id: '7' }) }),
      }),
    );
    await expect(send(post({ id: '7' }))).rejects.toThrow('auth: event() cannot tell');
    expect([read, got]).toEqual([[], []]);
  });

  test('without trigger events the event is that of any request', async () => {
    const { network } = await started();
    const { read, auth } = reads();
    const api = network.expose(registerSSEStream({ auth, reconnectWindow: 0 }));
    const stop = new AbortController();
    const request = new Request('http://test/api', { ...post({ free: 1 }), signal: stop.signal });
    await api.createStream({ request }, async () => stop.abort());
    expect(read).toEqual([{ name: 'request', payload: { free: 1 } }]);
  });

  test('with Express: what its body parser left', async () => {
    const { app, got } = await started();
    const { read, auth } = reads();
    const api = app.expose(registerSSEStream({ triggerEvents: [Ask], auth }));
    let status = 200;
    const res: ExpressResponse = {
      setHeader: () => {},
      write: () => {},
      end: () => {},
      status: (code) => {
        status = code;
        return res;
      },
      send: () => {},
      once: () => {},
    };
    const headers = { 'content-type': 'application/json' };
    const handler = ExpressEndpoint.from(api).handler();
    const sent = (body: unknown) => ({ on: () => {}, method: 'POST', headers, body });
    await handler(sent(hi), res);
    expect([status, read, got]).toEqual([200, [{ name: 'ask', payload: got[0] }], [got[0]]]);
    await handler(sent({}), res);
    expect([status, read.length]).toEqual([400, 1]);
  });

  test('types', () => {
    type Sent = SentEvent<readonly [typeof Ask]>;
    expectTypeOf<Sent['name']>().toEqualTypeOf<'ask'>();
    expectTypeOf<SentEvent>().toEqualTypeOf<{ readonly name: string; readonly payload: unknown }>();
    expectTypeOf<AuthContext<Sent>['event']>().toEqualTypeOf<() => Promise<Sent | undefined>>();
    // An `auth` that does not ask, as before, and one for any endpoint.
    registerSSEStream({ triggerEvents: [Ask], auth: () => ({ allowed: true }) });
    registerSSEStream({ triggerEvents: [Ask], auth: reads().auth });
    registerSSEStream({ auth: reads().auth });
  });
});
