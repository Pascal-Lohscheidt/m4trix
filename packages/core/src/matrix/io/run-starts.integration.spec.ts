import { Effect, Layer, Schema as S, Tracer } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { inspectEventPlane } from '../agent-network/event-plane.js';
import { createInMemoryTransport } from '../agent-network/event-transport.js';
import { RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { createInMemoryNetworkStore } from '../agent-network/stores/inmemory-network-store.js';
import { ContextFold } from '../context/context-fold.js';
import { ChannelName } from '../identifiers/channel-name.js';
import { type NetworkTracer, noopNetworkTracer } from '../tracing/network-tracer.js';
import {
  type InteractiveProxyHandle,
  type ProxyExposeContext,
  registerCustomProxy,
  registerSSEStream,
} from './proxy-consumer.js';

/** However a run is begun, it is started in one place: what holds for one holds for all. */

const Go = AgentNetworkEvent.of('go', S.Struct({ how: S.String }));
const Done = AgentNetworkEvent.of('done', S.Struct({ how: S.String }));

const main = ChannelName('main');
const contextId = 'c';

type Call = { readonly hook: string; readonly runId: string; readonly status?: string };

/** Notes when runs are traced. */
function runTracer(): { tracer: NetworkTracer; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    tracer: {
      ...noopNetworkTracer,
      onRunStart: async ({ runId }) => {
        calls.push({ hook: 'start', runId });
      },
      onRunEnd: async ({ runId }, _error, end) => {
        calls.push({ hook: 'end', runId, status: end?.status });
      },
    },
  };
}

