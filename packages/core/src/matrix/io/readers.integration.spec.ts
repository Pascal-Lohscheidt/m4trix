import { Cause, Effect, Exit, Queue, Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from '../agent-network/agent-network.js';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import type { Envelope } from '../agent-network/event-plane.js';
import { RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import { SlowReaderError } from '../index.js';
import { ChannelName } from '../identifiers/channel-name.js';
import {
  type InteractiveProxyHandle,
  type ProxyExposeContext,
  registerCustomProxy,
  registerSSEStream,
} from './proxy-consumer.js';
import type { ExposedStream } from './types.js';

/** Who reads the events of a network never holds back who makes them, nor another reader. */

const Work = AgentNetworkEvent.of('work', S.Struct({ steps: S.Number, tokens: S.Number }));
const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
const Token = AgentNetworkEvent.of('token', S.Struct({ n: S.Number }), { transient: true });
const Done = AgentNetworkEvent.of('done', S.Struct({ ok: S.Boolean }));

const client = ChannelName('client');
/** How many events a reader that owns no run may have waiting. */
const WAITING = 1_000;

const warnings: string[] = [];

function workNetwork() {
  return AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const out = createChannel('client').proxy(proxy.sse());
      registerAgent(
        Agent.of('worker')
          .listensTo([Work])
          .emits([Step, Token, Done])
          .logic(async ({ triggerEvent, emit }) => {
            const { steps, tokens } = triggerEvent.payload;
            for (let n = 0; n < tokens; n++) emit(Token.make({ n }));
            for (let n = 0; n < steps; n++) emit(Step.make({ n }));
            emit(Done.make({ ok: true }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(out);
      endsOn(Done);
    },
    {
      logger: { warn: (message) => warnings.push(message), error: () => {} },
    },
  );
}

const work = (steps = 0, tokens = 0) => Work.make({ steps, tokens });

const post = (body: unknown, headers: Record<string, string> = {}): Request =>
  new Request('http://test/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const collect = async (events: AsyncIterable<Envelope>): Promise<Envelope[]> => {
  const read: Envelope[] = [];
  for await (const event of events) read.push(event);
  return read;
};

/** A promise and what settles it. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Starts and ends many runs, each with more events than any buffer used to hold. */
async function runMany(app: RunningNetwork): Promise<void> {
  const answers = await Promise.all(
    Array.from({ length: 30 }, () => app.run(work(20), { until: Done })),
  );
  expect(answers).toHaveLength(30);
}

const apps: RunningNetwork[] = [];
const start = async (): Promise<RunningNetwork> => {
  const app = await workNetwork().start();
  apps.push(app);
  return app;
};

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
  warnings.length = 0;
});

describe('a reader that never reads holds back nobody', () => {
  test('of a channel, with plane.subscribe: it is ended once 1000 events wait', async () => {
    const app = await start();
    const [slow, eager] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const unread = yield* app.plane.subscribe(client);
          const read = yield* app.plane.subscribe(client, ({ name }) => name === 'done');
          // 30 runs of 22 events (their ends included), twice: more than it may have waiting.
          yield* Effect.promise(() => runMany(app));
          expect(warnings).toEqual([]);
          yield* Effect.promise(() => runMany(app));

          const waiting = yield* Queue.takeAll(unread);
          return [
            { waiting, end: yield* Effect.exit(Queue.take(unread)) },
            yield* Queue.takeAll(read),
          ] as const;
        }),
      ),
    );

    // What came until then can still be read, then it is told that it missed something.
    expect(slow.waiting).toHaveLength(WAITING);
    const failure = Exit.isFailure(slow.end) ? Cause.squash(slow.end.cause) : undefined;
    expect(failure).toBeInstanceOf(SlowReaderError);
    expect(failure).toMatchObject({ _tag: 'SlowReaderError', channel: 'client' });
    expect((failure as Error).message).toContain('1000');
    expect(eager).toHaveLength(60);
    expect(warnings).toEqual([expect.stringContaining('"client"')]);
  });

  test('its error is part of the type', () => {
    type Subscribed = ReturnType<RunningNetwork['plane']['subscribe']>;
    expectTypeOf<Effect.Success<Subscribed>>().toEqualTypeOf<
      Queue.Dequeue<Envelope, SlowReaderError>
    >();
  });

  test('of a channel, over SSE: its stream closes', async () => {
    const app = await start();
    const api = app.expose(registerSSEStream());
    const [opened, read] = [gate(), gate()];
    const streaming = api.createStream({ request: new Request('http://test') }, async (stream) => {
      opened.open();
      await read.opened;
      return collect(stream);
    });
    await opened.opened;

    await runMany(app);
    await runMany(app);
    // Stopping waits for streams that have something to send: this one has ended.
    expect(warnings).toHaveLength(1);
    read.open();
    expect(await streaming).toHaveLength(WAITING);
  });

  test('of a run, over SSE: it has all its durable events and the newest 1000 others', async () => {
    const app = await start();
    const api = app.expose(registerSSEStream({ triggerEvents: [Work], idleTimeout: 500 }));
    const read = gate();
    const streams: Array<Promise<Envelope[]>> = [];
    const over: Array<Promise<unknown>> = [];
    for (let n = 0; n < 10; n++) {
      const opened = gate();
      streams.push(
        api.createStream(
          { request: post({ steps: 50, tokens: 1_500 }), runId: `unread-${n}` },
          async (stream) => {
            opened.open();
            await read.opened;
            return collect(stream);
          },
        ),
      );
      over.push(opened.opened.then(() => Effect.runPromise(app.plane.awaitRunEnd(`unread-${n}`))));
    }
    await runMany(app);
    // They come to their end with nobody reading them.
    expect(await Promise.all(over)).toHaveLength(10);
    read.open();

    for (const events of await Promise.all(streams)) {
      const of = (name: string) => events.filter((event) => event.name === name);
      expect(of('step')).toHaveLength(50);
      expect(of('token').map(({ payload }) => (payload as { n: number }).n)).toEqual(
        Array.from({ length: 1_000 }, (_, n) => n + 500),
      );
      expect(events.at(-1)?.name).toBe(RunLifecycleEvent.completed);
    }
    expect(warnings).toEqual([]);
  });

  test('of a run it came back to', async () => {
    const app = await start();
    const api = app.expose(registerSSEStream({ triggerEvents: [Work], reconnectWindow: 0 }));
    const run = await app.start(work(50));
    const resumed = async (consume: (stream: ExposedStream) => Promise<Envelope[]>) => {
      const [first] = await app.history(run).run();
      const id = [run.contextId, run.runId, first?.meta.eventId].join('/');
      return api.createStream({ request: post({}), lastEventId: id }, consume);
    };
    const read = gate();
    const unread = resumed(async (stream) => {
      await read.opened;
      return collect(stream);
    });
    await runMany(app);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    read.open();
    // The start event is where it resumes; the main channel is not the one it streams.
    expect((await unread).map(({ name }) => name)).toEqual([
      ...Array.from({ length: 50 }, () => 'step'),
      'done',
      RunLifecycleEvent.completed,
    ]);
  });

  test('a request whose onRequest takes its time reads nothing yet', async () => {
    const app = await start();
    const [asked, decided] = [gate(), gate()];
    const api = app.expose(
      registerSSEStream({
        onRequest: async ({ emitStartEvent }) => {
          asked.open();
          await decided.opened;
          emitStartEvent({ runId: 'late', contextId: 'c', event: work(1) });
        },
      }),
    );
    const streaming = api.createStream({ request: post({}) }, collect);
    await asked.opened;
    await runMany(app);
    decided.open();

    expect((await streaming).map(({ name, meta }) => [name, meta.runId])).toEqual([
      ['step', 'late'],
      ['done', 'late'],
      [RunLifecycleEvent.completed, 'late'],
    ]);
  });

  test('of a custom proxy: subscribeOutbound rejects and says why', async () => {
    const app = await start();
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
    const [entered, handled] = [gate(), gate()];
    const handler = vi.fn(async () => {
      entered.open();
      await handled.opened;
    });
    const reading = context.subscribeOutbound(handler).then(
      () => 'ended',
      (error: unknown) => error,
    );
    await app.run(work(), { until: Done });
    await entered.opened;
    await runMany(app);
    await runMany(app);
    handled.open();

    const failure = await reading;
    expect(failure).toBeInstanceOf(SlowReaderError);
    // The one it was at work on, and those that waited.
    expect(handler).toHaveBeenCalledTimes(WAITING + 1);
  });
});
