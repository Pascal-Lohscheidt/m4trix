// @vitest-environment node
/** How much a client may send: `maxBodyBytes` of `registerSSEStream` and `chatEndpoint`. */
import { createServer, Agent as HttpAgent, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { type ChatEndpointOptions, chatEndpoint } from '../chat/chat-endpoint.js';
import { userMessage } from '../chat/page-events.js';
import { supportChat } from '../chat/support-chat.spec-helper.js';
import { testPages } from '../chat/test-page.spec-helper.js';
import { ExpressEndpoint, type ExpressResponse } from './adapters/express-endpoint.js';
import { FetchEndpoint, type FetchHandler } from './adapters/fetch-endpoint.js';
import {
  ExposePayloadTooLargeError,
} from './expose-errors.js';
import { registerSSEStream, type SseProxyConsumerOptions } from './proxy-consumer.js';

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ length: S.Number }));

const apps: RunningNetwork[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** An app whose agent says how long the text was. */
async function exposed(options: SseProxyConsumerOptions = {}) {
  const asked: number[] = [];
  const network = AgentNetwork.setup(({ mainChannel, proxy, registerAgent, endsOn }) => {
    mainChannel.proxy(proxy.sse());
    registerAgent(
      Agent.of('counts')
        .listensTo([Ask])
        .emits([Answer])
        .logic(async ({ triggerEvent, emit }) => {
          const { length } = triggerEvent.payload.text;
          asked.push(length);
          emit(Answer.make({ length }));
        }),
    )
      .subscribe(mainChannel)
      .publishTo(mainChannel);
    endsOn(Answer);
  });
  const app = await network.start();
  apps.push(app);
  return { api: app.expose(registerSSEStream({ triggerEvents: [Ask], ...options })), asked };
}

const JSON_TYPE = { 'content-type': 'application/json' };
const KB = 1_000;
const MB = 1_000 * KB;
const tooLarge = (maxBodyBytes: number) => ({ error: 'payload_too_large', maxBodyBytes });

/** The JSON of a question that has `bytes` bytes. */
const question = (bytes: number): string => {
  const empty = JSON.stringify({ text: '' });
  return JSON.stringify({ text: 'x'.repeat(bytes - empty.length) });
};

/** A body that comes in pieces of 1 KB and never ends, and how many of them were taken. */
function endless() {
  let taken = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        taken += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(KB)));
      },
    },
    { highWaterMark: 0 },
  );
  return { body, taken: () => taken };
}

const post = (body: BodyInit, headers: Record<string, string> = JSON_TYPE, method = 'POST') =>
  new Request('http://test/api?chat=42', {
    method,
    headers,
    body,
    // Node wants it for a stream.
    ...(body instanceof ReadableStream && { duplex: 'half' }),
  } as RequestInit);

const answerTo = async (route: FetchHandler, request: Request) => {
  const response = await route(request);
  const isJson = response.headers.get('content-type') === 'application/json';
  return { status: response.status, body: isJson ? await response.json() : await response.text() };
};

