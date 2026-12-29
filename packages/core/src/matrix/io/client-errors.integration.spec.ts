import { Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { Envelope } from '../agent-network/event-plane.js';
import { storeKeyOf } from '../agent-network/history.js';
import { type RunErrorKind, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { onEachWrite } from '../agent-network/stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { pipeSSE } from './adapters/sse-writer.js';
import type { ClientFailure } from './client-errors.js';
import {
  type ProxyExposeContext,
  registerCustomProxy,
  registerSSEStream,
  type SseProxyConsumerOptions,
} from './proxy-consumer.js';
import type { ExposedStream } from './types.js';

/** What a client reads when something fails, while it happens and when it comes back. */

const Go = AgentNetworkEvent.of('go', S.Struct({ how: S.String }));
const Sub = AgentNetworkEvent.of('sub', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({ lost: S.optionalKey(S.Boolean) }));

const SECRET = 'connect ECONNREFUSED postgres://admin:hunter2@10.0.0.7/orders';
const GENERAL = 'Something went wrong on the server';
class DatabaseError extends Error {
  override readonly name = 'DatabaseError';
}

const hosts = ['an app', 'a plane of its own'] as const;
type Host = (typeof hosts)[number];
type Options = Pick<
  SseProxyConsumerOptions,
  'errorMessage' | 'children' | 'idleTimeout' | 'maxEvents'
>;

const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

async function exposed(host: Host, options: Options = {}, onAgentError?: 'continue') {
  const store = onEachWrite(createInMemoryNetworkStore(), async ({ payload }, goOn) => {
    if ((payload as { lost?: boolean }).lost) throw new Error(SECRET);
    await goOn();
  });
  const errors: unknown[] = [];
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const client = createChannel('client').proxy(proxy.sse());
      const agents = [
        Agent.of('worker')
          .listensTo([Go])
          .emits([Go, Sub, Done])
          .logic(async ({ triggerEvent, emit, run }) => {
            const { how } = triggerEvent.payload;
            if (how === 'throw') throw new DatabaseError(SECRET);
            if (how === 'many') for (let n = 0; n < 5; n++) emit(Go.make({ how: 'one' }));
            if (how === 'wrong') emit({ name: 'done', payload: 7 } as never);
            if (how === 'store') emit(Done.make({ lost: true }));
            if (how === 'child') {
              await run(Sub.make({}), { until: Done }).catch(() => {});
              emit(Done.make({}));
            }
          }),
        Agent.of('helper')
          .listensTo([Sub])
          .emits([Done])
          .logic(async () => {
            throw new DatabaseError(SECRET);
          }),
      ];
      for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(client);
      endsOn(Done);
    },
    {
      store,
      onAgentError,
      logger: { warn: () => {}, error: (...args: unknown[]) => void errors.push(args) },
    },
  );
  const consumer = registerSSEStream({ triggerEvents: [Go], ...options });
  if (host !== 'an app') return { api: network.expose(consumer), store, errors };
  const app = await network.start();
  apps.push(app);
  return { api: app.expose(consumer), store, errors, app };
}
type Exposed = Awaited<ReturnType<typeof exposed>>;

let runs = 0;
/** What a client reads of a run, and what one that comes back at its start does. */
async function read(
  { api }: Exposed,
  how: string,
): Promise<Array<{ way: string; events: Envelope[] }>> {
  const runId = `r-${++runs}`;
  const collect = async (stream: ExposedStream) => {
    const events: Envelope[] = [];
    for await (const event of stream) events.push(event);
    return { events, startId: stream.startId };
  };
  const request = new Request('http://test/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ how }),
  });
  const live = await api.createStream({ request, runId, contextId: 'c' }, collect);
  const again = await api.createStream({ lastEventId: live.startId }, collect);
  return [
    { way: 'live', events: live.events },
    { way: 'again', events: again.events },
  ];
}
const payloadOf = (events: readonly Envelope[], name: string): unknown =>
  events.find((event) => event.name === name)?.payload;