/** `quick` answers at once, `stuck` waits until its run ends, `loop` goes on for ever. */
function network(
  networkTracer: NetworkTracer = noopNetworkTracer,
  options: AgentNetworkSetupOptions = {},
) {
  return AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      registerAgent(
        Agent.of('worker')
          .listensTo([Go])
          .emits([Go, Done])
          .logic(async ({ triggerEvent, emit, signal }) => {
            const { how } = triggerEvent.payload;
            if (how === 'loop') return emit(Go.make({ how }));
            if (how === 'stuck') {
              await new Promise((resolve) => signal.addEventListener('abort', resolve));
            }
            emit(Done.make({ how }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel)
        .publishTo(createChannel('client').proxy(proxy.sse()));
      endsOn(Done);
    },
    { networkTracer, logger: { warn: () => {}, error: () => {} }, ...options },
  );
}

type App = RunningNetwork;
type Way = {
  readonly way: string;
  /** Begins the run; resolves with whether it was taken, once it is begun (or over). */
  readonly begin: (app: App, runId: string, how: string) => Promise<unknown>;
};

const post = (body: unknown): Request =>
  new Request('http://test/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const readToTheEnd = async (stream: AsyncIterable<unknown>): Promise<boolean> => {
  for await (const _event of stream);
  return true;
};

function proxyOf(app: App): ProxyExposeContext<never, { channel?: string }> {
  let context!: ProxyExposeContext<never, { channel?: string }>;
  app.expose(
    registerCustomProxy({
      kind: 'sse',
      options: {},
      expose: (ctx) => {
        context = ctx;
        return {} as InteractiveProxyHandle;
      },
    }),
  );
  return context;
}

const meta = (runId: string) => ({ runId, contextId });

const ways: Way[] = [
  {
    way: 'app.start',
    begin: (app, runId, how) => app.start(Go.make({ how }), meta(runId)),
  },
  {
    way: 'app.run',
    begin: (app, runId, how) => app.run(Go.make({ how }), { ...meta(runId), until: Done }),
  },
  {
    way: 'a request with triggerEvents',
    begin: (app, runId, how) =>
      app
        .expose(registerSSEStream({ triggerEvents: [Go] }))
        .createStream({ request: post({ how }), ...meta(runId) }, readToTheEnd),
  },
  {
    way: 'a request with onRequest',
    begin: (app, runId, how) =>
      app
        .expose(
          registerSSEStream({
            onRequest: ({ emitStartEvent }) =>
              emitStartEvent({ ...meta(runId), event: Go.make({ how }) }),
          }),
        )
        .createStream({ request: post({}) }, readToTheEnd),
  },
  {
    way: "a handle's publish",
    begin: (app, runId, how) =>
      app.expose(registerSSEStream()).publish(Go.make({ how }), { meta: meta(runId) }),
  },
  {
    way: "a handle's withMeta().publish",
    begin: (app, runId, how) =>
      app.expose(registerSSEStream()).withMeta(meta(runId)).publish(Go.make({ how })),
  },
  {
    way: "a proxy's publishInbound",
    begin: (app, runId, how) =>
      proxyOf(app).publishInbound({ name: 'go', meta: meta(runId), payload: { how } }),
  },
  {
    way: 'plane.publish',
    begin: (app, runId, how) =>
      Effect.runPromise(app.plane.publish(main, Go.makeBound(meta(runId), { how }))),
  },
  {
    way: 'plane.publishToChannels',
    begin: (app, runId, how) =>
      Effect.runPromise(
        app.plane.publishToChannels(
          [{ name: main }] as unknown as Parameters<App['plane']['publishToChannels']>[0],
          Go.makeBound(meta(runId), { how }),
        ),
      ),
  },
];

const apps: App[] = [];
type Started = {
  readonly app: App;
  readonly calls: Call[];
  readonly events: (runId: string) => Promise<Array<{ name: string; payload: unknown }>>;
};
async function start(options: Parameters<ReturnType<typeof network>['start']>[0] = {}) {
  const { tracer, calls } = runTracer();
  const app = await network(tracer).start(options);
  apps.push(app);
  const events: Started['events'] = async (runId) =>
    (await app.history({ contextId, runId }).run()).map(({ name, payload }) => ({ name, payload }));
  return { app, calls, events } satisfies Started;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

describe.each(ways)('a run begun with $way', ({ begin }) => {
  test('is traced from its start to its end, and leaves nothing', async () => {
    const { app, calls, events } = await start();
    await begin(app, 'r', 'quick');
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(calls).toEqual([
      { hook: 'start', runId: 'r' },
      { hook: 'end', runId: 'r', status: 'ok' },
    ]);
    expect((await events('r')).map(({ name }) => name)).toEqual([
      'go',
      'done',
      RunLifecycleEvent.completed,
    ]);
    expect(inspectEventPlane(app.plane)).toEqual({
      activeRuns: 0,
      rememberedRuns: 1,
      mailboxes: 0,
      outboxes: 0,
      pendingEvents: 0,
      childRuns: 0,
      foldStates: 0,
    });
  });

  test.each([
    ['maxDuration', { maxDuration: 20 }, 'stuck', 'max-duration'],
    ['maxDepth', { maxDepth: 5 }, 'loop', 'limit-exceeded'],
  ])('ends at %s of the app', async (_limit, options, how, kind) => {
    const { app, calls, events } = await start(options);
    await begin(app, 'r', how).catch(() => {});
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(calls.at(-1)).toMatchObject({ hook: 'end', status: 'error' });
    expect((await events('r')).at(-1)).toMatchObject({
      name: RunLifecycleEvent.failed,
      payload: { error: { kind } },
    });
  });

  test('is ended by app.stop(), which waits for it', async () => {
    const { app, calls, events } = await start();
    const begun = begin(app, 'r', 'stuck').catch(() => {});
    await vi.waitFor(async () => expect(await events('r')).toHaveLength(1));
    await app.stop();

    expect(calls.at(-1)).toEqual({ hook: 'end', runId: 'r', status: 'cancelled' });
    expect((await events('r')).at(-1)).toEqual({
      name: RunLifecycleEvent.cancelled,
      payload: { reason: 'shutdown' },
    });
    await begun;
  });

  test('gets no id that is in use, or was', async () => {
    const { app, calls, events } = await start();
    const refused = async () => {
      const taken = await begin(app, 'r', 'quick').catch((error: unknown) => error);
      // Who publishes is told that nobody took the event.
      if (taken !== false) {
        expect(taken).toMatchObject({ _tag: 'RunIdInUseError', status: 409, runId: 'r' });
      }
    };
    const going = await app.start(Go.make({ how: 'stuck' }), { runId: 'r', contextId: 'other' });
    // A publish names the run it goes into: that one is of another conversation.
    await refused();
    await going.cancel();
    await refused();

    expect(calls).toHaveLength(2);
    expect(await events('r')).toEqual([]);
  });

  test('is not begun by a stopped app', async () => {
    const { app, calls } = await start();
    await app.stop();
    const taken = await begin(app, 'r', 'quick').catch((error: unknown) => error);
    if (taken !== false) expect(taken).toMatchObject({ _tag: 'NetworkStoppedError' });
    expect(calls).toEqual([]);
  });
});

describe('what a handle has of its own', () => {
  const { tracer, calls } = runTracer();
  // Long enough for a few hops on a busy machine.
  const own = { networkTracer: tracer, maxDepth: 3, maxDuration: 300 };
  afterEach(() => {
    calls.length = 0;
  });

  test.each([
    [
      'its requests',
      (app: App, runId: string, how: string) =>
        app
          .expose(registerSSEStream({ ...own, triggerEvents: [Go] }))
          .createStream({ request: post({ how }), ...meta(runId) }, readToTheEnd),
    ],
    [
      'its publish',
      (app: App, runId: string, how: string) =>
        app.expose(registerSSEStream(own)).publish(Go.make({ how }), { meta: meta(runId) }),
    ],
  ])('its limits, timeouts and tracer hold for the runs of %s', async (_what, begin) => {
    const { app, calls: ofApp, events } = await start({ maxDepth: 50 });
    await begin(app, 'loop', 'loop');
    await begin(app, 'stuck', 'stuck');
    await vi.waitFor(() => expect(calls).toHaveLength(4));

    expect(ofApp).toEqual([]);
    expect((await events('loop')).at(-1)?.payload).toMatchObject({
      error: { kind: 'limit-exceeded', limit: 'depth', max: 3 },
    });
    expect((await events('stuck')).at(-1)?.payload).toMatchObject({
      error: { kind: 'max-duration' },
    });
  });
});

test('the tracing layer of a handle holds on planes of its requests; an app has its own', async () => {
  const base = Effect.runSync(Effect.tracer);
  const spans: string[] = [];
  const tracingLayer = Layer.succeed(
    Tracer.Tracer,
    Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return base.span(options);
      },
    }),
  );
  const consumer = registerSSEStream({ triggerEvents: [Go], tracingLayer });
  const { app } = await start();
  await app.expose(consumer).createStream({ request: post({ how: 'quick' }) }, readToTheEnd);
  expect(spans).toEqual([]);
  await network()
    .expose(consumer)
    .createStream({ request: post({ how: 'quick' }) }, readToTheEnd);
  expect(spans).toContain('agent.invoke');
});

