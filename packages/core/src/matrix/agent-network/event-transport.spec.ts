// @vitest-environment node
import { Cause, Deferred, Effect, Exit, Fiber, Queue, Schema as S, type Scope } from 'effect';
import { describe, expect, expectTypeOf, it, test, vi } from 'vitest';
import { runTransportContract } from '../../testing/index.js';
import { Agent } from '../agent.js';
import { AskTimeoutError, createInMemoryTransport, type EventTransport } from '../index.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName } from './channel.js';
import { createEventPlane, type Envelope } from './event-plane.js';
import type { SlowReaderError } from './run-errors.js';
import { RunLifecycleEvent } from './run-lifecycle.js';

const start = AgentNetworkEvent.of('start', S.Struct({}));
const question = AgentNetworkEvent.of('ask', S.Struct({ q: S.String }));
const reply = AgentNetworkEvent.of('reply', S.Struct({ a: S.String }));
const done = AgentNetworkEvent.of('done', S.Struct({ a: S.String }));

/** Wraps the in-memory transport, recording what the plane hands it. */
function recordingTransport(inner: EventTransport = createInMemoryTransport()) {
  const published: Array<{ channels: readonly string[]; name: string }> = [];
  const subscribed: string[] = [];
  const replies: string[] = [];
  const transport: EventTransport = {
    publish: (channels, envelope) => {
      published.push({ channels: [...channels], name: envelope.name });
      return inner.publish(channels, envelope);
    },
    subscribe: (channel, handler) => {
      subscribed.push(channel);
      return inner.subscribe(channel, handler);
    },
    expectReply: (request, match) => {
      replies.push(request.name);
      return inner.expectReply(request, match);
    },
  };
  return { transport, published, subscribed, replies };
}

/** start -> asker (asks the question) -> answerer (reply) -> asker emits done to client. */
function askNetwork(options?: AgentNetworkSetupOptions) {
  return AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const work = createChannel('work');
    const client = createChannel('client').proxy(proxy.sse());
    registerAgent(
      Agent.of('start-listener')
        .listensTo([start])
        .emits([question, done])
        .logic(async ({ ask, emit }) => {
          emit(done.make(await ask(question.make({ q: 'why' }), reply)));
        }),
    )
      .subscribe(mainChannel)
      .publishTo(work)
      .publishTo(client);
    registerAgent(
      Agent.of('ask-listener')
        .listensTo([question])
        .emits([reply], { reply: true })
        .logic(async ({ emit }) => {
          emit(reply.make({ a: 'because' }));
        }),
    )
      .subscribe(work)
      .publishTo(work);
    endsOn(done);
  }, options);
}

const startEnvelope = (runId: string): Envelope => ({
  name: 'start',
  meta: { runId, contextId: 'ctx' },
  payload: {},
});

/** Takes from `queue` until the run-end event. */
const takeUntilRunEnd = (queue: Queue.Dequeue<Envelope, SlowReaderError>) =>
  Effect.gen(function* () {
    const names: string[] = [];
    while (true) {
      const envelope = yield* Queue.take(queue);
      names.push(envelope.name);
      if (envelope.name.startsWith('m4trix:run.')) return names;
    }
  });

