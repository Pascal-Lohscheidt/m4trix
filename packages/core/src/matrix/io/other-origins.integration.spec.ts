/** What a page on another origin can do with the cookies of a user: nothing the server did not allow. */
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import {
  ExpressEndpoint,
  type ExpressHandler,
  type ExpressResponse,
} from './adapters/express-endpoint.js';
import { FetchEndpoint, type FetchHandler } from './adapters/fetch-endpoint.js';
import { registerSSEStream, type SseProxyConsumerOptions } from './proxy-consumer.js';
import type { ExposedStream, ExposeRequest } from './types.js';

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.optionalKey(S.String) }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({}));

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** An app whose agent notes what it is asked, and answers, unless it is asked to `wait`. */
async function exposed(options: SseProxyConsumerOptions = { triggerEvents: [Ask] }) {
  const asked: Array<string | undefined> = [];
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('answers')
          .listensTo([Ask])
          .emits([Answer])
          .logic(async ({ triggerEvent, emit, signal }) => {
            const { text } = triggerEvent.payload;
            asked.push(text);
            if (text === 'wait') {
              await new Promise((resolve) => signal.addEventListener('abort', resolve));
            } else emit(Answer.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Answer);
    },
  );
  const app = await network.start();
  apps.push(app);
  const api = app.expose(registerSSEStream(options));
  return { app, api, asked };
}

type Sent = {
  readonly method: string;
  readonly query?: string;
  readonly type?: string;
  readonly body?: string;
  /** What a body parser of Express makes of `body`. */
  readonly parsed?: unknown;
  readonly headers?: Record<string, string>;
};
type Answered = { readonly status: number; readonly body: string };

const headersOf = ({ type, headers }: Sent) => ({
  ...(type !== undefined && { 'content-type': type }),
  ...headers,
});

/** What a route of `FetchEndpoint` answers: that is one of Next.js, Hono, Bun and Deno. */
async function viaFetch(route: FetchHandler, sent: Sent): Promise<Answered> {
  const { method, query = '', body } = sent;
  const request = new Request(`http://shop.example/api${query}`, {
    method,
    headers: headersOf(sent),
    // Without a content type of its own, as `Request` would make one up for a string.
    ...(body !== undefined && { body: new TextEncoder().encode(body) }),
  });
  const response = await route(request);
  return { status: response.status, body: await response.text() };
}

async function viaExpress(route: ExpressHandler, sent: Sent): Promise<Answered> {
  const { method, query = '', body, parsed } = sent;
  let status = 200;
  let text = '';
  const res: ExpressResponse = {
    setHeader: () => {},
    write: (chunk) => {
      text += new TextDecoder().decode(chunk);
    },
    end: () => {},
    status: (code) => {
      status = code;
      return res;
    },
    send: (it) => {
      text += it;
    },
    once: () => {},
  };
  const length = body === undefined ? {} : { 'content-length': `${body.length}` };
  const headers = { ...headersOf(sent), ...length };
  const req = { on: () => {}, method, url: `/api${query}`, headers, body: parsed };
  await route(req, res);
  return { status, body: text };
}

type Api = Awaited<ReturnType<typeof exposed>>['api'];
const servers = [
  {
    server: 'FetchEndpoint',
    begin: (api: Api, sent: Sent) => viaFetch(FetchEndpoint.from(api).handler(), sent),
    stop: (api: Api, sent: Sent) => viaFetch(FetchEndpoint.from(api).cancelHandler(), sent),
  },
  {
    server: 'ExpressEndpoint',
    begin: (api: Api, sent: Sent) => viaExpress(ExpressEndpoint.from(api).handler(), sent),
    stop: (api: Api, sent: Sent) => viaExpress(ExpressEndpoint.from(api).cancelHandler(), sent),
  },
] as const;

const FORM = 'application/x-www-form-urlencoded';
const hi = { text: 'Hi' };
const inQuery = `?payload=${encodeURIComponent(JSON.stringify(hi))}`;
const from = (site: string): Record<string, string> => ({ 'sec-fetch-site': site });

const refusal = {
  error: 'cross_origin',
  message:
    'A page on another origin has to send this as a POST with content-type: application/json',
};