describe('the id of a run', () => {
  test.each([
    ['is used once by each principal: their runs are apart in the store', undefined, true],
    [
      'is used once by all, with a store that has no record of runs',
      { ...createInMemoryNetworkStore(), runs: undefined },
      false,
    ],
  ])('of a plane per request, %s', async (_, store, isTheirOwn) => {
    const api = network(undefined, { store }).expose(
      registerSSEStream({
        auth: (req) => ({
          allowed: true,
          principal: { id: req.request?.headers.get('x-user') ?? 'nobody' },
        }),
        triggerEvents: [Go],
      }),
    );
    const ask = (user: string) => {
      const request = post({ how: 'quick' });
      request.headers.set('x-user', user);
      return api.createStream({ request, runId: 'r' }, readToTheEnd);
    };
    await ask('ada');
    await expect(ask('ada')).rejects.toMatchObject({ status: 409 });
    if (isTheirOwn) await ask('bob');
    await expect(ask('bob')).rejects.toMatchObject({ status: 409 });
  });

  test('is that of one run in all apps of the network', async () => {
    const warn = vi.fn();
    const net = network(undefined, { logger: { warn } });
    const [app, other] = [await net.start(), await net.start()];
    apps.push(app, other);
    await app.start(Go.make({ how: 'stuck' }), { runId: 'r' });
    const api = other.expose(registerSSEStream());
    expect(await api.publish(Go.make({ how: 'quick' }), { meta: meta('r') })).toBe(false);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/refused go: .*"r"/), {
      event: 'go',
      runId: 'r',
    });
  });

  test('is not taken by who only asks about it', async () => {
    const { app } = await start();
    const ended = Effect.runPromise(app.plane.awaitRunEnd('r'));
    const given = Effect.runFork(app.plane.awaitRunEnd('never'));
    expect(app.plane.getRunOutcome('r')).toBeUndefined();
    expect(await app.cancel('r')).toBe(false);
    expect(inspectEventPlane(app.plane).activeRuns).toBe(0);

    await app.run(Go.make({ how: 'quick' }), { runId: 'r', until: Done });
    expect(await ended).toMatchObject({ status: 'completed' });
    given.interruptUnsafe();
  });

  test('a request that names no run of its own fails as it is: 409 with a body', async () => {
    const { app } = await start();
    await app.run(Go.make({ how: 'quick' }), { runId: 'r', until: Done });
    const api = app.expose(registerSSEStream({ triggerEvents: [Go] }));
    const error = await api
      .createStream({ request: post({ how: 'quick' }), runId: 'r' }, readToTheEnd)
      .catch((e: unknown) => e as { status: number; toJSON: () => unknown });
    expect(JSON.stringify(error)).toBe('{"error":"run_id_in_use"}');
  });
});

