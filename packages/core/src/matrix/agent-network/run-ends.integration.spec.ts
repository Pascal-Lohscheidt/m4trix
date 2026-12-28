import { Effect, Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ChannelName } from '../identifiers/channel-name.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import { createInMemoryTransport } from './event-transport.js';
import { inspectEventPlane } from './plane-internals.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * A run is over when nothing is left to do in it, and never before: whatever is still going on, or
 * on its way, comes first.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Next = AgentNetworkEvent.of('next', S.Struct({}));
const Question = AgentNetworkEvent.of('question', S.Struct({}));
const Answer = AgentNetworkEvent.of('answer', S.Struct({}));
const Part = AgentNetworkEvent.of('part', S.Struct({}));
const Last = AgentNetworkEvent.of('last', S.Struct({}));

const ids = { runId: 'r', contextId: 'c' };
const { completed, failed, childStarted, childEnded } = RunLifecycleEvent;
const settled = { status: 'completed', payload: { reason: 'settled' } };

const gates: Array<() => void> = [];
/** Holds up who waits for it, until it is opened. */
function gate() {
  let open = (): void => {};
  let reach = (): void => {};
  const isOpen = new Promise<void>((resolve) => {
    open = resolve;
  });
  const isReached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const wait = (): Promise<void> => {
    reach();
    return isOpen;
  };
  gates.push(open);
  return { wait, open, isReached };
}
type Gate = ReturnType<typeof gate>;

/** Time enough for a run to end that has nothing left to do. */
const aWhile = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

type AgentOf = Parameters<
  Parameters<Parameters<typeof AgentNetwork.setup>[0]>[0]['registerAgent']
>[0];
const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const open of gates.splice(0)) open();
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

/** An app with `agents` on the main channel. */
async function start(
  agents: readonly AgentOf[],
  setup: AgentNetworkSetupOptions = {},
  options: NetworkStartOptions = {},
) {
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      for (const agent of agents)
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    },
    { wiring: { ignore: ['unconsumed-event'] }, logger: { warn: () => {} }, ...setup },
  );
  const app = await network.start(options);
  apps.push(app);
  return app;
}
const storedOf = async (app: RunningNetwork, of: { runId: string; contextId: string } = ids) =>
  (await app.history(of).run()).map(({ name }) => name);

/** A store that waits at the gate before it keeps the event `name`. */
const storeWaitingFor = (name: string, { wait }: Gate) => {
  const store = createInMemoryNetworkStore();
  return {
    ...store,
    append: async (...[key, event]: Parameters<typeof store.append>) => {
      if (event.name === name) await wait();
      return store.append(key, event);
    },
  };
};

const goer = (
  logic: (emit: (event: ReturnType<typeof Last.make>) => void) => Promise<void> | void,
) =>
  Agent.of('goer')
    .listensTo([Go])
    .emits([Last])
    .logic(async ({ emit }) => logic(emit));
const quick = goer((emit) => emit(Last.make({})));

/** An agent that is at work on `go` until the gate opens, and tells of each `next`. */
const worker = ({ wait }: Gate) =>
  Agent.of('worker')
    .listensTo([Go, Next])
    .emits([Last])
    .logic(async ({ triggerEvent, emit }) => {
      if (triggerEvent.name === 'go') await wait();
      else emit(Last.make({}));
    });

/** Publishes `next` in the run from outside, and gives up on it. */
const publishAndGiveUp = async (app: RunningNetwork, when: () => Promise<unknown>) => {
  const givenUp = new AbortController();
  const publishing = Effect.runPromise(
    app.plane.publish(ChannelName('main'), Next.makeBound(ids, {})),
    { signal: givenUp.signal },
  );
  await when();
  givenUp.abort();
  await expect(publishing).rejects.toThrow();
};