describe.each(hosts)('what a client is told of a run on %s', (host) => {
  test('an error of an agent: that something went wrong, in which agent, and its name', async () => {
    const network = await exposed(host);
    for (const { events } of await read(network, 'throw')) {
      expect(payloadOf(events, RunLifecycleEvent.failed)).toEqual({
        agentId: 'worker',
        error: { name: 'DatabaseError', message: GENERAL, kind: 'agent-error' },
      });
      expect(JSON.stringify(events)).not.toContain('hunter2');
    }
  });

  test('an event that could not be stored', async () => {
    const network = await exposed(host);
    for (const { events } of await read(network, 'store')) {
      expect(payloadOf(events, RunLifecycleEvent.failed)).toEqual({
        error: { name: 'NetworkStoreError', message: GENERAL, kind: 'store-error' },
      });
    }
  });

  test('an error the run survives', async () => {
    const network = await exposed(host, { idleTimeout: '20 millis' }, 'continue');
    for (const { events } of await read(network, 'throw')) {
      expect(payloadOf(events, RunLifecycleEvent.agentError)).toEqual({
        agentId: 'worker',
        trigger: 'go',
        error: { name: 'DatabaseError', message: GENERAL },
      });
      // Written by the runtime itself.
      expect(payloadOf(events, RunLifecycleEvent.failed)).toMatchObject({
        error: { kind: 'idle-timeout', message: expect.stringContaining('Nothing was left to do') },
      });
    }
  });

  test.each([true, false])('an error in a run begun in it (children: %s)', async (children) => {
    const network = await exposed(host, { children });
    for (const { events } of await read(network, 'child')) {
      expect(payloadOf(events, RunLifecycleEvent.childEnded)).toMatchObject({
        status: 'failed',
        agentId: 'worker',
        error: { name: 'DatabaseError', message: GENERAL, kind: 'agent-error' },
      });
      expect(payloadOf(events, RunLifecycleEvent.failed)).toEqual(
        children
          ? {
              agentId: 'helper',
              error: { name: 'DatabaseError', message: GENERAL, kind: 'agent-error' },
            }
          : undefined,
      );
      expect(JSON.stringify(events)).not.toContain('hunter2');
    }
  });

  test('an event that an agent may not emit: which one, but not what it may', async () => {
    const network = await exposed(host);
    for (const { events } of await read(network, 'wrong')) {
      expect(payloadOf(events, RunLifecycleEvent.failed)).toEqual({
        agentId: 'worker',
        error: {
          name: 'EmitValidationError',
          message: GENERAL,
          kind: 'invalid-emit',
          event: 'done',
        },
      });
    }
  });

  test('what the runtime says about a limit comes as it is', async () => {
    const network = await exposed(host, { maxEvents: 3 });
    for (const { events } of await read(network, 'many')) {
      expect(payloadOf(events, RunLifecycleEvent.failed)).toMatchObject({
        error: { kind: 'limit-exceeded', message: 'Run exceeded its maxEvents limit of 3', max: 3 },
      });
    }
  });

  test('errorMessage decides otherwise, for every kind', async () => {
    const seen: ClientFailure[] = [];
    const network = await exposed(host, {
      maxEvents: 3,
      errorMessage: (failure) => {
        seen.push(failure);
        return `${failure.kind}: ${failure.message}`;
      },
    });
    for (const { events } of await read(network, 'throw')) {
      expect(payloadOf(events, RunLifecycleEvent.failed)).toEqual({
        agentId: 'worker',
        error: { name: 'DatabaseError', message: `agent-error: ${SECRET}`, kind: 'agent-error' },
      });
    }
    const failure = { name: 'DatabaseError', message: SECRET, kind: 'agent-error' };
    expect(seen).toEqual([
      { ...failure, agentId: 'worker' },
      { ...failure, agentId: 'worker' },
    ]);
    for (const { events } of await read(network, 'many')) {
      expect(payloadOf(events, RunLifecycleEvent.failed)).toMatchObject({
        error: { message: 'limit-exceeded: Run exceeded its maxEvents limit of 3', max: 3 },
      });
    }
  });

  test.each([
    [
      'throws',
      () => {
        throw new Error('no translation');
      },
    ],
    ['returns no text', () => undefined as never],
  ])('an errorMessage that %s tells nothing', async (_what, errorMessage) => {
    const network = await exposed(host, { errorMessage });
    for (const { events } of await read(network, 'throw')) {
      expect(payloadOf(events, RunLifecycleEvent.failed)).toMatchObject({
        error: { message: GENERAL },
      });
    }
    expect(network.errors).toContainEqual([
      expect.stringContaining('errorMessage'),
      expect.anything(),
    ]);
  });
});