describe('a request with an event that no agent listens to', () => {
  const Note = AgentNetworkEvent.of('note', S.Struct({ text: S.String }));
  /** What is logged when two requests send a note to a network whose agent listens to `go`. */
  const warnedOf = async (
    folds: Parameters<ReturnType<typeof Agent.of>['folds']>[0],
    { isStarted = true } = {},
  ) => {
    const warn = vi.fn();
    const notes = AgentNetwork.setup(
      ({ mainChannel, proxy, registerAgent }) => {
        mainChannel.proxy(proxy.sse());
        registerAgent(
          Agent.of('worker')
            .listensTo([Go])
            .folds(folds)
            .logic(async () => {}),
        ).subscribe(mainChannel);
      },
      { logger: { warn } },
    );
    const app = isStarted ? await notes.start() : undefined;
    if (app) apps.push(app);
    const api = (app ?? notes).expose(registerSSEStream({ triggerEvents: [Note, Go] }));
    for (const runId of ['r1', 'r2']) {
      const names: string[] = [];
      const request = post({ name: 'note', payload: { text: 'hi' } });
      await api.createStream({ request, ...meta(runId) }, async (stream) => {
        for await (const { name } of stream) names.push(name);
      });
      expect(names).toEqual(['note', RunLifecycleEvent.completed]);
    }
    return warn.mock.calls;
  };

  test.each([
    true,
    false,
  ])('begins a run in which nothing happens: the log says why, once (app started: %s)', async (isStarted) => {
    expect(await warnedOf([], { isStarted })).toEqual([
      [
        '[m4trix] a request began a run with "note", but no agent listens to that on the main ' +
          'channel, so nothing happens in it (.listensTo([...]) of an agent that is subscribed to it)',
        { event: 'note' },
      ],
    ]);
  });

  test('is fine when an agent folds it: it has it in the next run', async () => {
    const texts = ContextFold.of('texts')
      .initial((): readonly string[] => [])
      .on(Note, (all, { payload }) => [...all, payload.text]);
    expect(await warnedOf([texts])).toEqual([]);
  });
});