/** One thing that is still to be done in a run in which all else is, until the gate opens. */
type Case = {
  readonly what: string;
  /** Starts the run `r`. */
  readonly begin: (
    held: Gate,
  ) => Promise<{ app: RunningNetwork; events: string[]; open?: () => unknown }>;
};
const begun = async (
  app: RunningNetwork,
  events: string[],
  open?: (app: RunningNetwork) => unknown,
) => {
  void app.start(Go.make({}), ids);
  return { app, events, ...(open && { open: () => open(app) }) };
};
const CASES: Case[] = [
  {
    what: 'its start is being traced',
    begin: async ({ wait }) =>
      begun(await start([quick], { networkTracer: { ...noopNetworkTracer, onRunStart: wait } }), [
        'go',
        'last',
      ]),
  },
  {
    what: 'the event it begins with is being stored',
    begin: async (held) =>
      begun(await start([quick], { store: storeWaitingFor('go', held) }), ['go', 'last']),
  },
  {
    what: 'an agent is at work',
    begin: async ({ wait }) =>
      begun(
        await start([
          goer(async (emit) => {
            await wait();
            emit(Last.make({}));
          }),
        ]),
        ['go', 'last'],
      ),
  },
  {
    what: 'an emit is being stored, whose agent is done',
    begin: async (held) =>
      begun(await start([quick], { store: storeWaitingFor('last', held) }), ['go', 'last']),
  },
  {
    what: 'an emit is being traced, whose agent is done',
    begin: async ({ wait }) => {
      const onEventPublish = async ({ name }: { name: string }): Promise<void> => {
        if (name === 'part') await wait();
      };
      const network = await start(
        [
          Agent.of('goer')
            .listensTo([Go])
            .emits([Part])
            .logic(async ({ emit }) => emit(Part.make({}))),
          Agent.of('finisher')
            .listensTo([Part])
            .emits([Last])
            .logic(async ({ emit }) => emit(Last.make({}))),
        ],
        { networkTracer: { ...noopNetworkTracer, onEventPublish } },
      );
      return begun(network, ['go', 'part', 'last']);
    },
  },
  {
    what: 'a transport is carrying one of its events',
    begin: async ({ wait }) => {
      const transport = createInMemoryTransport();
      const app = await start([quick], {
        transport: {
          ...transport,
          publish: (channels, envelope) =>
            Effect.andThen(
              envelope.name === 'last' ? Effect.promise(wait) : Effect.void,
              transport.publish(channels, envelope),
            ),
        },
      });
      return begun(app, ['go', 'last']);
    },
  },
  {
    what: 'the end of an agent is being traced',
    begin: async ({ wait }) =>
      begun(
        await start(
          [
            goer(() => {
              throw new Error('on purpose');
            }),
          ],
          {
            onAgentError: 'continue',
            networkTracer: { ...noopNetworkTracer, onAgentInvokeEnd: wait },
          },
        ),
        ['go', RunLifecycleEvent.agentError],
      ),
  },
  {
    what: 'a run begun in it is going on, which its agent did not wait for',
    begin: async ({ wait }) => {
      const app = await start([
        Agent.of('goer')
          .listensTo([Go])
          .emits([Part])
          .logic(async ({ start: begin }) => {
            void begin(Part.make({}), { runId: 'child' });
          }),
        Agent.of('partner').listensTo([Part]).logic(wait),
      ]);
      return begun(app, ['go', childStarted, childEnded]);
    },
  },
  {
    what: 'an agent is still to be told of the end of a run begun in it',
    begin: async (held) => {
      const app = await start(
        [
          Agent.of('goer')
            .listensTo([Go])
            .emits([Part])
            .logic(async ({ start: begin }) => {
              await begin(Part.make({}), { runId: 'child' });
            }),
          Agent.of('partner')
            .listensTo([Part])
            .logic(async () => {}),
          Agent.of('collector')
            .listensTo([ChildRunEnded])
            .emits([Last])
            .logic(async ({ emit }) => emit(Last.make({}))),
        ],
        { store: storeWaitingFor(childEnded, held) },
      );
      return begun(app, ['go', childStarted, childEnded, 'last']);
    },
  },
  {
    what: 'publishers wait until its agent has room',
    begin: async (held) => {
      const app = await start([worker(held)], {}, { capacity: 1 });
      const api = app.expose(registerSSEStream());
      const run = await begun(app, ['go', ...Array(4).fill('next'), ...Array(4).fill('last')]);
      void Promise.all(Array.from({ length: 4 }, () => api.publish(Next.make({}), { meta: ids })));
      return run;
    },
  },
  {
    what: 'an event from outside is being stored, whose publisher gave up',
    begin: async (held) => {
      const atWork = gate();
      const app = await start([worker(atWork)], { store: storeWaitingFor('next', held) });
      const run = await begun(app, ['go', 'next', 'last']);
      await atWork.isReached;
      await publishAndGiveUp(app, () => held.isReached);
      atWork.open();
      return run;
    },
  },
  {
    what: 'its agent has no room yet for events from outside, whose publishers gave up',
    begin: async (held) => {
      const app = await start([worker(held)], {}, { capacity: 1 });
      const run = await begun(app, ['go', 'next', 'next', 'next', 'last', 'last', 'last']);
      await held.isReached;
      await app.expose(registerSSEStream()).publish(Next.make({}), { meta: ids });
      for (let i = 0; i < 2; i++) await publishAndGiveUp(app, aWhile);
      return run;
    },
  },
  {
    what: 'somebody waits outside for the answer to an event',
    begin: async (held) => {
      const app = await start([quick]);
      const request = Go.makeBound({ ...ids, correlationId: 'mine' }, {});
      const isAnswer = ({ name }: { name: string }): boolean => name === 'answer';
      void Effect.runPromise(app.plane.publishAndAwait([], request, isAnswer));
      void held.wait();
      const api = app.expose(registerSSEStream());
      return {
        app,
        events: ['go', 'answer'],
        open: () => api.publish(Answer.make({}), { meta: ids }),
      };
    },
  },
  {
    what: 'the request it began in is still being looked at',
    begin: async ({ wait }) => {
      const app = await start([quick]);
      const api = app.expose(
        registerSSEStream({
          onRequest: async ({ emitStartEvent }) => {
            emitStartEvent({ ...ids, event: Go.make({}) });
            await vi.waitFor(async () => expect(await storedOf(app)).toEqual(['go', 'last']));
            await wait();
            await api.publish(Next.make({}), { meta: ids });
          },
        }),
      );
      void api.createStream({ request: new Request('http://test/') }, async (stream) => {
        for await (const _event of stream);
      });
      return { app, events: ['go', 'last', 'next'] };
    },
  },
];