describe('a request with FetchEndpoint', () => {
  test('is taken up to the limit, to the byte', async () => {
    const { api, asked } = await exposed({ maxBodyBytes: KB });
    const route = FetchEndpoint.from(api).handler();
    expect((await answerTo(route, post(question(KB)))).status).toBe(200);
    expect(await answerTo(route, post(question(KB + 1)))).toEqual({
      status: 413,
      body: tooLarge(KB),
    });
    // Bytes, not characters.
    const umlauts = JSON.stringify({ text: 'ä'.repeat(KB / 2) });
    expect((await answerTo(route, post(umlauts))).status).toBe(413);
    expect(asked).toHaveLength(1);
  });

  test('has 10 MB without a limit of yours', async () => {
    const { api, asked } = await exposed();
    const route = FetchEndpoint.from(api).handler();
    expect((await answerTo(route, post(question(10 * MB)))).status).toBe(200);
    expect(await answerTo(route, post(question(10 * MB + 1)))).toEqual({
      status: 413,
      body: tooLarge(10_000_000),
    });
    expect(asked).toHaveLength(1);
  });

  test('has none with Infinity', async () => {
    const { api, asked } = await exposed({ maxBodyBytes: Number.POSITIVE_INFINITY });
    const answer = await answerTo(FetchEndpoint.from(api).handler(), post(question(11 * MB)));
    expect(answer.status).toBe(200);
    expect(asked).toEqual([11 * MB - question(0 + 11).length]);
  });

  test('that says how long it is is refused before anything of it is read', async () => {
    const { api } = await exposed({ maxBodyBytes: KB });
    const { body, taken } = endless();
    const request = post(body, { ...JSON_TYPE, 'content-length': String(200 * MB) });
    expect((await answerTo(FetchEndpoint.from(api).handler(), request)).status).toBe(413);
    expect(taken()).toBe(0);
  });

  test.each([
    ['declared as JSON', JSON_TYPE],
    ['that is not', { 'content-type': 'text/plain' }],
    ['that says less than it sends', { ...JSON_TYPE, 'content-length': '10' }],
  ])('%s is read no further than the limit', async (_what, headers) => {
    const { api } = await exposed({ maxBodyBytes: 10 * KB });
    const { body, taken } = endless();
    const answer = await answerTo(FetchEndpoint.from(api).handler(), post(body, headers));
    expect(answer).toEqual({ status: 413, body: tooLarge(10 * KB) });
    expect(taken()).toBeLessThanOrEqual(12);
  });

  test('gets the answer of auth first, and then nothing is read', async () => {
    const auth = vi.fn(() => ({ allowed: false as const }));
    const { api } = await exposed({ maxBodyBytes: KB, auth });
    const { body, taken } = endless();
    const answer = await answerTo(FetchEndpoint.from(api).handler(), post(body));
    expect(answer).toEqual({ status: 401, body: 'Unauthorized' });
    expect(taken()).toBe(0);
  });

  test('is refused also when auth asks for the event, and when onRequest wants the payload', async () => {
    const asks = await exposed({
      maxBodyBytes: KB,
      auth: async (_req, { event }) => ({ allowed: (await event()) !== undefined }),
    });
    const onRequest = vi.fn();
    const makes = await exposed({ maxBodyBytes: KB, triggerEvents: [], onRequest });
    for (const { api, asked } of [asks, makes]) {
      const answer = await answerTo(FetchEndpoint.from(api).handler(), post(question(2 * KB)));
      expect(answer).toEqual({ status: 413, body: tooLarge(KB) });
      expect(asked).toEqual([]);
    }
    expect(onRequest).not.toHaveBeenCalled();
  });

  test('to stop a run is no larger either', async () => {
    const auth = vi.fn(({ request }) => ({ allowed: request.headers.has('x-user') }) as const);
    const { api } = await exposed({ maxBodyBytes: KB, auth: auth as never });
    const route = FetchEndpoint.from(api).cancelHandler();
    const stop = (headers: Record<string, string>) => {
      const { body, taken } = endless();
      return { answer: answerTo(route, post(body, headers, 'DELETE')), taken };
    };
    const allowed = stop({ ...JSON_TYPE, 'x-user': 'ada' });
    expect(await allowed.answer).toEqual({ status: 413, body: tooLarge(KB) });
    expect(allowed.taken()).toBeLessThanOrEqual(3);
    // Whoever may not ask does not hear what is wrong with the request.
    expect((await stop(JSON_TYPE).answer).status).toBe(401);
  });

  test('fails as before when somebody has read its body already', async () => {
    const { api } = await exposed();
    const request = post(question(KB));
    await request.text();
    await expect(FetchEndpoint.from(api).handler()(request)).rejects.toThrow(TypeError);
  });
});

test('a request with ExpressEndpoint is refused by what it says', async () => {
  const { api, asked } = await exposed({ maxBodyBytes: KB });
  const ask = async (length: number | undefined, isStop = false) => {
    let answered: { status: number; body?: unknown } = { status: 200 };
    const res: ExpressResponse = {
      setHeader: () => {},
      write: () => true,
      end: () => {},
      status: (status) => {
        answered = { status };
        return res;
      },
      send: (text) => {
        answered = { ...answered, body: JSON.parse(text) };
      },
      once: () => {},
    };
    const headers = {
      ...JSON_TYPE,
      ...(length !== undefined && { 'content-length': String(length) }),
    };
    // The parser has read the body: it has a limit of its own.
    const req = { on: () => {}, method: 'POST', headers, body: { text: 'Hi', runId: 'none' } };
    const endpoint = ExpressEndpoint.from(api);
    await (isStop ? endpoint.cancelHandler() : endpoint.handler())(req, res);
    return answered;
  };
  expect(await ask(KB + 1)).toEqual({ status: 413, body: tooLarge(KB) });
  expect(await ask(KB + 1, true)).toEqual({ status: 413, body: tooLarge(KB) });
  expect(asked).toEqual([]);
  expect((await ask(KB)).status).toBe(200);
  expect((await ask(undefined)).status).toBe(200);
  expect(asked).toEqual([2, 2]);
});