test('a run that a request answers only after onRequest is counted with all others', async () => {
  const { app, calls } = await start();
  const api = app.expose(
    registerSSEStream({
      onRequest: ({ emitStartEvent }) => {
        emitStartEvent({ runId: 'first', contextId, event: Go.make({ how: 'stuck' }) });
        emitStartEvent({ runId: 'second', contextId, event: Go.make({ how: 'stuck' }) });
      },
    }),
  );
  const streaming = api.createStream({ request: post({}) }, readToTheEnd);
  await vi.waitFor(() => expect(inspectEventPlane(app.plane).activeRuns).toBe(2));
  await app.cancel('first');
  await streaming;

  // Its second run ends with it, whoever streams it.
  await vi.waitFor(() => expect(inspectEventPlane(app.plane).activeRuns).toBe(0));
  expect(calls.filter(({ hook }) => hook === 'end').map(({ runId }) => runId)).toEqual([
    'first',
    'second',
  ]);
});

test('what is published into a run comes after the event it begins with', async () => {
  const onRunStart = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
  const app = await network({ ...noopNetworkTracer, onRunStart }).start();
  apps.push(app);
  const api = app.expose(registerSSEStream());
  const say = (how: string) => api.publish(Go.make({ how }), { meta: meta('r') });

  expect(await Promise.all(['stuck', '2nd', '3rd'].map(say))).toEqual([true, true, true]);
  const { events } = await app.history({ contextId }).context();
  expect(events.map(({ payload }) => payload)).toEqual([
    { how: 'stuck' },
    { how: '2nd' },
    { how: '3rd' },
  ]);

  // One that waits for that when the run is ended is not published in it any more.
  const waiting = ['stuck', 'late'].map((how) =>
    api.publish(Go.make({ how }), { meta: meta('cancelled') }),
  );
  expect(await app.cancel('cancelled')).toBe(true);
  expect(await Promise.all(waiting)).toEqual([false, false]);
});

describe('a transport that takes the first event of a run', () => {
  const inner = createInMemoryTransport();
  /** `then` comes after the agents got the event. */
  const startWith = async (then: Effect.Effect<void>, error = vi.fn()) => {
    const publish: typeof inner.publish = (channels, envelope) =>
      Effect.andThen(
        inner.publish(channels, envelope),
        envelope.name === Go.name ? then : Effect.void,
      );
    const app = await network(undefined, {
      transport: { ...inner, publish },
      logger: { warn: () => {}, error },
    }).start();
    apps.push(app);
    return { app, error, api: app.expose(registerSSEStream()) };
  };

  test('and fails: the run goes on, and who published hears of it', async () => {
    const { app, api, error } = await startWith(Effect.die(new Error('broker is gone')));
    await expect(api.publish(Go.make({ how: 'quick' }), { meta: meta('r') })).rejects.toThrow(
      'broker is gone',
    );
    expect(await Effect.runPromise(app.plane.awaitRunEnd('r'))).toMatchObject({
      status: 'completed',
    });
    expect(error).toHaveBeenCalledExactlyOnceWith(
      '[m4trix] failed to deliver go:',
      expect.stringContaining('broker is gone'),
    );
  });

  test('and never says so: app.stop() does not wait for it', async () => {
    let hand!: () => void;
    const handedOver = new Promise<void>((resolve) => {
      hand = resolve;
    });
    const { app, api, error } = await startWith(Effect.andThen(Effect.sync(hand), Effect.never));
    const published = api.publish(Go.make({ how: 'stuck' }), { meta: meta('r') });
    await handedOver;
    await app.stop();
    expect(await published).toBe(false);
    expect(error).not.toHaveBeenCalled();
  });
});