describe('a run is not over while', () => {
  test.each(CASES)('$what', async ({ begin }) => {
    const held = gate();
    const { app, events, open } = await begin(held);
    await held.isReached;
    await aWhile();
    expect(app.plane.getRunOutcome('r')).toBeUndefined();

    held.open();
    await open?.();
    await vi.waitFor(async () =>
      expect((await storedOf(app)).sort()).toEqual([...events, completed].sort()),
    );
    expect((await storedOf(app)).at(-1)).toBe(completed);
    expect(app.plane.getRunOutcome('r')).toEqual(settled);
    expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 0, pendingEvents: 0 });
  });
});

describe('a run that nobody ends', () => {
  test('is complete as soon as nothing is left to do, and takes nothing any more', async () => {
    const app = await start([quick]);
    const run = await app.start(Go.make({}), ids);
    expect(await run.outcome()).toEqual(settled);

    const api = app.expose(registerSSEStream());
    expect(await api.publish(Next.make({}), { meta: ids })).toBe(false);
    expect(await storedOf(app)).toEqual(['go', 'last', completed]);
  });

  test('is complete at once when no agent has to do with its event', async () => {
    const app = await start([quick]);
    expect(await app.expose(registerSSEStream()).publish(Next.make({}), { meta: ids })).toBe(true);
    await vi.waitFor(async () => expect(await storedOf(app)).toEqual(['next', completed]));
  });

  test('is complete after an agent failed that the network goes on without', async () => {
    const failing = goer(() => {
      throw new Error('on purpose');
    });
    const app = await start([failing], { onAgentError: 'continue' });
    expect(await (await app.start(Go.make({}), ids)).outcome()).toEqual(settled);
  });

  test('does not go on for an `ask` that its agent did not wait for', async () => {
    const app = await start([
      Agent.of('goer')
        .listensTo([Go])
        .emits([Question])
        .logic(async ({ ask }) => void ask(Question.make({}), Answer)),
      Agent.of('front')
        .listensTo([Question])
        .logic(async () => {}),
    ]);
    expect(await (await app.start(Go.make({}), ids)).outcome()).toEqual(settled);
    expect(await storedOf(app)).toEqual(['go', 'question', completed]);
  });

  test('drops what an agent emits once its logic has returned, and says so', async () => {
    const warn = vi.fn();
    const late = gate();
    const app = await start([goer((emit) => void late.wait().then(() => emit(Last.make({}))))], {
      logger: { warn },
    });
    expect(await (await app.start(Go.make({}), ids)).outcome()).toEqual(settled);
    late.open();
    await aWhile();

    expect(await storedOf(app)).toEqual(['go', completed]);
    expect(warn.mock.calls).toEqual([
      [
        '[m4trix] dropped "last" of agent "goer": its logic had returned and nothing was left to do ' +
          'in the run, so that is complete. Let the logic wait for what it still emits.',
        { event: 'last', agentId: expect.any(String), runId: 'r' },
      ],
    ]);
  });

  test.each([
    ['returned', async () => {}],
    [
      'failed',
      async () => {
        throw new Error('on purpose');
      },
    ],
  ])('tells the signal of an agent whose logic has %s before, then and not earlier', async (_how, end) => {
    const signals: AbortSignal[] = [];
    const [atWork, isTold] = [gate(), vi.fn()];
    const app = await start(
      [
        Agent.of('racer')
          .listensTo([Go])
          .logic(async ({ signal }) => {
            signals.push(signal);
            signal.addEventListener('abort', isTold);
            await end();
          }),
        goer(atWork.wait),
      ],
      { onAgentError: 'continue' },
    );
    const run = await app.start(Go.make({}), ids);
    await atWork.isReached;
    await aWhile();
    expect(signals.map(({ aborted }) => aborted)).toEqual([false]);

    atWork.open();
    expect(await run.outcome()).toEqual(settled);
    expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
    expect(isTold).toHaveBeenCalledOnce();
  });

  test('tells its stream and `run.events()` so', async () => {
    const app = await start([quick]);
    const events: unknown[] = [];
    for await (const { name, payload } of (await app.start(Go.make({}))).events()) {
      events.push([name, payload]);
    }
    expect(events.at(-1)).toEqual([completed, { reason: 'settled' }]);

    const api = app.expose(registerSSEStream({ triggerEvents: [Go] }));
    const streamed = await api.createStream(
      { request: new Request('http://test/', { method: 'POST' }) },
      async (stream) => {
        const names: string[] = [];
        for await (const { name } of stream) names.push(name);
        return names;
      },
    );
    expect(streamed).toEqual(['go', 'last', completed]);
  });

  describe('but was given an `idleTimeout`', () => {
    const idleTimeout = '3 minutes';
    const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    /** Begins the run `r` where its `idleTimeout` was given. */
    const given: Array<[string, () => Promise<RunningNetwork>]> = [
      [
        'at start',
        async () => {
          const app = await start([quick], {}, { idleTimeout });
          await app.start(Go.make({}), ids);
          return app;
        },
      ],
      [
        'for the run',
        async () => {
          const app = await start([quick]);
          await app.start(Go.make({}), { ...ids, idleTimeout });
          return app;
        },
      ],
      [
        'for the endpoint',
        async () => {
          const app = await start([quick]);
          await app.expose(registerSSEStream({ idleTimeout })).publish(Go.make({}), { meta: ids });
          return app;
        },
      ],
      [
        'for the stream',
        async () => {
          const app = await start([quick]);
          const api = app.expose(registerSSEStream({ idleTimeout, triggerEvents: [Go] }));
          const request = new Request('http://test/', { method: 'POST' });
          void api.createStream({ request, ...ids }, async (stream) => {
            for await (const _event of stream);
          });
          await vi.waitFor(async () => expect(await storedOf(app)).toContain('go'));
          return app;
        },
      ],
    ];
    test.each(
      given,
    )('%s, stays open that long after the last event from outside', async (_, begin) => {
      const app = await begin();
      const api = app.expose(registerSSEStream());
      const outcome = () => app.plane.getRunOutcome('r');
      for (let i = 0; i < 2; i++) {
        await minutes(2.9);
        await aWhile();
        expect(outcome()).toBeUndefined();
        expect(await api.publish(Next.make({}), { meta: ids })).toBe(true);
      }
      await minutes(2.9);
      await aWhile();
      expect(outcome()).toBeUndefined();
      await minutes(0.2);
      await vi.waitFor(() => expect(outcome()).toEqual(settled));
      const events = ['go', 'last', 'next', 'next', completed];
      await vi.waitFor(async () => expect(await storedOf(app)).toEqual(events));
    });

    test('the runs begun in it do not stay open for that', async () => {
      const app = await start(
        [
          Agent.of('goer')
            .listensTo([Go])
            .emits([Part, Last])
            .logic(async ({ start: begin, emit }) => {
              const child = await begin(Part.make({}));
              if ((await child.outcome()).status === 'completed') emit(Last.make({}));
            }),
          Agent.of('partner')
            .listensTo([Part])
            .logic(async () => {}),
        ],
        {},
        { idleTimeout: '1 hour' },
      );
      const run = await app.start(Go.make({}), { until: Last });
      expect(await run.outcome()).toMatchObject({ payload: { event: 'last' } });
    });

    test('one begun in it that waits for its answer waits that long', async () => {
      let failure: unknown;
      const app = await start(
        [
          Agent.of('goer')
            .listensTo([Go])
            .emits([Part])
            .logic(async ({ run }) => {
              failure = await run(Part.make({}), { until: Last }).catch((error: unknown) => error);
            }),
          Agent.of('partner')
            .listensTo([Part])
            .logic(async () => {}),
        ],
        {},
        { idleTimeout: '3 minutes' },
      );
      await app.start(Go.make({}));
      await aWhile();
      await minutes(2.9);
      await aWhile();
      expect(failure).toBeUndefined();
      await minutes(0.2);
      await vi.waitFor(() =>
        expect(failure).toMatchObject({ cause: { kind: 'idle-timeout', timeoutMillis: 180_000 } }),
      );
    });
  });
});