test('the store, the outcome, the events of the handle and proxies keep the message', async () => {
  const { app, store } = await exposed('an app');
  if (!app) throw new Error('no app');
  const sent: Envelope[] = [];
  const until = new AbortController();
  let outbound: Promise<void> | undefined;
  app.expose(
    registerCustomProxy({
      kind: 'sse',
      options: {},
      expose: (ctx: ProxyExposeContext<never, { channel?: string }>) => {
        outbound = ctx.subscribeOutbound((event) => void sent.push(event), until.signal);
        return ctx.createInteractiveStream({});
      },
    }),
  );
  const run = await app.start(Go.make({ how: 'throw' }));
  const failed = { error: { message: SECRET } };
  expect(await run.outcome()).toMatchObject({ payload: failed });
  const read: Envelope[] = [];
  for await (const event of run.events()) read.push(event);
  expect(payloadOf(read, RunLifecycleEvent.failed)).toMatchObject(failed);
  const stored = await store.readRun(storeKeyOf(run), run.runId);
  expect(payloadOf(stored, RunLifecycleEvent.failed)).toMatchObject(failed);
  await vi.waitFor(() => expect(payloadOf(sent, RunLifecycleEvent.failed)).toMatchObject(failed));
  until.abort();
  await outbound;
});

describe('a stream that breaks', () => {
  async function written(stream: Partial<ExposedStream>): Promise<string> {
    let text = '';
    const broken = {
      ...stream,
      // biome-ignore lint/correctness/useYield: it breaks at once.
      async *[Symbol.asyncIterator](): AsyncGenerator<Envelope> {
        throw new Error(SECRET);
      },
    };
    await pipeSSE(
      broken,
      async (chunk) => {
        text += chunk;
      },
      {
        heartbeatMs: undefined,
        logger: { warn: () => {}, error: () => {} },
        meta: { runId: 'r', contextId: 'c' },
      },
    );
    return text;
  }

  test('ends with a general sentence, or the one of errorMessage', async () => {
    expect(await written({})).toContain(
      `{"name":"StreamError","message":"${GENERAL}","kind":"stream-error"}`,
    );
    const network = await exposed('an app', { errorMessage: ({ kind }) => `Leider: ${kind}` });
    const stream = await network.api.createStream(
      {
        request: new Request('http://test/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"how":"throw"}',
        }),
      },
      async (stream) => stream,
    );
    expect(await written({ errorMessage: stream.errorMessage })).toContain(
      '{"name":"StreamError","message":"Leider: stream-error","kind":"stream-error"}',
    );
  });
});

test('a run that is unavailable says so', async () => {
  const network = await exposed('an app');
  await network.store.append(storeKeyOf({ contextId: 'c' }), {
    name: 'go',
    meta: { runId: 'gone', contextId: 'c', eventId: 'e' },
    payload: { how: '' },
  });
  const events = await network.api.createStream({ lastEventId: 'c/gone/e' }, async (stream) => {
    const events: Envelope[] = [];
    for await (const event of stream) events.push(event);
    return events;
  });
  expect(events).toMatchObject([
    { payload: { error: { kind: 'run-unavailable', message: expect.stringContaining('server') } } },
  ]);
});

test('errorMessage is told the kind, the name, the message and the agent', () => {
  expectTypeOf<SseProxyConsumerOptions['errorMessage']>().toEqualTypeOf<
    ((failure: ClientFailure) => string) | undefined
  >();
  expectTypeOf<ClientFailure>().toEqualTypeOf<{
    readonly kind: RunErrorKind | 'tool-error';
    readonly name: string;
    readonly message: string;
    readonly agentId?: string;
    readonly toolName?: string;
  }>();
});
