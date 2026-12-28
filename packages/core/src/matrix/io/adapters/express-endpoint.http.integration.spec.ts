import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../../agent.js';
import { AgentNetwork } from '../../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../../agent-network/agent-network-event.js';
import { RunLifecycleEvent } from '../../agent-network/run-lifecycle.js';
import { registerSSEStream } from '../proxy-consumer.js';
import {
  ExpressEndpoint,
  type ExpressHandler,
  type ExpressRequest,
  type ExpressResponse,
} from './express-endpoint.js';

const ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.String }));
const working = AgentNetworkEvent.of('working', S.Struct({}));
const answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

/** ask -> working, then an answer that ends the run; `wait` is never answered. */
function echoNetwork() {
  const signals: AbortSignal[] = [];
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('echo')
          .listensTo([ask])
          .emits([working, answer])
          .logic(async ({ triggerEvent, emit, signal }) => {
            signals.push(signal);
            emit(working.make({}));
            if (triggerEvent.payload.text === 'wait') {
              await new Promise<void>((resolve) =>
                signal.addEventListener('abort', () => resolve()),
              );
              return;
            }
            // Long after Node closed the request, whose body has been read.
            await new Promise((resolve) => setTimeout(resolve, 20));
            emit(answer.make({ text: triggerEvent.payload.text }));
          })
          .produce({}),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(answer);
    },
  );
  const api = network.expose(registerSSEStream({ triggerEvents: [ask], reconnectWindow: 0 }));
  return { api, network, signals };
}

/** Node's own request and response, with what Express (behind `express.json()`) adds to them. */
function asExpress(req: IncomingMessage, res: ServerResponse, body: unknown) {
  const response: ExpressResponse = Object.assign(res, {
    status: (code: number) => {
      res.statusCode = code;
      return response;
    },
    send: (text: string) => {
      res.end(text);
    },
  });
  return { req: Object.assign(req, { body }) as ExpressRequest, res: response };
}

describe('ExpressEndpoint on a Node HTTP server', () => {
  const servers: Server[] = [];

  /**
   * Serves `handler` as Express does behind `express.json()`: called right when the body has been
   * read, or after `before` (async middleware). `handled` settles with the handler.
   */
  async function serve(handler: ExpressHandler, before?: () => Promise<void>) {
    let settle!: (result: unknown) => void;
    const handled = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    const server = createServer((incoming, outgoing) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        const { req, res } = asExpress(incoming, outgoing, text === '' ? {} : JSON.parse(text));
        const handling = before ? before().then(() => handler(req, res)) : handler(req, res);
        Promise.resolve(handling).then(() => settle('handled'), settle);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/api`, handled };
  }

  const post = (url: string, text: string, signal?: AbortSignal): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal,
    });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('streams the run of a POST to its end', async () => {
    const { api } = echoNetwork();
    const { url, handled } = await serve(ExpressEndpoint.from(api).handler());

    const response = await post(url, 'hi');
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('event: working');
    expect(body).toContain('"payload":{"text":"hi"}');
    expect(body).toContain(`event: ${RunLifecycleEvent.completed}`);
    expect(await handled).toBe('handled');
  });

  test.each([
    ['right away', undefined],
    ['by async middleware', () => new Promise<void>((resolve) => setTimeout(resolve, 5))],
  ])('called %s, it aborts the run of a client that disconnects', async (_how, before) => {
    const { api, network, signals } = echoNetwork();
    const ids = { requestToContextId: () => 'c', requestToRunId: () => 'r' };
    const { url, handled } = await serve(ExpressEndpoint.from(api, ids).handler(), before);
    const client = new AbortController();

    const response = await post(url, 'wait', client.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(false);
    client.abort();
    await expect(response.text()).rejects.toThrow();
    expect(await handled).toBe('handled');

    expect(signals[0]?.aborted).toBe(true);
    const stored = await network
      .getStore()
      .readRun({ namespace: 'anonymous', contextId: 'c' }, 'r');
    expect(stored.at(-1)).toMatchObject({
      name: RunLifecycleEvent.cancelled,
      payload: { reason: 'client-abort' },
    });
  });

  test('does not keep the run of a client that left before it was called', async () => {
    const { api } = echoNetwork();
    const client = new AbortController();
    const { url, handled } = await serve(ExpressEndpoint.from(api).handler(), async () => {
      client.abort();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    await expect(post(url, 'wait', client.signal)).rejects.toThrow();

    expect(await handled).toBe('handled');
  });
});

describe('ExpressEndpoint handler errors', () => {
  test('an option that throws goes to next(), never a rejection', async () => {
    const { api } = echoNetwork();
    const broken = (): string => {
      throw new Error('no conversation');
    };
    const res = { once: () => {} } as unknown as ExpressResponse;

    for (const options of [{ requestToContextId: broken }, { requestToRunId: broken }]) {
      const next = vi.fn();
      await ExpressEndpoint.from(api, options).handler()({ on: () => {} }, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'no conversation' }));
    }
  });
});
