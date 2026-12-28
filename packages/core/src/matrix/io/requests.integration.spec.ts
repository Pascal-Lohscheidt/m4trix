import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { type NetworkTracer, noopNetworkTracer } from '../tracing/network-tracer.js';
import { InvalidEventError } from '../validation.js';
import {
  ExpressEndpoint,
  type ExpressEndpointOptions,
  type ExpressResponse,
} from './adapters/express-endpoint.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import { ExposeAuthError, ExposeValidationError } from './expose-errors.js';
import { registerSSEStream, type SseProxyConsumerOptions } from './proxy-consumer.js';
import type { ExposedAPI, OnRequestContext } from './types.js';

/** What a request is answered with: of a run on an app, and of one on a plane of its own. */

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.String }));
const Nudge = AgentNetworkEvent.of('nudge', S.Struct({ why: S.optionalKey(S.String) }));
const Anything = AgentNetworkEvent.of('anything', S.Struct({ data: S.Unknown }));
type Tree = { readonly children?: readonly Tree[] };
const Tree: S.Codec<Tree> = S.Struct({
  children: S.optionalKey(S.Array(S.suspend((): S.Codec<Tree> => Tree))),
});
const Grow = AgentNetworkEvent.of('grow', S.Struct({ tree: Tree }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));