describe.each(servers)('$server', ({ begin, stop }) => {
  describe('what a browser sends without asking the server first', () => {
    /** With what each gets from a page of the same origin, and from what is no browser. */
    const unasked: ReadonlyArray<readonly [string, Sent, number]> = [
      ['a GET, as of a link, an image or an EventSource', { method: 'GET', query: inQuery }, 200],
      ['the preflight itself, where a route takes all methods', { method: 'OPTIONS' }, 200],
      ['a POST without a body', { method: 'POST' }, 200],
      ['a form', { method: 'POST', type: FORM, body: 'text=Hi', parsed: {} }, 400],
      [
        'a form with files',
        { method: 'POST', type: 'multipart/form-data; boundary=json', body: '--json--' },
        400,
      ],
      ['JSON as text', { method: 'POST', type: 'text/plain', body: JSON.stringify(hi) }, 400],
      [
        'JSON as text, with a parameter that says so',
        { method: 'POST', type: 'text/plain; x=json', body: JSON.stringify(hi) },
        400,
      ],
      ['JSON that nothing is said of', { method: 'POST', body: JSON.stringify(hi) }, 400],
    ];

    test.each(unasked)('%s begins no run for a page elsewhere', async (_what, sent, status) => {
      const { api, asked } = await exposed();
      for (const site of ['cross-site', 'same-site']) {
        const answer = await begin(api, { ...sent, headers: from(site) });
        expect(answer.status).toBe(403);
        expect(JSON.parse(answer.body)).toEqual(refusal);
      }
      expect(asked).toEqual([]);

      for (const headers of [{}, from('same-origin'), from('none')]) {
        expect((await begin(api, { ...sent, headers })).status).toBe(status);
      }
      expect(asked).toHaveLength(status === 200 ? 3 : 0);
    });

    test('a HEAD begins none for anybody: servers give it to the route of the GET', async () => {
      const { api, asked } = await exposed();
      for (const site of ['cross-site', 'same-origin']) {
        const sent = { method: 'HEAD', query: inQuery, headers: from(site) };
        expect(await begin(api, sent)).toEqual({ status: 200, body: '' });
      }
      expect(asked).toEqual([]);
    });

    test('nor does it when onRequest would: that is not called', async () => {
      const onRequest = vi.fn(({ emitStartEvent }) => emitStartEvent({ event: Ask.make({}) }));
      const { api, asked } = await exposed({ onRequest });
      expect((await begin(api, { method: 'POST', headers: from('cross-site') })).status).toBe(403);
      expect(onRequest).not.toHaveBeenCalled();
      expect((await begin(api, { method: 'POST' })).status).toBe(200);
      expect(asked).toHaveLength(1);
    });

    test('auth is asked first', async () => {
      const { api } = await exposed({ triggerEvents: [Ask], auth: () => ({ allowed: false }) });
      expect((await begin(api, { method: 'GET', headers: from('cross-site') })).status).toBe(401);
      expect((await stop(api, { method: 'GET', headers: from('cross-site') })).status).toBe(401);
    });
  });

  describe('an address that somebody opens', () => {
    const navigation = (site: string) => ({ ...from(site), 'sec-fetch-mode': 'navigate' });
    const sites = ['none', 'cross-site', 'same-site', 'same-origin'];
    const opened = {
      error: 'cross_origin',
      message:
        'Opening this address begins no run, as a link to it can come from anybody. Use ' +
        'EventSource, or send a POST with content-type: application/json',
    };

    test('begins no run, wherever the link to it was: in a mail, in a chat app, on a page', async () => {
      const { api, asked } = await exposed();
      for (const site of sites) {
        const answer = await begin(api, {
          method: 'GET',
          query: inQuery,
          headers: navigation(site),
        });
        expect([answer.status, JSON.parse(answer.body)]).toEqual([403, opened]);
      }
      expect(asked).toEqual([]);

      for (const mode of ['cors', 'same-origin', 'no-cors']) {
        const headers = { ...from('same-origin'), 'sec-fetch-mode': mode };
        expect((await begin(api, { method: 'GET', query: inQuery, headers })).status).toBe(200);
      }
      expect(asked).toEqual(['Hi', 'Hi', 'Hi']);
    });

    test('nor does it through onRequest, and it stops none', async () => {
      const onRequest = vi.fn(({ emitStartEvent }) => emitStartEvent({ event: Ask.make({}) }));
      const { api, app, asked } = await exposed({ onRequest });
      const headers = navigation('none');
      expect((await begin(api, { method: 'GET', headers })).status).toBe(403);
      expect(onRequest).not.toHaveBeenCalled();

      const run = await app.start(Ask.make({ text: 'wait' }));
      await vi.waitFor(() => expect(asked).toEqual(['wait']));
      const query = `?runId=${run.runId}`;
      expect((await stop(api, { method: 'GET', query, headers })).status).toBe(403);
      expect((await stop(api, { method: 'DELETE', query })).status).toBe(200);
    });

    test('shows a run that has begun: that begins none', async () => {
      const { api, asked } = await exposed();
      const { body } = await begin(api, { method: 'GET', query: inQuery });
      const [, id = ''] = /^id: (.+)$/m.exec(body) ?? [];
      const query = `?lastEventId=${encodeURIComponent(id)}`;
      const again = await begin(api, { method: 'GET', query, headers: navigation('none') });
      expect(again.status).toBe(200);
      expect(asked).toHaveLength(1);
    });

    test('by a form begins one only from a page of the same origin', async () => {
      const onRequest = vi.fn(({ emitStartEvent }) => emitStartEvent({ event: Ask.make({}) }));
      const { api, asked } = await exposed({ onRequest });
      for (const type of [FORM, 'multipart/form-data; boundary=x', 'text/plain', undefined]) {
        const form = { method: 'POST', type, body: 'text=Hi' };
        for (const site of ['none', 'cross-site', 'same-site']) {
          const answer = await begin(api, { ...form, headers: navigation(site) });
          expect([answer.status, JSON.parse(answer.body)]).toEqual([403, refusal]);
        }
      }
      expect(asked).toEqual([]);
      const own = {
        method: 'POST',
        type: FORM,
        body: 'text=Hi',
        headers: navigation('same-origin'),
      };
      expect((await begin(api, own)).status).toBe(200);
      expect(asked).toHaveLength(1);
    });
  });

  test.each([
    'application/json',
    'Application/JSON; charset=utf-8',
    'application/x.ask+json',
  ])('a POST declared as %s is asked for first, so CORS decides about it', async (type) => {
    const { api, asked } = await exposed();
    const sent = { method: 'POST', type, body: JSON.stringify(hi), parsed: hi };
    const answer = await begin(api, { ...sent, headers: from('cross-site') });
    expect(answer.status).toBe(200);
    expect(asked).toEqual(['Hi']);
  });

  test('what begins no run is not refused: going on with one, reading a channel', async () => {
    const { api, asked, app } = await exposed();
    const { body } = await begin(api, { method: 'GET', query: inQuery });
    const [, id = ''] = /^id: (.+)$/m.exec(body) ?? [];
    const again = `?lastEventId=${encodeURIComponent(id)}`;
    const resumed = await begin(api, { method: 'GET', query: again, headers: from('cross-site') });
    expect(resumed.status).toBe(200);
    expect(resumed.body).toContain('event: answer');
    expect(asked).toHaveLength(1);

    const channel = app.expose(registerSSEStream());
    let isOpen = (): void => {};
    const opened = new Promise<void>((resolve) => {
      isOpen = resolve;
    });
    const createStream = (request: ExposeRequest, consumer: (it: ExposedStream) => Promise<void>) =>
      channel.createStream(request, (stream) => {
        isOpen();
        return consumer(stream);
      });
    const reader = { ...channel, createStream: createStream as Api['createStream'] };
    const read = begin(reader, { method: 'GET', headers: from('cross-site') });
    await opened;
    await app.stop();
    expect((await read).status).toBe(200);
  });

  test('a run is stopped by a request that is asked for first', async () => {
    const { api, app, asked } = await exposed();
    const run = await app.start(Ask.make({ text: 'wait' }));
    await vi.waitFor(() => expect(asked).toEqual(['wait']));
    const query = `?runId=${run.runId}`;
    for (const method of ['GET', 'POST']) {
      const answer = await stop(api, { method, query, headers: from('cross-site') });
      expect([answer.status, JSON.parse(answer.body)]).toEqual([403, refusal]);
    }
    const answer = await stop(api, { method: 'DELETE', query, headers: from('cross-site') });
    expect([answer.status, JSON.parse(answer.body)]).toEqual([200, { cancelled: true }]);
    expect((await run.outcome()).status).toBe('cancelled');
  });
});

describe('with a body parser of Express that takes more than JSON', () => {
  const { begin } = servers[1];
  const parsed: ReadonlyArray<readonly [string, Sent]> = [
    ['express.urlencoded()', { method: 'POST', type: FORM, body: 'text=Hi', parsed: hi }],
    [
      "express.json({ type: '*/*' })",
      { method: 'POST', type: 'text/plain', body: JSON.stringify(hi), parsed: hi },
    ],
    [
      // Such as `method-override`, which lets a form say what it wants to be.
      'a method that the form chose',
      { method: 'PUT', type: FORM, body: 'text=Hi&_method=PUT', parsed: hi },
    ],
  ];
  test.each(parsed)('%s: only from the same origin', async (_what, sent) => {
    const { api, asked } = await exposed();
    expect((await begin(api, { ...sent, headers: from('cross-site') })).status).toBe(403);
    expect(asked).toEqual([]);
    expect((await begin(api, { ...sent, headers: from('same-origin') })).status).toBe(200);
    expect(asked).toEqual(['Hi']);
  });
});
