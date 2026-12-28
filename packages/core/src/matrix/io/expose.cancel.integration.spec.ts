import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Effect, Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { Envelope } from '../agent-network/event-plane.js';
import { type RunCancelledPayload, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import type { AgentNetworkStore } from '../agent-network/stores/agent-network-store.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { ChannelName } from '../identifiers/channel-name.js';
import type { NetworkMetric } from '../metrics.js';
import type { Principal } from '../principal.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import {
  defineProxyKind,
  type InteractiveProxyHandle,
  type ProxyConsumer,
  registerSSEStream,
  type SseProxyHandle,
} from './proxy-consumer.js';
import type { AuthResult, ExposedStream, ExposeRequest } from './types.js';

/**
 * `setImmediate` is among them for Effect: its scheduler runs fibers on it, so that they run as the
 * faked clock advances.
 */
const FAKED: NonNullable<Parameters<typeof vi.useFakeTimers>[0]>['toFake'] = [
  'setTimeout',
  'clearTimeout',
  'setImmediate',
  'clearImmediate',
];

const start = AgentNetworkEvent.of('start', S.Struct({}));
const progress = AgentNetworkEvent.of('progress', S.Struct({ step: S.Number }));

const main = ChannelName('main');
const cancelled = { name: RunLifecycleEvent.cancelled, payload: { reason: 'requested' } };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs the garbage collector. */
const collectGarbage = (): void => {
  setFlagsFromString('--expose_gc');
  (runInNewContext('gc') as () => void)();
};

/** start -> worker: emits `steps` progress events, then works until its signal aborts. */
function workingNetwork(options: AgentNetworkSetupOptions & { steps?: number } = {}) {
  const { steps = 1, ...setup } = options;
  const signals = new Map<string, AbortSignal>();
  const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
    registerAgent(
      Agent.of('worker')
        .listensTo([start])
        .emits([progress])
        .logic(async ({ triggerEvent, emit, signal }) => {
          signals.set(`${triggerEvent.meta.principalId ?? ''}/${triggerEvent.meta.runId}`, signal);
          for (let step = 1; step <= steps; step++) emit(progress.make({ step }));
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        })
        .produce({}),
    )
      .subscribe(mainChannel)
      .publishTo(createChannel('client').proxy(proxy.sse()));
  }, setup);
  return { network, signals };
}

const post = (user?: string, signal?: AbortSignal): Request =>
  new Request('http://test/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(user && { 'x-user': user }) },
    body: '{}',
    signal,
  });

const headerAuth = (req: ExposeRequest): AuthResult => {
  const user = req.request?.headers.get('x-user');
  return user ? { allowed: true, principal: { id: user } } : { allowed: true };
};

type Reader = {
  seen: Envelope[];
  ids: Array<string | undefined>;
  read: (stream: ExposedStream) => Promise<void>;
};

/** Reads a stream to its end, or until `stop` returns true. */
function reader(stop: (seen: Envelope[]) => boolean = () => false): Reader {
  const seen: Envelope[] = [];
  const ids: Array<string | undefined> = [];
  return {
    seen,
    ids,
    read: async (stream) => {
      for await (const envelope of stream) {
        seen.push(envelope);
        ids.push(stream.idOf?.(envelope));
        if (stop(seen)) return;
      }
    },
  };
}

const names = (events: Envelope[]): string[] => events.map((e) => e.name);
const seenOne = (r: Reader) => vi.waitFor(() => expect(r.seen).toHaveLength(1));