describe('EventTransport', () => {
  describe('in-memory transport', () => {
    runTransportContract({ describe, it, expect }, () => createInMemoryTransport());

    test('publish completes once every subscriber handled the event (back-pressure)', async () => {
      const transport = createInMemoryTransport();
      const gate = Effect.runSync(Deferred.make<void>());
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* transport.subscribe('slow', () => Deferred.await(gate));
            const publishing = yield* Effect.forkChild(
              transport.publish(['slow'], startEnvelope('r')),
            );
            yield* Effect.sleep('20 millis');
            expect(publishing.pollUnsafe()).toBeUndefined();
            yield* Deferred.succeed(gate, undefined);
            yield* Fiber.join(publishing);
          }),
        ),
      );
    });
  });

  describe('the event plane works through its transport', () => {
    test('network.start() publishes, subscribes and awaits replies through the setup transport', async () => {
      const recorded = recordingTransport();
      const network = askNetwork({ transport: recorded.transport });
      expect(network.getTransport()).toBe(recorded.transport);

      const names = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { plane } = yield* network.startScoped();
            const client = yield* plane.subscribe(ChannelName('client'));
            yield* plane.publish(ChannelName('main'), startEnvelope('run-1'));
            return yield* takeUntilRunEnd(client);
          }),
        ),
      );

      expect(names).toEqual(['ask', 'done', RunLifecycleEvent.completed]);
      expect(recorded.subscribed).toContain('client');
      expect(recorded.replies).toEqual(['ask']);
      expect(recorded.published).toEqual(
        expect.arrayContaining([
          { channels: ['main'], name: 'start' },
          { channels: ['work', 'client'], name: 'ask' },
          { channels: ['work'], name: 'reply' },
          { channels: ['work', 'client'], name: 'done' },
        ]),
      );
    });

    test('expose() planes use the setup transport too', async () => {
      const recorded = recordingTransport();
      const network = askNetwork({ transport: recorded.transport });
      const api = network.expose(registerSSEStream({ triggerEvents: [start] }));

      const events: string[] = [];
      await api.createStream(
        {
          request: new Request('http://test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }),
        },
        async (stream) => {
          for await (const e of stream) events.push(e.name);
        },
      );

      expect(events).toEqual(['ask', 'done', RunLifecycleEvent.completed]);
      expect(recorded.replies).toEqual(['ask']);
    });

    test('planes sharing a transport see each other’s channel events and replies', async () => {
      const transport = createInMemoryTransport();
      const answers: string[] = [];
      const network = AgentNetwork.setup(
        ({ mainChannel, createChannel, registerAgent }) => {
          createChannel('client');
          const asker = Agent.of('asker')
            .listensTo([start])
            .emits([question])
            .logic(async ({ ask }) => {
              answers.push((await ask(question.make({ q: '?' }), reply)).a);
            });
          registerAgent(asker).subscribe(mainChannel).publishTo(createChannel('work'));
        },
        { transport },
      );

      const onB = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { plane: planeA } = yield* network.startScoped();
            const planeB = yield* createEventPlane({ network });
            const clientOnB = yield* planeB.subscribe(ChannelName('client'));
            const workOnB = yield* planeB.subscribe(ChannelName('work'));

            yield* planeA.publish(ChannelName('client'), {
              name: 'done',
              meta: { runId: 'shared', contextId: 'ctx' },
              payload: { a: 'from A' },
            });
            const received = yield* Queue.take(clientOnB);

            yield* planeA.publish(ChannelName('main'), startEnvelope('x'));
            let request = yield* Queue.take(workOnB);
            while (request.name !== 'ask') request = yield* Queue.take(workOnB);
            yield* planeB.publish(ChannelName('work'), {
              name: 'reply',
              meta: { runId: 'x', contextId: 'ctx', correlationId: request.meta.correlationId },
              payload: { a: 'from B' },
            });
            yield* planeA.awaitRunEnd('x');
            return received.payload;
          }),
        ),
      );

      expect(onB).toEqual({ a: 'from A' });
      expect(answers).toEqual(['from B']);
    });
  });

  describe('who waits for a reply', () => {
    const envelope = (name: string, correlationId: string): Envelope => ({
      name,
      meta: { runId: 'r', contextId: 'c', eventId: `${name} ${correlationId}`, correlationId },
      payload: {},
    });
    const isReplyTo = (correlationId: string) => (event: Envelope) =>
      event.name === 'reply' && event.meta.correlationId === correlationId;

    test('is asked no more once it has one', async () => {
      const { publish, expectReply } = createInMemoryTransport();
      const match = vi.fn(isReplyTo('a'));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const answer = yield* expectReply(envelope('ask', 'a'), match);
            yield* publish(['work'], envelope('reply', 'a'));
            yield* answer;
            yield* publish(['work'], envelope('reply', 'a'));
          }),
        ),
      );
      expect(match).toHaveBeenCalledTimes(1);
    });

    test('gets its own, whoever else waits', async () => {
      const { publish, expectReply } = createInMemoryTransport();
      const answers = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const toA = yield* expectReply(envelope('ask', 'a'), isReplyTo('a'));
            const toB = yield* expectReply(envelope('ask', 'b'), isReplyTo('b'));
            yield* publish(['work'], envelope('reply', 'b'));
            yield* publish(['work'], envelope('reply', 'a'));
            return yield* Effect.all([toA, toB]);
          }),
        ),
      );
      expect(answers.map(({ meta }) => meta.correlationId)).toEqual(['a', 'b']);
    });
  });

  describe('what throws inside the transport', () => {
    test('a throwing match fails its own waiter only', async () => {
      const transport = createInMemoryTransport();
      const envelope = (name: string): Envelope => ({
        name,
        meta: { runId: 'r', contextId: 'c', eventId: name },
        payload: {},
      });

      const [broken, healthy] = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const broken = yield* transport.expectReply(envelope('ask'), () => {
              throw new Error('match bug');
            });
            const healthy = yield* transport.expectReply(envelope('ask'), () => true);
            yield* transport.publish(['work'], envelope('reply'));
            return [yield* Effect.exit(broken), yield* healthy] as const;
          }),
        ),
      );

      expect(Exit.isFailure(broken) && Cause.squash(broken.cause)).toEqual(new Error('match bug'));
      expect(healthy.name).toBe('reply');
    });

    test('an emit the transport breaks on is logged; the emits after it go out', async () => {
      const inner = createInMemoryTransport();
      const transport: EventTransport = {
        ...inner,
        publish: (channels, envelope) =>
          envelope.name === 'reply'
            ? Effect.die(new Error('broker is gone'))
            : inner.publish(channels, envelope),
      };
      const error = vi.fn();
      const network = AgentNetwork.setup(
        ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
          registerAgent(
            Agent.of('start-listener')
              .listensTo([start])
              .emits([reply, done])
              .logic(async ({ emit }) => {
                emit(reply.make({ a: 'lost' }));
                emit(done.make({ a: 'kept' }));
              }),
          )
            .subscribe(mainChannel)
            .publishTo(createChannel('client').proxy(proxy.sse()));
          endsOn(done);
        },
        { transport, logger: { warn: () => {}, error } },
      );
      const names = await network
        .expose(registerSSEStream({ triggerEvents: [start] }))
        .createStream(
          { request: new Request('http://test/api', { method: 'POST' }) },
          async (stream) => {
            const seen: string[] = [];
            for await (const { name } of stream) seen.push(name);
            return seen;
          },
        );

      // A stream of a run reads the run itself, whatever becomes of its events on their way.
      expect(names).toEqual(['reply', 'done', RunLifecycleEvent.completed]);
      expect(error).toHaveBeenCalledWith(
        '[m4trix] failed to publish a queued event:',
        expect.stringContaining('broker is gone'),
      );
    });
  });

  describe('AskTimeoutError', () => {
    test('is exported and is what a timed-out ask fails with', async () => {
      let error: unknown;
      const network = AgentNetwork.setup(
        ({ mainChannel, registerAgent }) => {
          const asker = Agent.of('asker')
            .listensTo([start])
            .emits([question])
            .logic(async ({ ask }) => {
              error = await ask(question.make({ q: '?' }), reply, { timeout: '10 millis' }).catch(
                (failure: unknown) => failure,
              );
            });
          registerAgent(asker).subscribe(mainChannel).publishTo(mainChannel);
        },
        { logger: { warn: () => {} } },
      );
      const app = await network.start();
      await (await app.start(start.make({}))).outcome();
      await app.stop();

      expect(error).toBeInstanceOf(AskTimeoutError);
      expect((error as AskTimeoutError)._tag).toBe('AskTimeoutError');
      expect((error as AskTimeoutError).timeoutMs).toBe(10);
    });
  });

  test('types', () => {
    expectTypeOf<EventTransport['publish']>().toEqualTypeOf<
      (channels: ReadonlyArray<string>, envelope: Envelope) => Effect.Effect<void>
    >();
    expectTypeOf<EventTransport['subscribe']>().toEqualTypeOf<
      (
        channel: string,
        handler: (envelope: Envelope) => Effect.Effect<void>,
      ) => Effect.Effect<void, never, Scope.Scope>
    >();
    expectTypeOf<EventTransport['expectReply']>().toEqualTypeOf<
      (
        request: Envelope,
        match: (reply: Envelope) => boolean,
      ) => Effect.Effect<Effect.Effect<Envelope>, never, Scope.Scope>
    >();
    expectTypeOf(createInMemoryTransport()).toEqualTypeOf<EventTransport>();
    expectTypeOf<AgentNetworkSetupOptions['transport']>().toEqualTypeOf<
      EventTransport | undefined
    >();
    expectTypeOf<AskTimeoutError['_tag']>().toEqualTypeOf<'AskTimeoutError'>();
  });
});