type Options = Partial<SseProxyConsumerOptions>;
type Host = 'an app' | 'a plane of its own';
const hosts: readonly Host[] = ['an app', 'a plane of its own'];

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** A network that answers whatever it is asked, exposed with `options`. */
async function exposed(host: Host, options: Options = {}) {
  const store = createInMemoryNetworkStore();
  const append = vi.spyOn(store, 'append');
  const hooks: string[] = [];
  const errors: unknown[] = [];
  const networkTracer: NetworkTracer = {
    ...noopNetworkTracer,
    onRunStart: async () => void hooks.push('start'),
    onRunEnd: async () => void hooks.push('end'),
    flush: async () => void hooks.push('flush'),
  };
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('answers')
          .listensTo([Ask, Nudge, Anything, Grow])
          .emits([Answer])
          .logic(async ({ triggerEvent, emit }) => {
            emit(Answer.make({ text: triggerEvent.name }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Answer);
    },
    {
      store,
      networkTracer,
      logger: { warn: () => {}, error: (...args: unknown[]) => void errors.push(args) },
    },
  );
  const consumer = registerSSEStream(options as SseProxyConsumerOptions);
  if (host !== 'an app') return { api: network.expose(consumer), hooks, append, errors };
  const app = await network.start();
  apps.push(app);
  return { api: app.expose(consumer), hooks, append, errors };
}

const JSON_TYPE = { 'content-type': 'application/json' };
const post = (body: string, headers: Record<string, string> = JSON_TYPE): Request =>
  new Request('http://test/api', { method: 'POST', headers, body });

type Reply = { readonly status: number; readonly body: string };

/** What `ExpressEndpoint` answers a request with that a body parser left `body` of. */
async function viaExpress(
  api: Parameters<typeof ExpressEndpoint.from>[0],
  { body, headers = JSON_TYPE }: { body?: unknown; headers?: Record<string, string> },
  options?: ExpressEndpointOptions,
): Promise<Reply & { readonly failed: readonly unknown[] }> {
  let status = 200;
  let text = '';
  const failed: unknown[] = [];
  const res: ExpressResponse = {
    setHeader: () => {},
    write: (chunk) => {
      text += new TextDecoder().decode(chunk);
      return true;
    },
    end: () => {},
    status: (code) => {
      status = code;
      return res;
    },
    send: (sent) => {
      text += sent;
    },
    once: () => {},
  };
  const req = { on: () => {}, method: 'POST', headers, body };
  await ExpressEndpoint.from(api, options).handler()(req, res, (error) => void failed.push(error));
  return { status, body: text, failed };
}

async function viaFetch(
  api: Parameters<typeof FetchEndpoint.from>[0],
  request: Request,
): Promise<Reply> {
  const response = await FetchEndpoint.from(api).handler()(request);
  return { status: response.status, body: await response.text() };
}

const issuesOf = ({ body }: Reply): ReadonlyArray<{ path: string; message: string }> =>
  JSON.parse(body).issues;

describe.each(hosts)('a request on %s', (host) => {
  describe('whose body does not fit the event', () => {
    test('is a 400 with the issues when onRequest reads it with fromJson', async () => {
      const { api, append, hooks } = await exposed(host, {
        onRequest: ({ emitStartEvent, payload }) =>
          emitStartEvent({ event: Ask.fromJson(payload) }),
      });
      const reply = await viaFetch(api, post('{"text":7}'));
      expect(reply.status).toBe(400);
      expect(issuesOf(reply)).toEqual([{ path: 'text', message: expect.any(String) }]);
      expect(append).not.toHaveBeenCalled();
      expect(hooks).toEqual([]);

      const express = await viaExpress(api, { body: {} });
      expect(express).toMatchObject({ status: 400, failed: [] });
      expect(issuesOf(express)).toMatchObject([{ path: 'text' }]);
    });

    test('is one also when onRequest is async, and when it has begun a run already', async () => {
      const { api } = await exposed(host, {
        onRequest: async ({ emitStartEvent, payload }) => {
          await Promise.resolve();
          emitStartEvent({ event: Nudge.make({}) });
          emitStartEvent({ event: Ask.fromJson(payload) });
        },
      });
      expect(await viaFetch(api, post('{}'))).toMatchObject({ status: 400 });
    });

    test('stays an error of the server when the schema itself is broken', async () => {
      const broken = S.String.check(
        S.makeFilter(() => {
          throw new TypeError('a bug in a check');
        }),
      );
      const Broken = AgentNetworkEvent.of('broken', S.Struct({ text: broken }));
      const { api, append } = await exposed(host, {
        onRequest: ({ emitStartEvent }) => emitStartEvent({ event: Broken.fromJson({ text: '' }) }),
      });
      await expect(viaFetch(api, post('{}'))).rejects.toMatchObject({
        cause: { reasons: [{ defect: { message: 'a bug in a check' } }] },
      });
      expect(append).not.toHaveBeenCalled();
    });

    test('stays an error of the server when it is given to make', async () => {
      const { api } = await exposed(host, {
        onRequest: ({ emitStartEvent }) =>
          emitStartEvent({ event: Ask.make({ text: 7 as unknown as string }) }),
      });
      await expect(viaFetch(api, post('{}'))).rejects.toBeInstanceOf(InvalidEventError);
      const express = await viaExpress(api, { body: {} });
      expect(express).toMatchObject({ body: '', failed: [{ eventName: 'ask' }] });
    });
  });

  describe('whose JSON is nested deeper than anything can read it', () => {
    const deep = (open: string, close: string): string =>
      `${open.repeat(50_000)}${close.repeat(50_000)}`;
    const TOO_DEEP = [{ path: '', message: expect.stringContaining('nested too deep') }];

    test('is a 400 for a trigger event that takes anything', async () => {
      const { api, append } = await exposed(host, { triggerEvents: [Anything] });
      const reply = await viaFetch(api, post(`{"data":${deep('[', ']')}}`));
      expect(reply.status).toBe(400);
      expect(issuesOf(reply)).toEqual(TOO_DEEP);
      expect(append).not.toHaveBeenCalled();
      // Nothing else is any the worse for it.
      expect((await viaFetch(api, post('{"data":[[[]]]}'))).body).toMatch(/event: answer/);
    });

    test('is a 400 for one that is a tree, at the place of the payload', async () => {
      const { api } = await exposed(host, { triggerEvents: [Grow, Ask] });
      const tree = `${'{"children":['.repeat(20_000)}{}${']}'.repeat(20_000)}`;
      const reply = await viaFetch(api, post(`{"name":"grow","payload":{"tree":${tree}}}`));
      expect(reply.status).toBe(400);
      expect(issuesOf(reply)).toEqual([{ ...TOO_DEEP[0], path: 'payload' }]);
    });

    test('is a 400 for fromJson and for a start event given as it is', async () => {
      for (const make of [
        (payload: unknown) => Anything.fromJson(payload),
        (payload: unknown) => ({ name: 'anything', payload }),
      ]) {
        const { api } = await exposed(host, {
          onRequest: ({ emitStartEvent, payload }) => emitStartEvent({ event: make(payload) }),
        });
        const reply = await viaFetch(api, post(`{"data":${deep('[', ']')}}`));
        expect(reply.status).toBe(400);
        expect(issuesOf(reply)).toEqual(TOO_DEEP);
      }
    });
  });

  describe('that begins no run', () => {
    test('is a 204: nothing is stored, traced or streamed', async () => {
      const { api, hooks, append } = await exposed(host, { onRequest: () => {} });
      const response = await FetchEndpoint.from(api).handler()(post('{}'));
      expect(response.status).toBe(204);
      expect(response.body).toBeNull();
      expect(response.headers.get('content-type')).toBeNull();
      expect(await viaExpress(api, { body: {} })).toEqual({ status: 204, body: '', failed: [] });

      // An endpoint of one's own is told, and gets a stream that is over.
      await api.createStream({ request: post('{}') }, async (stream) => {
        expect(stream.isEmpty).toBe(true);
        for await (const _event of stream) expect.unreachable();
      });
      expect(hooks).toEqual([]);
      expect(append).not.toHaveBeenCalled();
    });

    test('cannot begin one once onRequest has returned', async () => {
      let context!: OnRequestContext;
      const { api, append, hooks } = await exposed(host, {
        onRequest: (ctx) => {
          context = ctx;
        },
      });
      expect(await viaFetch(api, post('{}'))).toMatchObject({ status: 204 });
      expect(() => context.emitStartEvent({ event: Ask.make({ text: 'late' }) })).toThrow(
        /emitStartEvent.*onRequest has returned/,
      );
      expect(append).not.toHaveBeenCalled();
      expect(hooks).toEqual([]);
    });

    test('nor can one that has begun a run begin another', async () => {
      let context!: OnRequestContext;
      const { api } = await exposed(host, {
        onRequest: (ctx) => {
          context = ctx;
          ctx.emitStartEvent({ event: Ask.make({ text: 'in time' }) });
        },
      });
      const reply = await viaFetch(api, post('{}'));
      expect(reply.body).toContain('event: answer');
      expect(() => context.emitStartEvent({ event: Ask.make({ text: 'late' }) })).toThrow(
        /onRequest has returned/,
      );
    });
  });

  describe('that code of the server fails', () => {
    class DatabaseError extends Error {
      readonly status = 503;
    }
    const down = new DatabaseError('the database is down');

    test('fails with what onRequest threw, as it was', async () => {
      const { api } = await exposed(host, {
        onRequest: async () => {
          throw down;
        },
      });
      await expect(FetchEndpoint.from(api).handler()(post('{}'))).rejects.toBe(down);
      const { failed } = await viaExpress(api, { body: {} });
      expect(failed).toHaveLength(1);
      expect(failed[0]).toBe(down);
    });

    test('fails with what the reader of its stream threw, as it was', async () => {
      const { api } = await exposed(host, { triggerEvents: [Ask] });
      const reading = api.createStream({ request: post('{"text":""}') }, async () => {
        throw down;
      });
      await expect(reading).rejects.toBe(down);
    });

    test('fails when it is to begin one run twice, and does not blame the client', async () => {
      const { api, append } = await exposed(host, {
        onRequest: ({ emitStartEvent }) => {
          emitStartEvent({ event: Ask.make({ text: 'first' }) });
          emitStartEvent({ event: Ask.make({ text: 'second' }) });
        },
      });
      await expect(FetchEndpoint.from(api).handler()(post('{}'))).rejects.toThrow(
        /emitStartEvent: this request has begun run ".+" already/,
      );
      const stored = append.mock.calls.map(
        ([, event]) => (event.payload as { text?: string }).text,
      );
      expect(stored).not.toContain('second');
    });
  });

  test('is refused where its ids are read, as it is by auth', async () => {
    const { api } = await exposed(host, { triggerEvents: [Ask] });
    for (const [error, status] of [
      [new ExposeAuthError('no session'), 401],
      [new ExposeValidationError([{ path: 'chat', message: 'Expected a chat' }]), 400],
    ] as const) {
      const requestToContextId = (): string => {
        throw error;
      };
      const handler = FetchEndpoint.from(api, { requestToContextId }).handler();
      expect((await handler(post('{"text":""}'))).status).toBe(status);
      const express = await viaExpress(api, { body: { text: '' } }, { requestToContextId });
      expect(express).toMatchObject({ status, failed: [] });
    }
  });

  describe('with a body that is not declared as JSON', () => {
    const NOT_DECLARED = [
      { path: '', message: expect.stringContaining('content-type: application/json') },
    ];
    const body = '{"text":"Hi"}';
    const length = { 'content-length': String(body.length) };

    test('is told to declare it', async () => {
      const { api, append } = await exposed(host, { triggerEvents: [Ask] });
      // What `fetch` says of a string.
      const reply = await viaFetch(api, new Request('http://test/api', { method: 'POST', body }));
      expect(reply.status).toBe(400);
      expect(issuesOf(reply)).toEqual(NOT_DECLARED);
      expect(append).not.toHaveBeenCalled();
    });

    test('is told so in Express, whatever its parser made of it', async () => {
      const { api } = await exposed(host, { triggerEvents: [Ask] });
      const text = { 'content-type': 'text/plain' };
      const all: Array<Parameters<typeof viaExpress>[1]> = [
        { headers: { ...text, ...length } },
        { headers: { 'transfer-encoding': 'chunked' } },
        { headers: { ...text, ...length }, body: {} },
        { headers: { ...text, ...length }, body },
        { headers: { ...text, ...length }, body: new TextEncoder().encode(body) },
      ];
      for (const sent of all) {
        const reply = await viaExpress(api, sent);
        expect(reply.status).toBe(400);
        expect(issuesOf(reply)).toEqual(NOT_DECLARED);
      }
    });

    test('is told so also when every field may be missing', async () => {
      const { api, append } = await exposed(host, { triggerEvents: [Nudge] });
      const reply = await viaFetch(api, post('{"why":"now"}', { 'content-type': 'text/plain' }));
      expect(issuesOf(reply)).toEqual(NOT_DECLARED);
      expect(append).not.toHaveBeenCalled();
    });

    test('is taken when it is empty, or its parser knew what it was', async () => {
      const { api } = await exposed(host, { triggerEvents: [Nudge] });
      expect(
        (await viaFetch(api, new Request('http://test/api', { method: 'POST' }))).body,
      ).toMatch(/event: answer/);
      const form = { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '7' };
      const { api: asks } = await exposed(host, { triggerEvents: [Ask] });
      expect((await viaExpress(asks, { headers: form, body: { text: 'Hi' } })).body).toMatch(
        /event: answer/,
      );
    });

    test('is left to onRequest when there is one', async () => {
      const { api } = await exposed(host, {
        onRequest: async ({ emitStartEvent, req }) =>
          emitStartEvent({ event: Ask.make({ text: (await req.request?.text()) ?? '' }) }),
      });
      const reply = await viaFetch(api, post('Hi', { 'content-type': 'text/plain' }));
      expect(reply.body).toMatch(/event: answer/);
    });
  });
});

describe('an endpoint of a handle that is yet to be made', () => {
  type Source = Extract<Parameters<typeof FetchEndpoint.from>[0], (...args: never) => unknown>;
  const viaFetchTo = (from: Source) => {
    const handler = FetchEndpoint.from(from).handler();
    return async (): Promise<string> => (await handler(post('{"text":"Hi"}'))).text();
  };
  const viaExpressTo = (from: Source) => {
    const handler = ExpressEndpoint.from(from).handler();
    return async (): Promise<string> => {
      let text = '';
      const res: ExpressResponse = {
        setHeader: () => {},
        write: (chunk) => {
          text += new TextDecoder().decode(chunk);
        },
        end: () => {},
        status: () => res,
        send: () => {},
      };
      const failed: unknown[] = [];
      await handler(
        { on: () => {}, method: 'POST', headers: JSON_TYPE, body: { text: 'Hi' } } as never,
        res,
        (error) => void failed.push(error),
      );
      if (failed.length > 0) throw failed[0];
      return text;
    };
  };

  describe.each([
    ['FetchEndpoint', viaFetchTo],
    ['ExpressEndpoint', viaExpressTo],
  ] as const)('of %s', (_name, requestTo) => {
    test('makes it for the first request, and keeps it', async () => {
      const make = vi.fn(async () => (await exposed('an app', { triggerEvents: [Ask] })).api);
      const request = requestTo(make);
      expect(make).not.toHaveBeenCalled();
      const bodies = await Promise.all([request(), request()]);
      expect([...bodies, await request()]).toEqual(Array(3).fill(expect.stringMatching(/answer/)));
      expect(make).toHaveBeenCalledTimes(1);
    });

    test('takes one that is made at once', async () => {
      const { api } = await exposed('an app', { triggerEvents: [Ask] });
      expect(await requestTo(() => api)()).toMatch(/event: answer/);
    });

    test('fails while it cannot be made, and tries again', async () => {
      const { api } = await exposed('an app', { triggerEvents: [Ask] });
      const make = vi
        .fn<() => ExposedAPI | Promise<ExposedAPI>>()
        .mockRejectedValueOnce(new Error('no database'))
        .mockImplementationOnce(() => {
          throw new Error('still none');
        })
        .mockReturnValueOnce({ ...api, protocol: 'ws' as 'sse' })
        .mockResolvedValue(api);
      const request = requestTo(make);
      await expect(Promise.allSettled([request(), request()])).resolves.toMatchObject([
        { reason: { message: 'no database' } },
        { reason: { message: 'no database' } },
      ]);
      await expect(request()).rejects.toThrow('still none');
      await expect(request()).rejects.toThrow('unsupported protocol "ws"');
      expect(await request()).toMatch(/event: answer/);
      expect(make).toHaveBeenCalledTimes(4);
    });
  });

  test('stops runs as well', async () => {
    const { api } = await exposed('an app', { triggerEvents: [Ask] });
    const make = vi.fn(() => api);
    const endpoint = FetchEndpoint.from(make);
    const stop = endpoint.cancelHandler();
    expect((await stop(new Request('http://test/api?runId=r', { method: 'DELETE' }))).status).toBe(
      404,
    );
    await (await endpoint.handler()(post('{"text":"Hi"}'))).text();
    expect(make).toHaveBeenCalledTimes(1);
  });
});

test('a start event that no channel takes is a mistake of the server', async () => {
  const network = AgentNetwork.setup(({ mainChannel, proxy, registerAgent }) => {
    mainChannel.events([Ask]).proxy(proxy.sse());
    registerAgent(
      Agent.of('reader')
        .listensTo([Ask])
        .logic(async () => {}),
    ).subscribe(mainChannel);
  });
  const api = network.expose(
    registerSSEStream({
      onRequest: ({ emitStartEvent }) => emitStartEvent({ event: Nudge.make({}) }),
    }),
  );
  await expect(viaFetch(api, post('{}'))).rejects.toThrow(
    'the main channel does not accept "nudge"',
  );
});

test('ExposeAuthError has a tag like the other errors of a request', () => {
  const error = new ExposeAuthError('No', 403);
  expect(error._tag).toBe('ExposeAuthError');
  expectTypeOf(error._tag).toEqualTypeOf<'ExposeAuthError'>();
});
