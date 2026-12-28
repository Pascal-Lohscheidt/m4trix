import { EventEmitter } from 'node:events';
import { Effect, Schema as S } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from '../agent-network/agent-network.js';
import { AgentNetworkEvent, type EventMeta } from '../agent-network/agent-network-event.js';
import type { Envelope } from '../agent-network/event-plane.js';
import { NetworkStoppedError } from '../agent-network/run-errors.js';
import { RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import { ChannelName } from '../identifiers/channel-name.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { InvalidEventError } from '../validation.js';
import { ExpressEndpoint } from './adapters/express-endpoint.js';
import { FetchEndpoint } from './adapters/fetch-endpoint.js';
import { registerCustomProxy, registerSSEStream } from './proxy-consumer.js';
import type { ExposedAPI } from './types.js';

const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
const Wanted = AgentNetworkEvent.of('request', S.Struct({ what: S.String }));
const Granted = AgentNetworkEvent.of('granted', S.Struct({ at: S.Date }));
const Nudge = AgentNetworkEvent.of('nudge', S.Struct({ n: S.Number }));
const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String }));

const at = new Date('2026-01-01T00:00:00.000Z');

/** `asked` -> asks for permission, then answers; the answer ends the run. */
function askingNetwork(options: AgentNetworkSetupOptions = {}) {
  const nudges: number[] = [];
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(
        Agent.of('asker')
          .listensTo([Asked])
          .emits([Wanted, Answered])
          .logic(async ({ triggerEvent, ask, emit }) => {
            const granted = await ask(Wanted.make({ what: triggerEvent.payload.text }), Granted);
            emit(Answered.make({ text: granted.at.toISOString() }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(client);
      registerAgent(
        Agent.of('listener')
          .listensTo([Nudge])
          .logic(async ({ triggerEvent }) => {
            nudges.push(triggerEvent.payload.n);
          }),
      ).subscribe(mainChannel);
      endsOn(Answered);
    },
    options,
  );
  return { network, nudges };
}

const post = (text: string, user?: string): { request: Request } => ({
  request: new Request('http://test/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(user && { 'x-user': user }) },
    body: JSON.stringify({ text }),
  }),
});

/** One streamed request: resolves with its `request` event, and later with all its events. */
function streamed(api: ExposedAPI, runId: string, user?: string) {
  const events: Envelope[] = [];
  let found!: (meta: EventMeta) => void;
  const asked = new Promise<EventMeta>((resolve) => {
    found = resolve;
  });
  const done = api
    .createStream(
      { runId, contextId: `context-${runId}`, ...post(runId, user) },
      async (stream) => {
        for await (const event of stream) {
          events.push(event);
          if (event.name === 'request') found(event.meta);
        }
      },
    )
    .then(() => events);
  return { asked, done };
}

const names = (events: readonly Envelope[]) => events.map((event) => event.name);

describe('runs of network.expose(), a plane per request', () => {
  test("reply() answers the ask of a run, whichever handle's request it is", async () => {
    const { network } = askingNetwork();
    const [api, other] = [
      network.expose(registerSSEStream({ triggerEvents: [Asked] })),
      network.expose(registerSSEStream({ triggerEvents: [Asked] })),
    ];
    const [first, second] = [streamed(api, 'r1'), streamed(api, 'r2')];

    // What came over the client's stream goes back as it is.
    const request = JSON.parse(JSON.stringify(await first.asked)) as EventMeta;
    expect(await other.reply(request, Granted.make({ at }))).toBe(true);
    expect(await api.reply(await second.asked, Granted.fromJson({ at: at.toJSON() }))).toBe(true);

    const [events] = await Promise.all([first.done, second.done]);
    expect(names(events)).toEqual(['request', 'answered', RunLifecycleEvent.completed]);
    expect(events[1]?.payload).toEqual({ text: at.toISOString() });
    expect(await api.reply(request, Granted.make({ at }))).toBe(false);
    expect(network.getRunRegistry().size()).toBe(0);
  });

  test('publish() reaches the agents of the run it names, and no other', async () => {
    const { network, nudges } = askingNetwork();
    const api = network.expose(registerSSEStream({ triggerEvents: [Asked] }));
    const run = streamed(api, 'r1');
    await run.asked;

    expect(await api.publish(Nudge.make({ n: 1 }), { meta: { runId: 'r1' } })).toBe(true);
    expect(await api.withMeta({ runId: 'r1' }).publish(Nudge.make({ n: 2 }))).toBe(true);
    expect(await api.publish(Nudge.make({ n: 3 }), { meta: { runId: 'unknown' } })).toBe(false);
    await expect(api.publish(Nudge.make({ n: 4 }))).rejects.toThrow('say which run');
    await expect(
      api.publish({ name: 'nudge', payload: { n: 'five' } }, { meta: { runId: 'r1' } }),
    ).rejects.toThrow(InvalidEventError);

    await vi.waitFor(() => expect(nudges).toEqual([1, 2]));
    // The run of another conversation is another run.
    const elsewhere = { runId: 'r1', contextId: 'elsewhere' };
    expect(await api.publish(Nudge.make({ n: 6 }), { meta: elsewhere })).toBe(false);
    const stored = await network
      .getStore()
      .readContext({ namespace: 'anonymous', contextId: 'context-r1' }, { names: ['nudge'] });
    expect(stored.events.map(({ payload }) => payload)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await api.cancel('r1')).toBe(true);
    await run.done;
  });

  test("a principal's run takes answers and events of that principal only", async () => {
    const { network } = askingNetwork();
    const api = network.expose(
      registerSSEStream({
        triggerEvents: [Asked],
        auth: ({ request }) => ({
          allowed: true,
          principal: { id: request?.headers.get('x-user') ?? '' },
        }),
      }),
    );
    const run = streamed(api, 'r1', 'alice');
    const request = await run.asked;
    const [alice, mallory] = [{ id: 'alice' }, { id: 'mallory' }];
    const nudge = (principal?: { id: string }) =>
      api.publish(Nudge.make({ n: 1 }), {
        meta: { runId: 'r1' },
        ...(principal && { principal }),
      });

    // `request.principalId` is only what a client says.
    expect(await api.reply(request, Granted.make({ at }))).toBe(false);
    expect(await api.reply(request, Granted.make({ at }), { principal: mallory })).toBe(false);
    expect(await nudge()).toBe(false);
    expect(await nudge(mallory)).toBe(false);
    expect(await nudge(alice)).toBe(true);
    expect(await api.reply(request, Granted.make({ at }), { principal: alice })).toBe(true);
    expect(names(await run.done)).toContain('answered');
  });

  test('a request with the run id of another one is refused, and leaves that one alone', async () => {
    const { network } = askingNetwork();
    const api = network.expose(registerSSEStream({ triggerEvents: [Asked] }));
    const run = streamed(api, 'r');
    const request = await run.asked;

    await expect(streamed(api, 'r').done).rejects.toMatchObject({ status: 409 });
    expect(await api.reply(request, Granted.make({ at }))).toBe(true);
    expect(names(await run.done)).toEqual(['request', 'answered', RunLifecycleEvent.completed]);
  });

  test('an app of the network reaches them too', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const run = streamed(network.expose(registerSSEStream({ triggerEvents: [Asked] })), 'r1');

    expect(await app.reply(await run.asked, Granted.make({ at }))).toBe(true);
    expect(names(await run.done)).toEqual(['request', 'answered', RunLifecycleEvent.completed]);
    // It is not one of its runs: stopping the app leaves others alone.
    const other = streamed(network.expose(registerSSEStream({ triggerEvents: [Asked] })), 'r2');
    await other.asked;
    await app.stop();
    expect(await network.expose(registerSSEStream()).cancel('r2')).toBe(true);
    await other.done;
  });
});

describe('app.expose()', () => {
  test("a request starts a run of the app, with the app's limits, that stop() ends", async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const api = app.expose(registerSSEStream({ triggerEvents: [Asked] }));
    expect(api.plane).toBe(app.plane);
    const run = streamed(api, 'r1');
    await run.asked;

    await app.stop();
    const events = await run.done;
    expect(names(events)).toEqual(['request', RunLifecycleEvent.cancelled]);
    expect(events.at(-1)?.payload).toEqual({ reason: 'shutdown' });
  });

  test("its timeouts are the app's, unless it has its own", async () => {
    const { network } = askingNetwork();
    const app = await network.start({ maxDuration: '20 millis' });
    const last = async (api: ExposedAPI, runId: string) =>
      (await streamed(api, runId).done).at(-1)?.payload;

    expect(
      await last(app.expose(registerSSEStream({ triggerEvents: [Asked] })), 'r1'),
    ).toMatchObject({ error: { kind: 'max-duration', message: expect.stringContaining('20ms') } });
    expect(
      await last(
        app.expose(registerSSEStream({ triggerEvents: [Asked], maxDuration: '5 millis' })),
        'r2',
      ),
    ).toMatchObject({ error: { kind: 'max-duration', message: expect.stringContaining('5ms') } });
    await app.stop();
  });

  test('a stream of the channel has no ids: who comes back reads on, whatever ran last', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const read = FetchEndpoint.from(app.expose(registerSSEStream())).handler();
    const reading = (await read(new Request('http://test/api'))).text();
    for (const text of ['first', 'second']) {
      const run = await app.start(Asked.make({ text }));
      for await (const _request of run.events([Wanted])) break;
    }
    await app.stop();

    const text = await reading;
    expect(text.match(/^event: request$/gm)).toHaveLength(2);
    // With one, a browser would come back for the run it is from, and only get the rest of that.
    expect(text).not.toMatch(/^id:/m);
  });

  test('stop() lets a slow client read its run to the end', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const seen: string[] = [];
    let asked = false;
    const done = app
      .expose(registerSSEStream({ triggerEvents: [Asked] }))
      .createStream(post(''), async (stream) => {
        for await (const event of stream) {
          asked = true;
          await new Promise((resolve) => setTimeout(resolve, 20));
          seen.push(event.name);
        }
      });
    await vi.waitFor(() => expect(asked).toBe(true));
    await app.stop();

    expect(seen).toEqual(['request', RunLifecycleEvent.cancelled]);
    await done;
  });

  /** Reads the client channel of `app` with `read` until it ends, slower than events come. */
  const channelReader = (read: (take: (event: Envelope) => Promise<void>) => Promise<unknown>) => {
    const seen: string[] = [];
    const done = read(async (event) => {
      seen.push(event.name);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    return { seen, done };
  };

  test.each([
    'a request that only reads the channel',
    'subscribeOutbound of a custom proxy',
  ] as const)('%s ends when the app stops, after the last events', async (what) => {
    const { network } = askingNetwork();
    const app = await network.start();
    const reader = channelReader((take) => {
      if (what === 'subscribeOutbound of a custom proxy') {
        let reading: Promise<void> | undefined;
        app.expose(
          registerCustomProxy({
            kind: 'sse',
            options: {},
            expose: (context) => {
              reading = context.subscribeOutbound(take);
              return context.createInteractiveStream({});
            },
          }),
        );
        return reading as Promise<void>;
      }
      return app.expose(registerSSEStream()).createStream({}, async (stream) => {
        for await (const event of stream) await take(event);
      });
    });
    const run = await app.start(Asked.make({ text: '' }));
    const other = await app.start(Asked.make({ text: '' }));
    for await (const _request of other.events([Wanted])) break;
    for await (const { meta } of run.events([Wanted])) {
      await app.reply(meta, Granted.make({ at }));
    }
    await app.stop();

    // `stop()` waited for it.
    expect(reader.seen).toEqual([
      'request',
      'request',
      'answered',
      RunLifecycleEvent.completed,
      RunLifecycleEvent.cancelled,
    ]);
    await reader.done;
  });

  test('a reader of the channel gets the last events, however long they are on their way', async () => {
    const networkTracer = {
      ...noopNetworkTracer,
      onEventPublish: () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
    };
    const { network } = askingNetwork({ networkTracer });
    const app = await network.start();
    const reading = app.expose(registerSSEStream()).createStream({}, async (stream) => {
      const seen: Envelope[] = [];
      for await (const event of stream) seen.push(event);
      return names(seen);
    });
    const run = await app.start(Asked.make({ text: '' }));
    for await (const _request of run.events([Wanted])) break;
    await app.stop();

    expect(await reading).toEqual(['request', RunLifecycleEvent.cancelled]);
  });

  test('it also gets one from outside that its publisher gave up on', async () => {
    const givenUp = new AbortController();
    const networkTracer = {
      ...noopNetworkTracer,
      onEventPublish: async ({ name }: { name: string }) => {
        if (name !== 'nudge') return;
        givenUp.abort();
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
    };
    const { network } = askingNetwork({ networkTracer });
    const app = await network.start();
    const reading = app.expose(registerSSEStream()).createStream({}, async (stream) => {
      const seen: Envelope[] = [];
      for await (const event of stream) seen.push(event);
      return names(seen);
    });
    const { runId, contextId } = await app.start(Asked.make({ text: '' }));
    const publishing = Effect.runPromise(
      app.plane.publish(ChannelName('client'), Nudge.makeBound({ runId, contextId }, { n: 1 })),
      { signal: givenUp.signal },
    );
    await expect(publishing).rejects.toThrow();
    await app.stop();

    expect(await reading).toContain('nudge');
  });

  test('subscribeOutbound ends when its signal aborts, without an event to come first', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const abort = new AbortController();
    const seen: string[] = [];
    let reading: Promise<void> | undefined;
    app.expose(
      registerCustomProxy({
        kind: 'sse',
        options: {},
        expose: (context) => {
          reading = context.subscribeOutbound(({ name }) => {
            seen.push(name);
          }, abort.signal);
          return context.createInteractiveStream({});
        },
      }),
    );
    await app.start(Asked.make({ text: '' }));
    await vi.waitFor(() => expect(seen).toEqual(['request']));
    abort.abort();
    await reading;

    // The app goes on without it.
    await app.stop();
    expect(seen).toEqual(['request']);
  });

  test('once the app was stopped, a request that would start a run is refused: 503', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const api = app.expose(registerSSEStream({ triggerEvents: [Asked] }));
    await app.stop();

    await expect(api.createStream(post(''), async () => {})).rejects.toThrow(NetworkStoppedError);

    const url = `http://test/?payload=${encodeURIComponent('{"text":""}')}`;
    const response = await FetchEndpoint.from(api).handler()(new Request(url));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'network_stopped' });

    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      body: undefined as unknown,
      setHeader: () => {},
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      send(body: string) {
        res.body = JSON.parse(body);
      },
    });
    const req = Object.assign(new EventEmitter(), {
      query: { payload: '{"text":""}' },
      headers: {},
    });
    const handler = ExpressEndpoint.from(api).handler();
    await handler(
      req as unknown as Parameters<typeof handler>[0],
      res as unknown as Parameters<typeof handler>[1],
      () => {},
    );
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'network_stopped' });
  });

  test('publish() starts a run of the app, but adds nothing to one that has ended', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const api = app.expose(registerSSEStream());
    const meta = { runId: 'r', contextId: 'c' };

    expect(await api.publish(Asked.make({ text: '' }), { meta })).toBe(true);
    expect(await app.cancel('r')).toBe(true);
    expect(await api.publish(Nudge.make({ n: 1 }), { meta })).toBe(false);

    const stored = await network
      .getStore()
      .readRun({ namespace: 'anonymous', contextId: 'c' }, 'r');
    expect(stored.at(-1)?.name).toBe(RunLifecycleEvent.cancelled);
    await app.stop();
    expect(await api.publish(Asked.make({ text: '' }))).toBe(false);
  });

  test('a run that is over can still be resumed from a stopped app', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const api = app.expose(registerSSEStream({ triggerEvents: [Asked] }));
    const run = streamed(api, 'r1');
    const { eventId = '' } = await run.asked;
    await app.stop();
    await run.done;

    const resumed = await api.createStream(
      { lastEventId: ['context-r1', 'r1', eventId].join('/') },
      async (stream) => {
        const seen: Envelope[] = [];
        for await (const event of stream) seen.push(event);
        return names(seen);
      },
    );
    expect(resumed).toEqual([RunLifecycleEvent.cancelled]);
  });

  test('stopped while onRequest is at work, a request starts nothing and is refused', async () => {
    const { network } = askingNetwork();
    const app = await network.start();
    const api = app.expose(
      registerSSEStream({
        onRequest: async ({ emitStartEvent }) => {
          await app.stop();
          emitStartEvent({ runId: 'r', contextId: 'c', event: Asked.make({ text: '' }) });
        },
      }),
    );

    await expect(api.createStream({}, async () => {})).rejects.toThrow(NetworkStoppedError);
    const stored = await network
      .getStore()
      .readRun({ namespace: 'anonymous', contextId: 'c' }, 'r');
    expect(stored).toEqual([]);
  });
});
