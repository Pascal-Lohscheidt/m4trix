import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../../agent-network/agent-network-event.js';
import { RunLifecycleEvent } from '../../agent-network/run-lifecycle.js';
import { createInMemoryNetworkStore } from '../../agent-network/stores/inmemory-network-store.js';
import { registerSSEStream, type SseProxyHandle } from '../proxy-consumer.js';
import type { AuthResult, ExposedAPI, ExposeRequest } from '../types.js';
import {
  ExpressEndpoint,
  type ExpressHandler,
  type ExpressRequest,
  type ExpressResponse,
} from './express-endpoint.js';
import { FetchEndpoint, type FetchHandler } from './fetch-endpoint.js';

const start = AgentNetworkEvent.of('start', S.Struct({}));
const working = AgentNetworkEvent.of('working', S.Struct({}));

/** start -> worker: says it is working, then works until its signal aborts. */
function workingNetwork(setup?: AgentNetworkSetupOptions): AgentNetwork {
  return AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
    registerAgent(
      Agent.of('worker')
        .listensTo([start])
        .emits([working])
        .logic(async ({ emit, signal }) => {
          emit(working.make({}));
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        }),
    )
      .subscribe(mainChannel)
      .publishTo(createChannel('client').proxy(proxy.sse()));
  }, setup);
}

type Consumer = ReturnType<typeof registerSSEStream>;
const inOneProcess = (consumer: Consumer): SseProxyHandle => workingNetwork().expose(consumer);
/** The runs go on in one process, and all else is asked of another one. */
const inTwoProcesses = (consumer: Consumer): SseProxyHandle => {
  const store = createInMemoryNetworkStore({ durable: true });
  // Its process hears of a stop within a tenth of a second.
  const expose = () =>
    workingNetwork({ store, name: 'support', lease: '500 millis' }).expose(consumer);
  const { createStream } = expose();
  return { ...expose(), createStream };
};

/** The user a request names (`x-user`), `blocked` is forbidden, none is not signed in. */
const userAuth = (req: ExposeRequest): AuthResult => {
  const express = req.req as ExpressRequest | undefined;
  const user = req.request?.headers.get('x-user') ?? express?.headers?.['x-user'];
  if (typeof user !== 'string') return { allowed: false, message: 'Sign in first' };
  if (user === 'blocked') return { allowed: false, status: 403, message: 'Forbidden' };
  return { allowed: true, principal: { id: user } };
};

type StopRequest = {
  method?: string;
  url?: string;
  user?: string;
  type?: string;
  /** Sent as JSON; a string is sent as it is. */
  body?: unknown;
};

type StopOptions = {
  /** Options of the endpoint: those of its streams. */
  endpoint?: { requestToRunId?: () => string; requestToContextId?: () => string };
  /** `cancelHandler({ requestToRunId })`. */
  requestToRunId?: () => string | null | undefined;
};

type Answer = { status: number; type: string | null | undefined; body: string };

const next = async (
  api: ExposedAPI,
  { method = 'POST', url = 'http://test/stop', user, type, body }: StopRequest,
  { endpoint, ...options }: StopOptions = {},
): Promise<Answer> => {
  const response = await FetchEndpoint.from(api, endpoint).cancelHandler(options)(
    new Request(url, {
      method,
      headers: { 'Content-Type': type ?? 'application/json', ...(user && { 'x-user': user }) },
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }),
  );
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    body: await response.text(),
  };
};

const express = async (
  api: ExposedAPI,
  { method = 'POST', url = 'http://test/stop', user, body }: StopRequest,
  { endpoint, ...options }: StopOptions = {},
  onError?: (error: unknown) => void,
): Promise<Answer> => {
  const answer: Answer = { status: 200, type: undefined, body: '' };
  const res: ExpressResponse = {
    setHeader: (name, value) => {
      if (name.toLowerCase() === 'content-type') answer.type = String(value);
    },
    write: () => true,
    end: () => {},
    status: (code) => {
      answer.status = code;
      return res;
    },
    send: (text) => {
      answer.body = text;
    },
  };
  const { pathname, search } = new URL(url);
  const req: ExpressRequest & { body?: unknown } = {
    on: () => {},
    method,
    headers: { 'content-type': 'application/json', ...(user && { 'x-user': user }) },
    originalUrl: `${pathname}${search}`,
    body,
  };
  await ExpressEndpoint.from(api, endpoint).cancelHandler(options)(req, res, onError);
  return answer;
};

const runNotFound = { status: 404, body: '{"error":"run_not_found"}' };