describe('a run with an end of its own', () => {
  /** An app whose runs end with `last` or `answer`, which `quiet` never emits. */
  const quiet = goer(() => {});
  const withEndsOn = () => {
    const network = AgentNetwork.setup(
      ({ mainChannel, proxy, registerAgent, endsOn }) => {
        mainChannel.proxy(proxy.sse());
        registerAgent(quiet).subscribe(mainChannel).publishTo(mainChannel);
        registerAgent(
          Agent.of('answerer')
            .listensTo([Next])
            .emits([Answer])
            .logic(async ({ emit }) => emit(Answer.make({}))),
        )
          .subscribe(mainChannel)
          .publishTo(mainChannel);
        endsOn(Last);
        endsOn(Answer);
      },
      { wiring: { ignore: ['unconsumed-event'] } },
    );
    return network.start({ idleTimeout: 50 });
  };

  test('waits for something from outside when nothing is left to do', async () => {
    const app = await withEndsOn();
    apps.push(app);
    const run = await app.start(Go.make({}), ids);
    await aWhile();
    expect(
      await app
        .expose(registerSSEStream({ channel: 'main' }))
        .publish(Next.make({}), { meta: ids }),
    ).toBe(true);
    expect(await run.outcome()).toMatchObject({ payload: { reason: 'terminal-event' } });
  });

  test('fails when nothing came, and says what it waited for', async () => {
    const app = await withEndsOn();
    apps.push(app);
    const outcome = await (await app.start(Go.make({}), ids)).outcome();
    expect(outcome).toMatchObject({
      status: 'failed',
      payload: {
        error: {
          kind: 'idle-timeout',
          message:
            'Nothing was left to do in the run for 50ms, and no "last" or "answer" had come to end it',
        },
      },
    });
    expect((await storedOf(app)).at(-1)).toBe(failed);
  });

  test('waits for 60 seconds, unless it is told how long', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const app = await start([quiet]);
      const run = await app.start(Go.make({}), { ...ids, until: Last });
      const ended = run.outcome();
      await aWhile();
      await vi.advanceTimersByTimeAsync(59_000);
      await aWhile();
      expect(app.plane.getRunOutcome('r')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await ended).toMatchObject({
        payload: {
          error: {
            message:
              'Nothing was left to do in the run for 60000ms, and no "last" had come to end it',
          },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

test('10,000 runs begun with the `publish` of a handle leave nothing', async () => {
  const app = await start([quick]);
  const api = app.expose(registerSSEStream());
  for (let i = 0; i < 100; i++) {
    const taken = await Promise.all(Array.from({ length: 100 }, () => api.publish(Go.make({}))));
    expect(taken.every(Boolean)).toBe(true);
  }
  await vi.waitFor(() => expect(inspectEventPlane(app.plane).activeRuns).toBe(0));
  expect(inspectEventPlane(app.plane)).toEqual({
    activeRuns: 0,
    // The last ones, so that nothing is added to them.
    rememberedRuns: 1_000,
    mailboxes: 0,
    outboxes: 0,
    pendingEvents: 0,
    childRuns: 0,
    foldStates: 0,
  });
}, 60_000);