describe('cancel(runId)', () => {
  test('ends a streamed run at once: its agents abort, its stream ends with run.cancelled', async () => {
    const metrics: NetworkMetric[] = [];
    const { network, signals } = workingNetwork({ onMetric: (metric) => metrics.push(metric) });
    const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
    const r = reader();
    const streaming = api.createStream({ request: post(), runId: 'r', contextId: 'c' }, r.read);
    await seenOne(r);

    expect(await api.cancel('r')).toBe(true);
    expect(signals.get('/r')?.aborted).toBe(true);
    await streaming;
    expect(r.seen.at(-1)).toMatchObject(cancelled);
    const stored = await network
      .getStore()
      .readRun({ namespace: 'anonymous', contextId: 'c' }, 'r');
    expect(stored.at(-1)).toMatchObject(cancelled);
    expect(metrics).toContainEqual(
      expect.objectContaining({
        name: 'm4trix.run.duration_ms',
        attributes: { status: 'cancelled', reason: 'requested' },
      }),
    );
  });

  test('stops a run whose client is gone, within its reconnect window; its trace is cancelled', async () => {
    const calls: Array<[hook: string, status?: string, error?: unknown]> = [];
    const { network, signals } = workingNetwork({
      networkTracer: {
        ...noopNetworkTracer,
        onAgentInvokeEnd: async (_scope, _error, options) => {
          await sleep(10);
          calls.push(['agent', options?.status]);
        },
        onRunEnd: async (_meta, error, options) => {
          calls.push(['run', options?.status, error]);
        },
      },
    });
    const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
    const client = new AbortController();
    const r = reader((seen) => seen.length === 1);
    const streaming = api.createStream(
      { request: post(undefined, client.signal), runId: 'r', contextId: 'c' },
      r.read,
    );
    await seenOne(r);
    client.abort();
    await sleep(20);
    expect(signals.get('/r')?.aborted).toBe(false);

    expect(await api.cancel('r')).toBe(true);
    await streaming;

    expect(signals.get('/r')?.aborted).toBe(true);
    // The invocation's span closes before the run's.
    expect(calls).toEqual([
      ['agent', 'cancelled'],
      ['run', 'cancelled', expect.objectContaining({ name: 'RunCancelledError' })],
    ]);
  });

  test('resumed streams end with run.cancelled, live or later', async () => {
    const inner = createInMemoryNetworkStore();
    // A slow store: the run-end event reaches streams well after the run's outcome is known.
    const store: AgentNetworkStore = {
      ...inner,
      append: async (key, event) => {
        await sleep(15);
        return inner.append(key, event);
      },
    };
    const { network } = workingNetwork({ store });
    const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
    const first = reader((seen) => seen.length === 1);
    const streaming = api.createStream({ request: post(), runId: 'r', contextId: 'c' }, first.read);
    await seenOne(first);
    const resume = (r: Reader): Promise<void> =>
      api.createStream({ lastEventId: first.ids[0] }, r.read);
    const resumed = reader();
    const resuming = resume(resumed);
    await sleep(20);

    expect(await api.cancel('r')).toBe(true);
    await Promise.all([streaming, resuming]);
    const later = reader();
    await resume(later);

    expect(resumed.seen).toEqual([expect.objectContaining(cancelled)]);
    expect(later.seen).toEqual([expect.objectContaining(cancelled)]);
  });

  test('finds a run that started but whose stream is not open yet', async () => {
    const { network, signals } = workingNetwork();
    let finishRequest = (): void => {};
    const api = network.expose(
      registerSSEStream({
        onRequest: async ({ emitStartEvent }) => {
          emitStartEvent({ runId: 'r', contextId: 'c', event: start.make({}) });
          await new Promise<void>((resolve) => {
            finishRequest = resolve;
          });
        },
      }),
    );
    const r = reader();
    const streaming = api.createStream({ request: post() }, r.read);
    await vi.waitFor(() => expect(signals.has('/r')).toBe(true));

    expect(await api.cancel('r')).toBe(true);
    finishRequest();
    await streaming;

    expect(r.seen.at(-1)).toMatchObject(cancelled);
  });

  test('a request that starts a second run keeps owning, and stopping, its first', async () => {
    const { network, signals } = workingNetwork();
    const api = network.expose(
      registerSSEStream({
        onRequest: ({ emitStartEvent }) => {
          emitStartEvent({ runId: 'first', contextId: 'c', event: start.make({}) });
          emitStartEvent({ runId: 'second', contextId: 'c', event: start.make({}) });
        },
      }),
    );
    const r = reader();
    const streaming = api.createStream({ request: post() }, r.read);
    await vi.waitFor(() => expect([...signals.keys()].sort()).toEqual(['/first', '/second']));

    expect(await api.cancel('first')).toBe(true);
    await streaming;

    expect(r.seen.at(-1)).toMatchObject({ ...cancelled, meta: { runId: 'first' } });
  });

  test('a run waiting for a concurrency permit is cancelled without ever invoking its agent', async () => {
    const invoked: string[] = [];
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
      registerAgent(
        Agent.of('capped')
          .listensTo([start])
          .concurrency(1)
          .logic(async ({ triggerEvent, signal }) => {
            invoked.push(triggerEvent.meta.runId);
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
          })
          .produce({}),
      ).subscribe(mainChannel);
      createChannel('client');
    });
    const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
    const readers = [reader(), reader()] as const;
    const holds = api.createStream({ request: post(), runId: 'holds' }, readers[0].read);
    await vi.waitFor(() => expect(invoked).toEqual(['holds']));
    const waits = api.createStream({ request: post(), runId: 'waits' }, readers[1].read);
    await sleep(20);

    expect(await api.cancel('waits')).toBe(true);
    await waits;
    expect(await api.cancel('holds')).toBe(true);
    await holds;

    expect(invoked).toEqual(['holds']);
    expect(names(readers[1].seen)).toEqual([RunLifecycleEvent.cancelled]);
  });

  test('does not wait for a client that stopped reading', async () => {
    const { network, signals } = workingNetwork({ steps: 40 });
    const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
    let readOn = (): void => {};
    const r = reader();
    const streaming = api.createStream(
      { request: post(), runId: 'r', contextId: 'c' },
      async (stream) => {
        await new Promise<void>((resolve) => {
          readOn = resolve;
        });
        await r.read(stream);
      },
    );
    await vi.waitFor(() => expect(signals.has('/r')).toBe(true));
    // The stream's queue is full: publishing the run's events waits for its reader.
    await sleep(30);

    const result = await Promise.race([api.cancel('r'), sleep(1_000).then(() => 'timed out')]);
    readOn();
    await streaming;

    expect(result).toBe(true);
    expect(r.seen.at(-1)).toMatchObject(cancelled);
  });

  test('is false for a run that is unknown or already over', async () => {
    const { network } = workingNetwork();
    const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
    const r = reader();
    const streaming = api.createStream({ request: post(), runId: 'r', contextId: 'c' }, r.read);
    await seenOne(r);

    expect(await api.cancel('other')).toBe(false);
    // Two at once: one of them ends the run.
    expect((await Promise.all([api.cancel('r'), api.cancel('r')])).sort()).toEqual([false, true]);
    await streaming;
    expect(await api.cancel('r')).toBe(false);
    expect(names(r.seen).filter((name) => name === RunLifecycleEvent.cancelled)).toHaveLength(1);
  });

  test('a run cancelled before it began never starts: its cancel is all there is of it', async () => {
    let begin = (): void => {};
    const { network, signals } = workingNetwork({
      networkTracer: {
        ...noopNetworkTracer,
        onRunStart: () =>
          new Promise<void>((resolve) => {
            begin = resolve;
          }),
      },
    });
    const api = network.expose(
      registerSSEStream({
        onRequest: ({ emitStartEvent }) =>
          emitStartEvent({ runId: 'r', contextId: 'c', event: start.make({}) }),
      }),
    );
    const r = reader();
    const streaming = api.createStream({ request: post() }, r.read);
    await vi.waitFor(async () => expect(await api.cancel('r')).toBe(true));
    begin();
    await streaming;
    // Time for a start event that comes late.
    await sleep(20);

    const stored = await network
      .getStore()
      .readRun({ namespace: 'anonymous', contextId: 'c' }, 'r');
    expect(stored).toEqual([expect.objectContaining(cancelled)]);
    expect(names(r.seen)).toEqual([RunLifecycleEvent.cancelled]);
    expect(signals.size).toBe(0);
  });

  describe('principals', () => {
    test("another principal's run is not found, and goes on", async () => {
      const { network, signals } = workingNetwork();
      const api = network.expose(registerSSEStream({ triggerEvents: [start], auth: headerAuth }));
      const r = reader();
      const streaming = api.createStream({ request: post('alice'), runId: 'r' }, r.read);
      await seenOne(r);

      expect(await api.cancel('r')).toBe(false);
      expect(await api.cancel('r', { principal: { id: 'bob' } })).toBe(false);
      expect(signals.get('alice/r')?.aborted).toBe(false);
      expect(await api.cancel('r', { principal: { id: 'alice' } })).toBe(true);
      await streaming;
    });

    test('runs of two principals under one id are told apart', async () => {
      const { network, signals } = workingNetwork();
      const api = network.expose(registerSSEStream({ triggerEvents: [start], auth: headerAuth }));
      const [alice, bob] = [reader(), reader()];
      // The later one must not hide the earlier one.
      const first = api.createStream({ request: post('alice'), runId: 'r' }, alice.read);
      await seenOne(alice);
      const second = api.createStream({ request: post('bob'), runId: 'r' }, bob.read);
      await seenOne(bob);

      expect(await api.cancel('r', { principal: { id: 'alice' } })).toBe(true);
      await first;
      expect(signals.get('bob/r')?.aborted).toBe(false);
      expect(await api.cancel('r', { principal: { id: 'bob' } })).toBe(true);
      await second;
    });

    test('a principal without an id is refused', async () => {
      const { network } = workingNetwork();
      const api = network.expose(registerSSEStream({ triggerEvents: [start] }));

      await expect(api.cancel('r', { principal: { id: '' } })).rejects.toThrow(/principal/);
    });
  });

  describe('on a shared plane', () => {
    test("finds the plane's runs, however they started, and only for their principal", async () => {
      const { network, signals } = workingNetwork();

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const plane = yield* network.run();
          const api = network.expose(registerSSEStream({ plane }));
          yield* plane.publish(
            main,
            start.makeBound({ runId: 'r', contextId: 'c', principalId: 'alice' }, {}),
          );
          yield* Effect.promise(() => vi.waitFor(() => expect(signals.has('alice/r')).toBe(true)));
          // Known to the plane by its id only: no event was published for it yet.
          const waiting = plane.awaitRunEnd('unborn');
          yield* Effect.forkChild(waiting);
          yield* Effect.sleep('5 millis');

          expect(yield* Effect.promise(() => api.cancel('r'))).toBe(false);
          expect(yield* Effect.promise(() => api.cancel('unborn'))).toBe(false);
          const alice: Principal = { id: 'alice' };
          expect(yield* Effect.promise(() => api.cancel('r', { principal: alice }))).toBe(true);
          expect(yield* Effect.promise(() => api.cancel('r', { principal: alice }))).toBe(false);
          return plane.getRunOutcome('r');
        }).pipe(Effect.scoped),
      );

      expect(outcome).toEqual({ status: 'cancelled', payload: { reason: 'requested' } });
      expect(signals.get('alice/r')?.aborted).toBe(true);
      const stored = await network
        .getStore()
        .readRun({ namespace: 'principal:alice', contextId: 'c' }, 'r');
      expect(stored.at(-1)).toMatchObject({
        ...cancelled,
        meta: { runId: 'r', contextId: 'c', principalId: 'alice' },
      });
    });

    test('ends the stream of the run on it', async () => {
      const { network } = workingNetwork();

      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const plane = yield* network.run();
          const api = network.expose(
            registerSSEStream({
              plane,
              onRequest: ({ emitStartEvent }) =>
                emitStartEvent({ runId: 'r', contextId: 'c', event: start.make({}) }),
            }),
          );
          const r = reader();
          const streaming = api.createStream({ request: post() }, r.read);
          yield* Effect.promise(() => seenOne(r));
          expect(yield* Effect.promise(() => api.cancel('r'))).toBe(true);
          yield* Effect.promise(() => streaming);
          return r.seen;
        }).pipe(Effect.scoped),
      );

      expect(names(seen)).toEqual(['progress', RunLifecycleEvent.cancelled]);
    });

    test('stops a run two requests started together once, for both of them', async () => {
      const { network } = workingNetwork();

      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const plane = yield* network.run();
          const api = network.expose(
            registerSSEStream({
              plane,
              onRequest: ({ emitStartEvent }) =>
                emitStartEvent({ runId: 'r', contextId: 'c', event: start.make({}) }),
            }),
          );
          const readers = [reader(), reader()];
          const streaming = readers.map((r) => api.createStream({ request: post() }, r.read));
          // One invocation per start event; each stream carries the whole run.
          yield* Effect.promise(() =>
            vi.waitFor(() => {
              for (const r of readers) expect(names(r.seen)).toContain('progress');
            }),
          );
          expect(yield* Effect.promise(() => api.cancel('r'))).toBe(true);
          yield* Effect.promise(() => Promise.all(streaming));
          return readers.map((r) => names(r.seen));
        }).pipe(Effect.scoped),
      );

      for (const events of seen) {
        expect(events.filter((name) => name === RunLifecycleEvent.cancelled)).toHaveLength(1);
        expect(events.at(-1)).toBe(RunLifecycleEvent.cancelled);
      }
    });
  });

  test('a handle lets go of its runs once their requests are over', async () => {
    const { network, signals } = workingNetwork();
    // Each request's principal object: held by its run's plane, and by nothing else.
    const principals: Array<WeakRef<Principal>> = [];
    const api = network.expose(
      registerSSEStream({
        triggerEvents: [start],
        auth: () => {
          const principal = { id: 'alice' };
          principals.push(new WeakRef(principal));
          return { allowed: true, principal };
        },
      }),
    );
    for (const runId of ['a', 'b', 'c']) {
      const r = reader();
      const streaming = api.createStream({ request: post(), runId }, r.read);
      await seenOne(r);
      expect(await api.cancel(runId, { principal: { id: 'alice' } })).toBe(true);
      await streaming;
    }

    expect(principals).toHaveLength(3);
    // The test's own hold on the runs' invocations.
    signals.clear();
    await vi.waitFor(() => {
      collectGarbage();
      expect(principals.filter((principal) => principal.deref())).toHaveLength(0);
    });
  });

  describe('a store that hangs on the end of a run', () => {
    /** Never answers a write of a run-end event. */
    const hangingStore = (): AgentNetworkStore => {
      const inner = createInMemoryNetworkStore();
      return {
        ...inner,
        append: (key, event) =>
          event.name.startsWith('m4trix:run.')
            ? new Promise<never>(() => {})
            : inner.append(key, event),
      };
    };
    /** Lets the promises and timers of the next `ms` run. */
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const settledWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
      let settled = false;
      void promise.finally(() => {
        settled = true;
      });
      await pass(ms);
      return settled;
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    test('holds up neither cancel() nor the request, whose trace ends', async () => {
      vi.useFakeTimers({ toFake: FAKED });
      const ends: unknown[] = [];
      const { network } = workingNetwork({
        store: hangingStore(),
        networkTracer: {
          ...noopNetworkTracer,
          onRunEnd: async (_meta, _error, options) => {
            ends.push(options?.status);
          },
        },
      });
      const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
      const r = reader((seen) => seen.length === 1);
      const streaming = api.createStream({ request: post(), runId: 'r' }, r.read);
      await pass(50);
      expect(r.seen).toHaveLength(1);

      const cancelling = api.cancel('r');

      expect(await settledWithin(Promise.all([cancelling, streaming]), 10_000)).toBe(true);
      expect(await cancelling).toBe(true);
      expect(ends).toEqual(['cancelled']);
    });

    test('does not keep the request of a client that left', async () => {
      vi.useFakeTimers({ toFake: FAKED });
      const { network, signals } = workingNetwork({ store: hangingStore() });
      const api = network.expose(registerSSEStream({ triggerEvents: [start], reconnectWindow: 0 }));
      const client = new AbortController();
      const r = reader();
      const streaming = api.createStream(
        { request: post(undefined, client.signal), runId: 'r' },
        r.read,
      );
      await pass(50);
      expect(r.seen).toHaveLength(1);

      client.abort();

      expect(await settledWithin(streaming, 10_000)).toBe(true);
      expect(signals.get('/r')?.aborted).toBe(true);
    });
  });

  test('a run its plane has forgotten ends once, for a client that reads on slowly', async () => {
    const { network } = workingNetwork();
    const ends: unknown[] = [];
    const runEnds = await Effect.runPromise(
      Effect.gen(function* () {
        const plane = yield* network.run();
        const api = network.expose(
          registerSSEStream({
            plane,
            onRequest: ({ emitStartEvent }) =>
              emitStartEvent({ runId: 'r', contextId: 'c', event: start.make({}) }),
            networkTracer: {
              ...noopNetworkTracer,
              onRunEnd: async (_meta, _error, options) => {
                ends.push(options?.status);
              },
            },
          }),
        );
        let readOn = (): void => {};
        const r = reader();
        const streaming = api.createStream({ request: post() }, async (stream) => {
          await r.read(stream);
          await new Promise<void>((resolve) => {
            readOn = resolve;
          });
        });
        yield* Effect.promise(() => seenOne(r));
        yield* plane.endRun(
          { runId: 'r', contextId: 'c' },
          { status: 'completed', payload: { reason: 'agent', agentId: 'worker' } },
        );
        // The plane remembers the last 1,000 runs that ended.
        for (let i = 0; i < 1_000; i++) {
          yield* plane.endRun(
            { runId: `later-${i}`, contextId: 'c' },
            { status: 'completed', payload: { reason: 'agent', agentId: 'worker' } },
          );
        }
        expect(plane.getRunOutcome('r')).toBeUndefined();

        yield* Effect.promise(() => vi.waitFor(() => expect(r.seen).toHaveLength(2)));
        readOn();
        yield* Effect.promise(() => streaming);
        const history = plane.history({ runId: 'r', contextId: 'c' });
        const stored = yield* Effect.promise(() => history.run());
        return stored.map((event) => event.name).filter((name) => name.startsWith('m4trix:run.'));
      }).pipe(Effect.scoped),
    );

    expect(runEnds).toEqual([RunLifecycleEvent.completed]);
    expect(ends).toEqual(['ok']);
  });

  describe('custom proxies', () => {
    const feed = defineProxyKind('feed');

    test('the stream a custom proxy wraps can cancel; a handle built by hand need not', async () => {
      const { network } = workingNetwork();
      const wrapped = network.expose(
        feed.register({}, ({ createInteractiveStream }) => {
          const inner = createInteractiveStream({ triggerEvents: [start] });
          expectTypeOf(inner).toEqualTypeOf<SseProxyHandle>();
          return { ...inner };
        }),
      );
      const byHand = network.expose(
        feed.register({}, ({ createInteractiveStream, publish, withMeta }) => ({
          // What a proxy written against 0.18 returns.
          protocol: 'sse',
          createStream: createInteractiveStream({ triggerEvents: [start] }).createStream,
          publish,
          withMeta,
        })),
      );
      const r = reader();
      const streaming = wrapped.createStream({ request: post(), runId: 'r' }, r.read);
      await seenOne(r);

      expect(await wrapped.cancel?.('r')).toBe(true);
      await streaming;
      expect(byHand.cancel).toBeUndefined();
    });
  });

  test('types: only the built-in stream is known to cancel', () => {
    const { network } = workingNetwork();
    const api = network.expose(registerSSEStream({ triggerEvents: [start] }));
    expectTypeOf(api).toEqualTypeOf<SseProxyHandle>();
    expectTypeOf(api).toMatchTypeOf<InteractiveProxyHandle>();
    expectTypeOf(api.cancel).toEqualTypeOf<
      (runId: string, options?: { principal?: Principal }) => Promise<boolean>
    >();
    const exposeAny = (consumer: ProxyConsumer) => network.expose(consumer);
    expectTypeOf(exposeAny).returns.toEqualTypeOf<InteractiveProxyHandle>();
    expectTypeOf<ReturnType<typeof network.expose>>().toEqualTypeOf<InteractiveProxyHandle>();
    expectTypeOf<InteractiveProxyHandle['cancel']>().toEqualTypeOf<
      SseProxyHandle['cancel'] | undefined
    >();
    expectTypeOf<RunCancelledPayload['reason']>().toEqualTypeOf<
      'client-abort' | 'stream-closed' | 'requested'
    >();
  });
});