describe.each([
  ['FetchEndpoint', next, inOneProcess],
  ['ExpressEndpoint', express, inOneProcess],
  ['FetchEndpoint, for runs of another process:', next, inTwoProcesses],
  ['ExpressEndpoint, for runs of another process:', express, inTwoProcesses],
] as const)('%s.from(api).cancelHandler()', (_name, stop, expose) => {
  const open: Array<() => Promise<void>> = [];

  /** Starts run `runId` of `user` and waits until its agent works. */
  async function startRun(api: SseProxyHandle, runId: string, user?: string) {
    const seen: string[] = [];
    const streaming = api.createStream(
      {
        request: new Request('http://test/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(user && { 'x-user': user }) },
          body: '{}',
        }),
        runId,
      },
      async (stream) => {
        for await (const { name } of stream) seen.push(name);
      },
    );
    open.push(async () => {
      await api.cancel(runId, user === undefined ? {} : { principal: { id: user } });
      await streaming;
    });
    await vi.waitFor(() => expect(seen).toEqual(['working']));
    return { seen, streaming };
  }

  afterEach(async () => {
    for (const close of open.splice(0)) await close();
  });

  test('stops the run the JSON body names, for its principal', async () => {
    const api = expose(registerSSEStream({ triggerEvents: [start], auth: userAuth }));
    const run = await startRun(api, 'r', 'alice');

    expect(await stop(api, { user: 'bob', body: { runId: 'r' } })).toMatchObject(runNotFound);
    expect(run.seen).toEqual(['working']);

    const answer = await stop(api, { user: 'alice', body: { runId: 'r' } });
    expect(answer).toMatchObject({ status: 200, body: '{"cancelled":true}' });
    expect(answer.type).toContain('application/json');
    await run.streaming;
    expect(run.seen).toEqual(['working', RunLifecycleEvent.cancelled]);

    expect(await stop(api, { user: 'alice', body: { runId: 'r' } })).toMatchObject(runNotFound);
  });

  test('takes the run id from the query without one in the body', async () => {
    const api = expose(registerSSEStream({ triggerEvents: [start] }));
    await startRun(api, 'a/b');
    await startRun(api, 'c');

    expect(await stop(api, { url: 'http://test/stop?runId=a%2Fb' })).toMatchObject({ status: 200 });
    expect(await stop(api, { url: 'http://test/stop?runId=c', body: { runId: 7 } })).toMatchObject({
      status: 200,
    });
  });

  test('may be any method, e.g. DELETE on the route that streams', async () => {
    const api = expose(registerSSEStream({ triggerEvents: [start] }));
    await startRun(api, 'a');
    await startRun(api, 'b');

    const inBody = await stop(api, { method: 'DELETE', body: { runId: 'a' } });
    expect(inBody).toMatchObject({ status: 200 });
    const inQuery = await stop(api, { method: 'DELETE', url: 'http://test/chat?runId=b' });
    expect(inQuery).toMatchObject({ status: 200 });
  });

  test('its requestToRunId alone says which run, when given; auth decides about that one', async () => {
    const auth = vi.fn((_req: ExposeRequest): AuthResult => ({ allowed: true }));
    const api = expose(registerSSEStream({ triggerEvents: [start], auth }));
    await startRun(api, 'mapped');
    const other = await startRun(api, 'other');
    const request = { url: 'http://test/runs/mapped?runId=other', body: { runId: 'other' } };
    const options = {
      endpoint: { requestToContextId: () => 'c' },
      requestToRunId: () => 'mapped',
    };
    auth.mockClear();

    expect(await stop(api, request, options)).toMatchObject({ status: 200 });
    expect(auth).toHaveBeenCalledTimes(1);
    expect(auth.mock.calls[0]?.[0]).toMatchObject({ runId: 'mapped', contextId: 'c' });
    // `mapped` is over: the ids the client sent are still not tried.
    expect(await stop(api, request, options)).toMatchObject(runNotFound);
    expect(auth).toHaveBeenCalledTimes(2);
    expect(other.seen).toEqual(['working']);

    for (const none of [undefined, null]) {
      const unmapped = await stop(api, request, { requestToRunId: () => none });
      expect(unmapped.status).toBe(400);
    }
  });

  test("the endpoint's requestToRunId is for its streams: a stop request does not ask it", async () => {
    const requestToRunId = vi.fn(() => crypto.randomUUID());
    const api = expose(registerSSEStream({ triggerEvents: [start] }));
    await startRun(api, 'r');

    const answer = await stop(api, { body: { runId: 'r' } }, { endpoint: { requestToRunId } });

    expect(answer).toMatchObject({ status: 200 });
    expect(requestToRunId).not.toHaveBeenCalled();
  });

  test('a request that names two runs is refused, and stops neither', async () => {
    const api = expose(registerSSEStream({ triggerEvents: [start] }));
    const runs = [await startRun(api, 'a'), await startRun(api, 'b')];
    const url = 'http://test/stop?runId=b';

    const answer = await stop(api, { url, body: { runId: 'a' } });

    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toEqual({
      error: 'invalid_request',
      issues: [{ path: 'runId', message: expect.stringContaining('two different run ids') }],
    });
    for (const run of runs) expect(run.seen).toEqual(['working']);
    expect(await stop(api, { url, body: { runId: 'b' } })).toMatchObject({ status: 200 });
  });

  test("answers the handle's auth like the stream does, before anything else", async () => {
    const api = expose(registerSSEStream({ triggerEvents: [start], auth: userAuth }));
    const run = await startRun(api, 'r', 'alice');

    const requests: StopRequest[] = [{ body: { runId: 'r' } }, {}, { body: '{"runId":' }];
    for (const request of requests) {
      expect(await stop(api, request)).toMatchObject({ status: 401, body: 'Sign in first' });
      expect(await stop(api, { ...request, user: 'blocked' })).toMatchObject({
        status: 403,
        body: 'Forbidden',
      });
    }
    expect(run.seen).toEqual(['working']);
  });

  test('a request without a run id, or with malformed JSON, is a 400', async () => {
    const api = expose(registerSSEStream({ triggerEvents: [start] }));

    for (const body of [undefined, {}, { runId: '' }, null, 'null', '[]']) {
      const answer = await stop(api, { body });
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.body)).toEqual({
        error: 'invalid_request',
        issues: [{ path: 'runId', message: expect.stringContaining('run id') }],
      });
    }
    const malformed = await stop(api, { body: '{"runId":' });
    expect(malformed.status).toBe(400);
    expect(JSON.parse(malformed.body)).toMatchObject({ issues: [{ path: '' }] });
  });

  test("auth can still read the request's body", async () => {
    const bodies: unknown[] = [];
    const api = expose(
      registerSSEStream({
        triggerEvents: [start],
        auth: async (req) => {
          const sent = (req.req as { body?: unknown } | undefined)?.body;
          bodies.push(sent ?? JSON.parse((await req.request?.clone().text()) ?? ''));
          return { allowed: true };
        },
      }),
    );

    expect(await stop(api, { body: { runId: 'r' } })).toMatchObject(runNotFound);
    expect(bodies).toEqual([{ runId: 'r' }]);
  });

  test('a handle that cannot cancel, or cannot authorize, is refused when the route is set up', async () => {
    const api = expose(registerSSEStream({ triggerEvents: [start] }));
    const { cancel: _cancel, ...withoutCancel } = api;
    const { authorize: _authorize, ...withoutAuthorize } = api;

    for (const handle of [withoutCancel, withoutAuthorize]) {
      await expect(stop(handle, {})).rejects.toThrow(
        /cancelHandler: the handle has no cancel\(\) or no authorize\(\)/,
      );
    }
  });
});