describe('a message to a chatEndpoint', () => {
  const chat = async (options: ChatEndpointOptions) => {
    const support = supportChat(['Ok.']);
    const app = await support.network.start();
    apps.push(app);
    return { endpoint: chatEndpoint(app, options), app };
  };
  const message = (bytes: number) => JSON.stringify(userMessage('x'.repeat(bytes)));

  test('has the limit too, whether auth asks for it or not', async () => {
    const options: ChatEndpointOptions[] = [
      { maxBodyBytes: 10 * KB },
      {
        maxBodyBytes: 10 * KB,
        auth: async (_request, { event }) => {
          await event();
          return { allowed: true, principal: { id: 'ada' } };
        },
      },
    ];
    for (const each of options) {
      const { endpoint } = await chat(each);
      expect(await answerTo(endpoint.POST, post(message(10 * KB)))).toEqual({
        status: 413,
        body: tooLarge(10 * KB),
      });
      expect(await (await endpoint.GET(new Request('http://test/api?chat=42'))).json()).toEqual({
        messages: [],
        after: '42//',
      });
      expect((await answerTo(endpoint.POST, post(message(9 * KB)))).status).toBe(200);
    }
  });

  test('has 10 MB without a limit of yours', async () => {
    const auth: ChatEndpointOptions['auth'] = async (_request, { event }) => {
      await event();
      return { allowed: true, principal: { id: 'ada' } };
    };
    for (const options of [{}, { auth }]) {
      const { endpoint } = await chat(options);
      const { body, taken } = endless();
      expect(await answerTo(endpoint.POST, post(body))).toEqual({
        status: 413,
        body: tooLarge(10_000_000),
      });
      expect(taken()).toBeLessThanOrEqual(10_002);
    }
  });

  const open = testPages(afterEach);
  test('that is too large goes back to the user, and is sent once', async () => {
    const { openPage, line } = await open(['Hello.'], { maxBodyBytes: 10 * KB });
    const page = openPage();
    await page.untilStatus('ready');
    const refused = { kind: 'refused', status: 413, code: 'payload_too_large' };
    await expect(page.chat.send('x'.repeat(10 * KB))).rejects.toMatchObject(refused);
    expect(page.chat.getSnapshot()).toMatchObject({
      messages: [],
      status: 'failed',
      error: refused,
    });
    expect(line.starts()).toHaveLength(1);

    await page.chat.send('Hi');
    await page.untilStatus('ready');
    expect(page.lines()).toEqual(['user: Hi', 'assistant: Hello.']);
  });
});

test('over HTTP, a client hears it while it still sends', async () => {
  const { api } = await exposed({ maxBodyBytes: 100 * KB });
  const route = FetchEndpoint.from(api).handler();
  const server = createServer(async (req, res) => {
    const body = Readable.toWeb(req) as NodeStream as unknown as ReadableStream;
    const headers = req.headers as Record<string, string>;
    const answer = await route(
      new Request('http://test/api', { method: 'POST', headers, body, duplex: 'half' } as never),
    );
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(await answer.text());
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  /** Sends `megabytes`, without an end, and says it when `isAnnounced`. */
  const send = (megabytes: number, isAnnounced: boolean) =>
    new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
      const headers = {
        ...JSON_TYPE,
        ...(isAnnounced && { 'content-length': String(200 * MB) }),
      };
      // As a browser: without it the server hangs up after its answer.
      const agent = new HttpAgent({ keepAlive: true });
      const req = httpRequest({ port, method: 'POST', headers, agent }, (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode, body: JSON.parse(text) });
          req.destroy();
        });
      });
      req.on('error', reject);
      for (let i = 0; i < megabytes; i++) req.write('x'.repeat(MB));
    });
  expect(await send(1, true)).toEqual({ status: 413, body: tooLarge(100 * KB) });
  expect(await send(5, false)).toEqual({ status: 413, body: tooLarge(100 * KB) });
});

describe('maxBodyBytes', () => {
  test.each([0, -1, 1.5, Number.NaN, '1mb'])('is no %s', async (maxBodyBytes) => {
    await expect(exposed({ maxBodyBytes } as never)).rejects.toThrow(
      `registerSSEStream: maxBodyBytes must be a positive integer or Infinity, got ${maxBodyBytes}`,
    );
  });

  test('is an option of both, and its error says what the limit was', () => {
    expectTypeOf<SseProxyConsumerOptions['maxBodyBytes']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<ChatEndpointOptions['maxBodyBytes']>().toEqualTypeOf<number | undefined>();
    const error = new ExposePayloadTooLargeError(5);
    expectTypeOf(error.toJSON()).toEqualTypeOf<{
      readonly error: 'payload_too_large';
      readonly maxBodyBytes: number;
    }>();
    expect(error).toMatchObject({
      status: 413,
      maxBodyBytes: 5,
      name: 'ExposePayloadTooLargeError',
    });
    expect(error.message).toBe('The request has more than 5 bytes (maxBodyBytes)');
  });
});