test('FetchEndpoint reads a body that says it is JSON only, like the stream does', async () => {
  const api = workingNetwork().expose(registerSSEStream({ triggerEvents: [start] }));
  const body = { runId: 'r' };

  expect(await next(api, { type: 'text/plain', body })).toMatchObject({ status: 400 });
  expect(await next(api, { body })).toMatchObject(runNotFound);
});

describe('cancelHandler() errors', () => {
  const failing = (): SseProxyHandle =>
    workingNetwork().expose(
      registerSSEStream({
        triggerEvents: [start],
        auth: () => {
          throw new Error('session store down');
        },
      }),
    );

  test('FetchEndpoint rejects, for Next.js to answer', async () => {
    await expect(next(failing(), { body: { runId: 'r' } })).rejects.toThrow('session store down');
  });

  test('ExpressEndpoint passes them to next(), or answers a 500 without it; never a rejection', async () => {
    const errors: unknown[] = [];
    await express(failing(), { body: { runId: 'r' } }, undefined, (error) => errors.push(error));
    expect(errors).toEqual([expect.objectContaining({ message: 'session store down' })]);

    const badMapping = {
      requestToRunId: (): string => {
        throw new Error('no such route');
      },
    };
    await express(failing(), {}, badMapping, (error) => errors.push(error));
    expect(errors[1]).toMatchObject({ message: 'no such route' });

    const logger = { warn: vi.fn(), error: vi.fn() };
    const res = { status: vi.fn(() => res), send: vi.fn() } as unknown as ExpressResponse;
    await ExpressEndpoint.from(failing(), { logger }).cancelHandler()({ on: () => {} }, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.send).toHaveBeenCalledWith('Internal Server Error');
    expect(logger.error).toHaveBeenCalledOnce();
  });

  test('types', () => {
    expectTypeOf(FetchEndpoint.from).returns.toEqualTypeOf<{
      handler(): FetchHandler;
      conversationHandler(): FetchHandler;
      cancelHandler(options?: {
        requestToRunId?: (request: Request) => string | null | undefined;
      }): FetchHandler;
    }>();
    expectTypeOf(ExpressEndpoint.from).returns.toEqualTypeOf<{
      handler(): ExpressHandler;
      conversationHandler(): ExpressHandler;
      cancelHandler(options?: {
        requestToRunId?: (req: ExpressRequest) => string | null | undefined;
      }): ExpressHandler;
    }>();
  });
});
