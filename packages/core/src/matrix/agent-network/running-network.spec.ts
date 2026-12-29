import { Effect, Exit, Redacted, Schema as S, Scope } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ContextFold } from '../context/context-fold.js';
import { DependencyLayer } from '../dependency-layer.js';
import { ChannelName } from '../identifiers/channel-name.js';
import type { Principal } from '../principal.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import { InvalidEventError } from '../validation.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent, type EventMeta } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './plane-internals.js';
import {
  NetworkStoppedError,
  NoListenerError,
  RunEndedError,
  RunIdInUseError,
} from './run-errors.js';
import { ReservedEventNameError, RunLifecycleEvent, type RunOutcome } from './run-lifecycle.js';
import { TRANSIENT_EVENTS_HELD } from './run-log.js';
import type { RunHandle } from './run-options.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const Task = S.Literals(['answer', 'refuse', 'stream', 'wait', 'throw', 'complete', 'approve']);
const Asked = AgentNetworkEvent.of('asked', S.Struct({ task: Task, text: S.String }));
const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String, at: S.Date }));
const Refused = AgentNetworkEvent.of('refused', S.Struct({ why: S.String }));
const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
const Token = AgentNetworkEvent.of('token', S.Struct({ text: S.String }), { transient: true });
const ApprovalAsked = AgentNetworkEvent.of('approval-asked', S.Struct({ what: S.String }));
const ApprovalGiven = AgentNetworkEvent.of('approval-given', S.Struct({ approved: S.Boolean }));

const at = new Date('2026-01-01T00:00:00.000Z');
const ask = (task: typeof Task.Type, text = 'Hi') => Asked.make({ task, text });
const boom = new Error('The model is down');

const worker = Agent.of('worker')
  .listensTo([Asked])
  .emits([Answered, Refused, Step, Token, ApprovalAsked])
  .logic(async ({ triggerEvent, emit, complete, signal, ask: askFor }) => {
    const { task, text } = triggerEvent.payload;
    if (task === 'answer') emit(Answered.make({ text, at }));
    if (task === 'refuse') emit(Refused.make({ why: text }));
    if (task === 'throw') throw boom;
    if (task === 'complete') complete();
    if (task === 'wait') {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    }
    if (task === 'stream') {
      for (const part of text) {
        emit(Token.make({ text: part }));
        await Promise.resolve();
      }
      emit(Step.make({ n: 1 }));
      emit(Step.make({ n: 2 }));
      emit(Answered.make({ text, at }));
    }
    if (task === 'approve') {
      const { approved } = await askFor(ApprovalAsked.make({ what: text }), ApprovalGiven);
      emit(approved ? Answered.make({ text, at }) : Refused.make({ why: 'not approved' }));
    }
  });

/** Where the store keeps a conversation without a principal. */
const anonymous = (contextId: string) => ({ namespace: 'anonymous', contextId });

const createNetwork = (options?: AgentNetworkSetupOptions): AgentNetwork =>
  AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    registerAgent(worker).subscribe(mainChannel).publishTo(mainChannel);
  }, options);

/** Makes a network of one agent that begins with `asked` and does what `logic` says. */
const createBuyer =
  (logic: Parameters<typeof buyer.logic>[0]) =>
  (options: AgentNetworkSetupOptions): AgentNetwork =>
    AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(buyer.logic(logic)).subscribe(mainChannel).publishTo(mainChannel);
    }, options);
const buyer = Agent.of('buyer').listensTo([Asked]).emits([ApprovalAsked, Answered]);

type AppOptions = {
  readonly store?: AgentNetworkStore;
  readonly create?: (options: AgentNetworkSetupOptions) => AgentNetwork;
};

/** Runs `use` with a started network, and stops it whatever happens. */
async function withApp<A>(
  use: (app: RunningNetwork, network: AgentNetwork) => Promise<A>,
  options: AgentNetworkSetupOptions & AppOptions & { start?: NetworkStartOptions } = {},
): Promise<A> {
  const { start, create = createNetwork, ...setup } = options;
  const network = create({ name: 'office', ...setup });
  const app = await network.start(start);
  try {
    return await use(app, network);
  } finally {
    await app.stop();
  }
}

/**
 * The same with a second process on the store of the first one: that is asked to `cancel` and to
 * `reply`, and does not have the runs.
 */
async function withAppElsewhere<A>(
  use: (app: RunningNetwork) => Promise<A>,
  {
    create = createNetwork,
    store = createInMemoryNetworkStore({ durable: true }),
  }: AppOptions = {},
): Promise<A> {
  // Every 400 ms it gets what others have sent to its runs.
  const options = { name: 'office', store, lease: '2 seconds' } as const;
  const app = await create(options).start();
  const { cancel, reply, stop } = await create(options).start();
  try {
    return await use({ ...app, cancel, reply });
  } finally {
    await Promise.all([app.stop(), stop()]);
  }
}

const ASKED = [
  ['the process of the run', withApp],
  ['another process', withAppElsewhere],
] as const;

async function collect<E>(events: AsyncIterable<E>): Promise<E[]> {
  const all: E[] = [];
  for await (const event of events) all.push(event);
  return all;
}

const names = (events: ReadonlyArray<{ name: string }>): string[] => events.map((e) => e.name);

/** What `promise` rejects with; fails when it does not. */
const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => Promise.reject(new Error('expected a rejection')),
    (error: unknown) => error,
  );

const waitForEvent = async (run: RunHandle, name: string): Promise<Envelope> => {
  for await (const event of run.events()) if (event.name === name) return event;
  throw new Error(`the run ended without ${name}`);
};

describe('app.run', () => {
  test('resolves with the payload of the until event, as the value the agent made', async () => {
    await withApp(async (app) => {
      const answer = await app.run(ask('answer', 'Hello'), { until: Answered });

      expect(answer).toEqual({ text: 'Hello', at });
      expectTypeOf(answer).toEqualTypeOf<{ readonly text: string; readonly at: Date }>();
    });
  });

  test('for a list of events, resolves with the event, narrowed by its name', async () => {
    await withApp(async (app) => {
      const reply = await app.run(ask('refuse', 'No'), { until: [Answered, Refused] });

      expect(reply).toMatchObject({ name: 'refused', payload: { why: 'No' } });
      expectTypeOf(reply.name).toEqualTypeOf<'answered' | 'refused'>();
      if (reply.name === 'refused') {
        expectTypeOf(reply.payload).toEqualTypeOf<{ readonly why: string }>();
      }
    });
  });

  test('the until event ends the run: completed, with the event as the reason', async () => {
    const store = createInMemoryNetworkStore();
    await withApp(
      async (app) => {
        await app.run(ask('stream', 'ab'), { until: Step, contextId: 'c', runId: 'r' });

        const stored = await store.readRun(anonymous('c'), 'r');
        expect(names(stored)).toEqual(['asked', 'step', RunLifecycleEvent.completed]);
        expect(stored[2]?.payload).toEqual({ reason: 'terminal-event', event: 'step' });
      },
      { store },
    );
  });

  test('a start event of the until definition does not end the run it starts', async () => {
    await withApp(async (app) => {
      const error = await rejection(app.run(ask('complete'), { until: Asked }));

      expect(error).toMatchObject({
        outcome: { status: 'completed', payload: { reason: 'agent' } },
      });
    });
  });

  test('rejects with RunEndedError when an agent fails the run, with its error as the cause', async () => {
    await withApp(async (app) => {
      const error = await rejection(app.run(ask('throw'), { until: Answered, runId: 'r' }));

      expect(error).toBeInstanceOf(RunEndedError);
      expect(error).toMatchObject({
        name: 'RunEndedError',
        _tag: 'RunEndedError',
        runId: 'r',
        message:
          'Run ended without "answered": it failed (agent-error): agent "worker": The model is down',
        outcome: { status: 'failed', payload: { agentId: 'worker' } },
      });
      expect((error as RunEndedError).cause).toBe(boom);
    });
  });

  test.each([
    ['complete', {}, 'agent "worker" completed it'],
    ['wait', { idleTimeout: Infinity, maxDuration: '20 millis' }, 'it failed (max-duration): '],
  ] as const)('RunEndedError says how the run ended: %s', async (task, options, message) => {
    await withApp(async (app) => {
      const error = await rejection(
        app.run(ask(task), { until: [Answered, Refused], runId: 'r', ...options }),
      );

      expect(String(error)).toContain(
        `RunEndedError: Run ended without "answered" or "refused": ${message}`,
      );
      expect(error).toHaveProperty('_tag', 'RunEndedError');
    });
  });

  test('RunEndedError says when the run was cancelled, or ended by endsOn of the network', async () => {
    const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
      registerAgent(worker).subscribe(mainChannel).publishTo(mainChannel);
      endsOn(Refused);
    });
    const app = await network.start();
    const waiting = rejection(app.run(ask('wait'), { until: Answered, runId: 'waiting' }));
    const refused = await rejection(app.run(ask('refuse'), { until: Answered, runId: 'refused' }));
    await app.stop();

    expect(refused).toHaveProperty(
      'message',
      'Run ended without "answered": "refused" ends every run of this network (endsOn)',
    );
    expect(await waiting).toHaveProperty(
      'message',
      'Run ended without "answered": it was cancelled (shutdown)',
    );
    expect(await waiting).toHaveProperty('cause', undefined);
  });

  test('rejects for an empty list of events, starting nothing', async () => {
    await withApp(async (app, network) => {
      await expect(app.run(ask('answer'), { until: [] })).rejects.toThrow(
        'app.run: name at least one event to wait for',
      );
      expect(network.getRunRegistry().size()).toBe(0);
    });
  });
});

describe('app.start', () => {
  test('resolves with a handle once the start event is stored', async () => {
    const store = createInMemoryNetworkStore();
    await withApp(
      async (app) => {
        const run = await app.start(ask('wait'));

        const stored = await store.readRun(anonymous(run.contextId), run.runId);
        expect(names(stored)).toEqual(['asked']);
        expect(stored[0]?.meta).toMatchObject({ runId: run.runId, contextId: run.contextId });
        expect(run.runId).not.toBe(run.contextId);
      },
      { store },
    );
  });

  test('runs in the conversation, as the run and for the principal it is given', async () => {
    const seen: Array<{ meta: EventMeta; principal: Principal | undefined }> = [];
    const reader = Agent.of('reader')
      .listensTo([Asked])
      .logic(async ({ triggerEvent, principal, complete }) => {
        seen.push({ meta: triggerEvent.meta, principal });
        complete();
      });
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(reader).subscribe(mainChannel);
    });
    const app = await network.start();
    const eve = { id: 'eve', claims: { plan: 'pro' } };

    const run = await app.start(ask('answer'), { runId: 'r', contextId: 'c', principal: eve });
    await run.outcome();
    await app.stop();

    expect(run).toMatchObject({ runId: 'r', contextId: 'c' });
    expect(seen).toEqual([
      {
        meta: expect.objectContaining({ runId: 'r', contextId: 'c', principalId: 'eve' }),
        principal: eve,
      },
    ]);
  });

  test('outcome() resolves with how the run ended, however it did, as often as it is asked', async () => {
    await withApp(async (app) => {
      const completed = await app.start(ask('complete'));
      const failed = await app.start(ask('throw'));
      const waiting = await app.start(ask('wait'));
      expect(await waiting.cancel()).toBe(true);

      expect(await completed.outcome()).toMatchObject({ status: 'completed' });
      expect(await completed.outcome()).toMatchObject({ status: 'completed' });
      expect(await failed.outcome()).toMatchObject({ status: 'failed', error: boom });
      expect(await waiting.outcome()).toEqual({
        status: 'cancelled',
        payload: { reason: 'requested' },
      });
      expect(await waiting.cancel()).toBe(false);
      expectTypeOf(completed.outcome).returns.resolves.toEqualTypeOf<RunOutcome>();
    });
  });

  test('aborting the signal cancels the run: client-abort', async () => {
    await withApp(async (app) => {
      const client = new AbortController();
      const run = await app.start(ask('wait'), { signal: client.signal });
      client.abort();

      expect(await run.outcome()).toMatchObject({ payload: { reason: 'client-abort' } });
    });
  });

  test('a signal aborted already starts nothing and rejects with its reason', async () => {
    const store = createInMemoryNetworkStore();
    await withApp(
      async (app) => {
        const reason = new Error('gone');
        const started = app.start(ask('answer'), {
          contextId: 'c',
          signal: AbortSignal.abort(reason),
        });

        expect(await rejection(started)).toBe(reason);
        expect((await store.readContext(anonymous('c'))).events).toEqual([]);
      },
      { store },
    );
  });

  test('a signal is let go of once the run is over', async () => {
    const { signal } = new AbortController();
    const removed = vi.spyOn(signal, 'removeEventListener');
    await withApp(async (app) => {
      await app.run(ask('answer'), { until: Answered, signal });
    });

    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  test('refuses the id of a run going on, of one that just ended, and of one on another plane', async () => {
    await withApp(async (app, network) => {
      const other = await network.start();
      const run = await app.start(ask('wait'), { runId: 'r' });

      const inUse = await rejection(app.start(ask('answer'), { runId: 'r' }));
      expect(inUse).toBeInstanceOf(RunIdInUseError);
      expect(inUse).toMatchObject({
        name: 'RunIdInUseError',
        runId: 'r',
        message: 'The run id "r" is in use: every run needs its own',
      });
      await expect(other.start(ask('answer'), { runId: 'r' })).rejects.toThrow(RunIdInUseError);

      await run.cancel();
      await expect(app.start(ask('answer'), { runId: 'r' })).rejects.toThrow(RunIdInUseError);
      await other.stop();
    });
  });

  test('of two calls with one run id at a time, one starts it', async () => {
    await withApp(async (app) => {
      const both = await Promise.allSettled([
        app.start(ask('wait'), { runId: 'r' }),
        app.start(ask('wait'), { runId: 'r' }),
      ]);

      expect(both.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    });
  });

  test('refuses an event that does not match its schema, with the paths, and starts nothing', async () => {
    await withApp(async (app, network) => {
      const error = await rejection(app.start({ name: 'asked', payload: { task: 'nap' } }));

      expect(error).toBeInstanceOf(InvalidEventError);
      expect((error as InvalidEventError).issues.map((issue) => issue.path).sort()).toEqual([
        'task',
        'text',
      ]);
      expect(network.getRunRegistry().size()).toBe(0);
      expect(inspectEventPlane(app.plane).activeRuns).toBe(0);
    });
  });

  test('refuses the JSON form of a payload: that is what fromJson is for', async () => {
    const reader = Agent.of('reader')
      .listensTo([Answered])
      .logic(async ({ complete }) => complete());
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(reader).subscribe(mainChannel);
    });
    const app = await network.start();
    const json = { text: 'x', at: at.toISOString() };

    await expect(app.start({ name: 'answered', payload: json })).rejects.toThrow(InvalidEventError);
    const run = await app.start(Answered.fromJson(json));
    expect((await collect(run.events()))[0]?.payload).toEqual({ text: 'x', at });
    await app.stop();
  });

  test('refuses an event no agent listens to on the main channel, which would only time out', async () => {
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
      const out = createChannel('out');
      registerAgent(worker).subscribe(mainChannel).publishTo(out);
      registerAgent(
        Agent.of('stepper')
          .listensTo([Step])
          .logic(async () => {}),
      ).subscribe(out);
    });
    const app = await network.start();
    const error = await rejection(app.start(Step.make({ n: 1 }), { runId: 'r' }));

    expect(error).toBeInstanceOf(NoListenerError);
    expect(error).toMatchObject({ _tag: 'NoListenerError', eventName: 'step' });
    expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 0, rememberedRuns: 0 });
    await expect(app.run(Step.make({ n: 1 }), { until: Answered })).rejects.toBeInstanceOf(
      NoListenerError,
    );
    await app.stop();

    // One without `.listensTo(...)` takes any.
    const listening = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(Agent.of('any').logic(async ({ complete }) => complete())).subscribe(
        mainChannel,
      );
    });
    const other = await listening.start();
    expect((await (await other.start(Step.make({ n: 1 }))).outcome()).status).toBe('completed');
    await other.stop();
  });

  test('until: the event that completes the run, or the first of several', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('refuse', 'no'), { until: [Answered, Refused] });

      expect(await run.outcome()).toEqual({
        status: 'completed',
        payload: { reason: 'terminal-event', event: 'refused' },
      });
      await expect(app.start(ask('answer'), { until: [] })).rejects.toThrow(
        'app.start: name at least one event to wait for',
      );
      // Only this run: it is nothing special to another one.
      const without = await app.start(ask('refuse', 'no'));
      expect(await without.outcome()).toEqual({
        status: 'completed',
        payload: { reason: 'settled' },
      });
    });
  });

  test("refuses the runtime's own event names", async () => {
    await withApp(async (app) => {
      await expect(app.start({ name: RunLifecycleEvent.completed, payload: {} })).rejects.toThrow(
        ReservedEventNameError,
      );
    });
  });

  test('refuses an event the main channel does not accept', async () => {
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
      mainChannel.events([Asked]);
      registerAgent(worker).subscribe(mainChannel).publishTo(createChannel('out'));
    });
    const app = await network.start();

    await expect(app.start(Step.make({ n: 1 }))).rejects.toThrow(
      'app.start: the main channel does not accept "step" (mainChannel.events([...]))',
    );
    await app.stop();
  });

  test('refuses bad options, naming the call', async () => {
    await withApp(async (app) => {
      const bad = (options: object) => app.start(ask('answer'), options);

      await expect(bad({ maxEvents: -1 })).rejects.toThrow('app.start: maxEvents must be');
      await expect(bad({ idleTimeout: 'soon' })).rejects.toThrow(
        "app.start: idleTimeout must be a duration such as '30 seconds', got soon",
      );
      await expect(bad({ principal: { id: '' } })).rejects.toThrow('app.start');
      await expect(
        app.run(ask('answer'), { until: Answered, maxDuration: 'long' as '1 hour' }),
      ).rejects.toThrow('app.run: maxDuration must be a duration');
    });
  });

  test("limits: a run's own over the app's, over the network's", async () => {
    const failure = async (run: RunHandle) => {
      const outcome = await run.outcome();
      return outcome.status === 'failed' ? outcome.payload.error : outcome.status;
    };
    await withApp(
      async (app) => {
        const byApp = await app.start(ask('stream'));
        const byRun = await app.start(ask('stream'), { maxEvents: 1 });

        expect(await failure(byApp)).toMatchObject({ limit: 'events', max: 2 });
        expect(await failure(byRun)).toMatchObject({ limit: 'events', max: 1 });
      },
      { maxEvents: 3, start: { maxEvents: 2 } },
    );
  });

  test("timeouts: a run's own over the app's", async () => {
    await withApp(
      async (app) => {
        const byApp = await app.start(ask('wait'));
        const byRun = await app.start(ask('wait'), { maxDuration: Infinity });

        expect(await byApp.outcome()).toMatchObject({
          payload: { error: { kind: 'max-duration' } },
        });
        expect(await byRun.cancel()).toBe(true);
      },
      { start: { maxDuration: '20 millis' } },
    );
  });

  test('a run nobody is at work in fails after idleTimeout, when it waits for its end', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('refuse'), { until: Answered, idleTimeout: '10 millis' });

      expect(await run.outcome()).toMatchObject({ payload: { error: { kind: 'idle-timeout' } } });
    });
  });

  test('each run is traced once, with its outcome', async () => {
    const calls: unknown[] = [];
    const networkTracer = {
      onRunStart: async ({ runId }) => {
        calls.push(['start', runId]);
      },
      onRunEnd: async ({ runId }, error, end) => {
        calls.push(['end', runId, error?.message, end?.status]);
      },
    } satisfies Partial<NetworkTracer> as unknown as NetworkTracer;
    const network = createNetwork({ networkTracer });
    const app = await network.start();
    await app.run(ask('answer'), { until: Answered, runId: 'ok' });
    await rejection(app.run(ask('throw'), { until: Answered, runId: 'failed' }));
    await app.stop();

    expect(calls).toEqual([
      ['start', 'ok'],
      ['end', 'ok', undefined, 'ok'],
      ['start', 'failed'],
      ['end', 'failed', 'The model is down', 'error'],
    ]);
  });

  test('a run cancelled while its trace begins reaches no agent', async () => {
    const store = createInMemoryNetworkStore();
    let begin!: () => void;
    const networkTracer = {
      onRunStart: () =>
        new Promise<void>((resolve) => {
          begin = resolve;
        }),
    } as unknown as NetworkTracer;
    const durations: number[] = [];
    const network = createNetwork({
      networkTracer,
      store,
      onMetric: ({ name, value }) => {
        if (name === 'm4trix.run.duration_ms') durations.push(value);
      },
    });
    const app = await network.start();
    const starting = app.start(ask('answer'), { runId: 'r', contextId: 'c' });
    await vi.waitFor(() => expect(begin).toBeTypeOf('function'));

    expect(await app.cancel('r')).toBe(true);
    const run = await starting;
    begin();
    await app.stop();

    expect(await run.outcome()).toMatchObject({ status: 'cancelled' });
    const all = ['asked', RunLifecycleEvent.cancelled];
    expect(names(await store.readRun(anonymous('c'), 'r'))).toEqual(all);
    expect(names(await collect(run.events()))).toEqual(all);
    expect(durations).toHaveLength(1);
  });

  test('a run whose start event cannot be stored resolves with its failure', async () => {
    const store = onEachWrite(createInMemoryNetworkStore(), async ({ name }, goOn) => {
      if (name === 'asked') throw new Error('disk full');
      await goOn();
    });
    await withApp(
      async (app) => {
        const run = await app.start(ask('answer'));

        expect(await run.outcome()).toMatchObject({
          status: 'failed',
          payload: { error: { kind: 'store-error' } },
        });
      },
      { store, logger: { warn: () => {}, error: () => {} } },
    );
  });

  test('types: an event with a meta is refused, it is the options that say where it goes', () => {
    const check = (app: RunningNetwork) => {
      // @ts-expect-error - `makeBound` is for the plane
      app.start(Asked.makeBound({ runId: 'r' }, { task: 'answer', text: '' }));
      // @ts-expect-error - `until` is required
      app.run(ask('answer'), {});
    };
    expect(check).toBeTypeOf('function');
  });
});

describe('run.events', () => {
  test('yields the run from its start event to its end, then finishes', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('stream', 'ab'));
      const live = collect(run.events());
      await waitForEvent(run, 'answered');
      await run.cancel();

      const events = await live;
      expect(names(events)).toEqual([
        'asked',
        'token',
        'token',
        'step',
        'step',
        'answered',
        RunLifecycleEvent.cancelled,
      ]);
      // Values, as agents get them.
      expect(events[5]?.payload).toEqual({ text: 'ab', at });
      expect(events[5]?.meta.agentId).toBe('worker');
    });
  });

  test('starts from the beginning for each reader, also once the run is over', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('stream', 'ab'));
      const live = collect(run.events());
      await waitForEvent(run, 'answered');
      await run.cancel();

      const events = run.events();
      const replayed = await collect(events);
      expect(replayed).toEqual(await live);
      expect(await collect(events)).toEqual(replayed);
    });
  });

  test('yields only the given events, typed; the run end is not one of them', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('stream', 'ab'));
      const live = collect(run.events([Token, Answered]));
      await waitForEvent(run, 'answered');
      await run.cancel();

      const events = await live;
      expect(names(events)).toEqual(['token', 'token', 'answered']);
      expectTypeOf<(typeof events)[number]['name']>().toEqualTypeOf<'token' | 'answered'>();
      for (const event of events) {
        if (event.name === 'answered') expectTypeOf(event.payload.at).toEqualTypeOf<Date>();
      }
    });
  });

  test('a reader that stops, or never reads, does not hold back the run or others', async () => {
    await withApp(
      async (app) => {
        const run = await app.start(ask('stream', 'x'.repeat(200)));
        const stuck = run.events()[Symbol.asyncIterator]();
        await stuck.next();
        for await (const event of run.events()) if (event.name === 'token') break;

        await waitForEvent(run, 'answered');
        await run.cancel();
        expect(await collect(run.events([Token]))).toHaveLength(200);
        expect((await stuck.next()).value.name).toBe('token');
      },
      { start: { mailboxCapacity: 1 } },
    );
  });

  test('keeps the newest transient events only, and every durable one', async () => {
    await withApp(async (app) => {
      const text = 'a'.repeat(5) + 'b'.repeat(TRANSIENT_EVENTS_HELD);
      const run = await app.start(ask('stream', text));
      await waitForEvent(run, 'answered');
      await run.cancel();

      const tokens = await collect(run.events([Token]));
      expect(tokens).toHaveLength(TRANSIENT_EVENTS_HELD);
      expect(tokens.every((token) => token.payload.text === 'b')).toBe(true);
      expect(names(await collect(run.events([Asked, Step])))).toEqual(['asked', 'step', 'step']);
    });
  });
});

describe.each(ASKED)('app.reply of %s', (_where, withApp) => {
  const eve = { id: 'eve' };

  test('answers the ask of an agent with the meta its request was read with', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('approve', 'rm -rf'));
      const request = await waitForEvent(run, 'approval-asked');

      expect(await app.reply(request.meta, ApprovalGiven.make({ approved: true }))).toBe(true);

      const answer = await waitForEvent(run, 'answered');
      expect(answer.payload).toEqual({ text: 'rm -rf', at });
      const given = await waitForEvent(run, 'approval-given');
      expect(given.meta).toMatchObject({
        runId: run.runId,
        contextId: run.contextId,
        correlationId: request.meta.correlationId,
        causationId: request.meta.eventId,
      });
      expect(given.meta.agentId).toBeUndefined();
    });
  });

  test("resolves false for a run that is over, unknown, another conversation's or somebody else's", async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('approve'), { principal: eve });
      const { meta } = await waitForEvent(run, 'approval-asked');
      const given = ApprovalGiven.make({ approved: true });

      expect(await app.reply(meta, given)).toBe(false);
      expect(await app.reply(meta, given, { principal: { id: 'mallory' } })).toBe(false);
      expect(await app.reply({ runId: 'unknown' }, given, { principal: eve })).toBe(false);
      expect(await app.reply({ ...meta, contextId: 'other' }, given, { principal: eve })).toBe(
        false,
      );
      expect(names(await app.history({ ...meta, principal: eve }).run())).toEqual([
        'asked',
        'approval-asked',
      ]);

      expect(await app.reply(meta, given, { principal: eve })).toBe(true);
      await run.cancel();
      expect(await app.reply(meta, given, { principal: eve })).toBe(false);
    });
  });

  test('refuses an invalid or reserved event, and a bad principal', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('approve'));
      const { meta } = await waitForEvent(run, 'approval-asked');

      await expect(app.reply(meta, { name: 'approval-given', payload: {} })).rejects.toThrow(
        'Invalid "approval-given" event:\n- approved: ',
      );
      await expect(
        app.reply(meta, { name: RunLifecycleEvent.failed, payload: {} }),
      ).rejects.toThrow(ReservedEventNameError);
      await expect(
        app.reply(meta, ApprovalGiven.make({ approved: true }), { principal: { id: '' } }),
      ).rejects.toThrow('reply');
    });
  });

  test('an answer nothing declares is known from the ask: checked, stored and streamed by its schema', async () => {
    const Paid = AgentNetworkEvent.of('paid', S.Struct({ at: S.Date }));
    const store = createInMemoryNetworkStore({ durable: true });
    const create = createBuyer(async ({ ask: askFor, emit }) => {
      const paid = await askFor(ApprovalAsked.make({ what: 'pay' }), Paid);
      emit(Answered.make({ text: 'paid', at: paid.at }));
    });
    await withApp(
      async (app) => {
        const run = await app.start(ask('answer'), { runId: 'r', contextId: 'c' });
        const { meta } = await waitForEvent(run, 'approval-asked');
        await expect(app.reply(meta, { name: 'paid', payload: { at: 'today' } })).rejects.toThrow(
          'Invalid "paid" event:\n- at: ',
        );
        expect(await app.reply(meta, Paid.make({ at }))).toBe(true);
        expect((await waitForEvent(run, 'answered')).payload).toEqual({ text: 'paid', at });
      },
      { create, store },
    );
    const stored = await store.readRun(anonymous('c'), 'r');
    expect(stored.find((event) => event.name === 'paid')?.payload).toEqual({
      at: at.toISOString(),
    });
  });

  test('takes only strings from a meta a client sent back', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('approve'));
      const { meta } = await waitForEvent(run, 'approval-asked');
      const sentBack = { ...meta, contextId: 7, eventId: { $ne: '' } } as unknown as EventMeta;

      expect(await app.reply(sentBack, ApprovalGiven.make({ approved: false }))).toBe(true);
      const given = await waitForEvent(run, 'approval-given');
      expect(given.meta).toMatchObject({ contextId: run.contextId });
      expect(given.meta.causationId).toBeUndefined();
      await waitForEvent(run, 'refused');
    });
  });

  test('reaches the asking agent when the main channel does not take the event', async () => {
    const create = (options: AgentNetworkSetupOptions) =>
      AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
        mainChannel.events([Asked]);
        registerAgent(worker).subscribe(mainChannel).publishTo(createChannel('out'));
      }, options);
    await withApp(
      async (app) => {
        const run = await app.start(ask('approve', 'x'));
        const { meta } = await waitForEvent(run, 'approval-asked');

        expect(await app.reply(meta, ApprovalGiven.make({ approved: true }))).toBe(true);
        expect((await waitForEvent(run, 'answered')).payload).toEqual({ text: 'x', at });
      },
      { create },
    );
  });
});

describe('app.reply with a secret', () => {
  const KeyGiven = AgentNetworkEvent.of('key-given', S.Struct({ key: S.Redacted(S.String) }), {
    transient: true,
  });
  const create = createBuyer(async ({ ask: askFor, emit }) => {
    const { key } = await askFor(ApprovalAsked.make({ what: 'key' }), KeyGiven);
    emit(Answered.make({ text: Redacted.value(key), at }));
  });

  test('gives it to the agent, and never to the store', async () => {
    const store = createInMemoryNetworkStore();
    await withApp(
      async (app) => {
        const run = await app.start(ask('answer'), { runId: 'r', contextId: 'c' });
        const { meta } = await waitForEvent(run, 'approval-asked');
        expect(await app.reply(meta, KeyGiven.make({ key: Redacted.make('s3cret') }))).toBe(true);
        expect((await waitForEvent(run, 'answered')).payload).toEqual({ text: 's3cret', at });
      },
      { create, store },
    );
    // Transient by its definition: a secret in it is never stored.
    expect(names(await store.readRun(anonymous('c'), 'r'))).not.toContain('key-given');
  });

  test('is refused for a run in another process, as it would get there through the store', async () => {
    await withAppElsewhere(
      async (app) => {
        const run = await app.start(ask('answer'));
        const { meta } = await waitForEvent(run, 'approval-asked');
        const given = KeyGiven.make({ key: Redacted.make('s3cret') });
        const error = await rejection(app.reply(meta, given));
        expect(error).toBeInstanceOf(InvalidEventError);
        expect(String(error)).toContain('- key: a secret (S.Redacted) only gets to a run in this');
        expect(String(error)).not.toContain('s3cret');
      },
      { create },
    );
  });
});

describe.each(ASKED)('app.cancel of %s', (_where, withApp) => {
  test('stops a run of the principal, once; false for others and unknown ones', async () => {
    await withApp(async (app) => {
      const eve = { id: 'eve' };
      const run = await app.start(ask('wait'), { runId: 'r', principal: eve });

      expect(await app.cancel('unknown')).toBe(false);
      expect(await app.cancel('r')).toBe(false);
      expect(await app.cancel('r', { principal: { id: 'mallory' } })).toBe(false);
      expect(await app.cancel('r', { principal: eve })).toBe(true);
      expect(await app.cancel('r', { principal: eve })).toBe(false);
      expect(await run.outcome()).toEqual({
        status: 'cancelled',
        payload: { reason: 'requested' },
      });
      await expect(app.cancel('r', { principal: { id: '' } })).rejects.toThrow('cancel');
    });
  });

  test('of several at a time, one ends the run', async () => {
    await withApp(async (app) => {
      const run = await app.start(ask('wait'), { runId: 'r' });

      const ended = await Promise.all([app.cancel('r'), run.cancel(), app.cancel('r')]);
      expect(ended.filter(Boolean)).toHaveLength(1);
    });
  });
});

describe('app.history and app.fold', () => {
  const Answers = ContextFold.of('answers')
    .initial((): readonly string[] => [])
    .on(Answered, (texts, { payload }) => [...texts, payload.text]);

  test('read a conversation outside its runs, of its principal only', async () => {
    await withApp(async (app) => {
      const eve = { id: 'eve' };
      const scope = { contextId: 'c', principal: eve };
      await app.run(ask('answer', 'one'), { until: Answered, ...scope, runId: 'r1' });
      await app.run(ask('answer', 'two'), { until: Answered, ...scope, runId: 'r2' });

      const { events } = await app.history(scope).context();
      expect(names(events)).toEqual([
        'asked',
        'answered',
        RunLifecycleEvent.completed,
        'asked',
        'answered',
        RunLifecycleEvent.completed,
      ]);
      const latest = await app.history(scope).latest(['answered']);
      expect(latest && Answered.decode(latest.event).payload).toEqual({ text: 'two', at });
      expect(names(await app.history({ ...scope, runId: 'r1' }).run())).toEqual([
        'asked',
        'answered',
        RunLifecycleEvent.completed,
      ]);
      expect(await app.fold(Answers, scope)).toEqual(['one', 'two']);

      expect((await app.history({ contextId: 'c' }).context()).events).toEqual([]);
      expect(await app.fold(Answers, { contextId: 'c' })).toEqual([]);
    });
  });

  test('a fold is read from the cache of the app, up to date with what was added since', async () => {
    const metrics: unknown[] = [];
    await withApp(
      async (app) => {
        await app.run(ask('answer', 'one'), { until: Answered, contextId: 'c' });
        await app.fold(Answers, { contextId: 'c' });
        await app.run(ask('answer', 'two'), { until: Answered, contextId: 'c' });

        const state = await app.fold(Answers, { contextId: 'c' });
        expect(state).toEqual(['one', 'two']);
        expectTypeOf(state).toEqualTypeOf<readonly string[]>();
        expect(inspectEventPlane(app.plane).foldStates).toBe(1);
      },
      {
        onMetric: (metric) => {
          if (metric.name.includes('fold')) metrics.push(metric);
        },
      },
    );
    expect(metrics).toHaveLength(2);
  });

  test('without a run id there is no run to read, in types and at runtime', async () => {
    await withApp(async (app) => {
      const history = app.history({ contextId: 'c' });

      expect(Object.keys(history).sort()).toEqual(['context', 'latest']);
      // @ts-expect-error - `run()` needs a `runId`
      expect(history.run).toBeUndefined();
    });
  });

  test('refuse a run-scoped fold and a bad principal', async () => {
    const Steps = ContextFold.of('steps', { scope: 'run' })
      .initial(() => 0)
      .on(Step, (n) => n + 1);
    await withApp(async (app) => {
      await expect(app.fold(Steps, { contextId: 'c' })).rejects.toThrow(
        'app.fold: the fold "steps" is run-scoped',
      );
      const bad = { contextId: 'c', principal: { id: '' } };
      await expect(app.fold(Answers, bad)).rejects.toThrow('app.fold');
      expect(() => app.history(bad)).toThrow('app.history');
    });
  });
});

describe('app.stop', () => {
  test('cancels the runs going on (shutdown, stored) and starts no new ones', async () => {
    const store = createInMemoryNetworkStore();
    const network = createNetwork({ store });
    const app = await network.start();
    const run = await app.start(ask('wait'), { contextId: 'c' });

    const stopped = app.stop();
    const refused = await rejection(app.start(ask('answer')));
    await stopped;

    expect(refused).toBeInstanceOf(NetworkStoppedError);
    expect(refused).toMatchObject({ name: 'NetworkStoppedError', status: 503 });
    expect(JSON.stringify(refused)).toBe('{"error":"network_stopped"}');
    await expect(app.run(ask('answer'), { until: Answered })).rejects.toThrow(NetworkStoppedError);
    expect(await run.outcome()).toEqual({ status: 'cancelled', payload: { reason: 'shutdown' } });
    expect(names(await store.readRun(anonymous('c'), run.runId))).toEqual([
      'asked',
      RunLifecycleEvent.cancelled,
    ]);
    expect(names(await collect(run.events()))).toEqual(['asked', RunLifecycleEvent.cancelled]);
    expect(network.getRunRegistry().size()).toBe(0);
    expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 0, mailboxes: 0 });
  });

  test('a plane refuses events that would start a run, those of runs going on are taken', async () => {
    const app = await createNetwork().start();
    const run = await app.start(ask('approve'));
    const { meta } = await waitForEvent(run, 'approval-asked');
    const stopped = app.stop({ drain: '5 seconds' });

    const started = await Effect.runPromise(
      app.plane.publish(
        ChannelName('main'),
        Asked.makeBound({ runId: 'late' }, { task: 'answer', text: '' }),
      ),
    );
    expect(started).toBe(false);
    expect(await app.reply(meta, ApprovalGiven.make({ approved: true }))).toBe(true);
    await waitForEvent(run, 'answered');
    await run.cancel();
    await stopped;
  });

  test('with drain, lets the runs going on end by themselves', async () => {
    const network = createNetwork();
    const app = await network.start();
    const run = await app.start(ask('approve', 'ok'));
    const { meta } = await waitForEvent(run, 'approval-asked');
    const answered = waitForEvent(run, 'answered').then(() => run.cancel());

    const stopped = app.stop({ drain: '10 seconds' });
    await app.reply(meta, ApprovalGiven.make({ approved: true }));
    await stopped;

    expect(await answered).toBe(true);
    expect(await run.outcome()).toMatchObject({ payload: { reason: 'requested' } });
  });

  test('cancels what is still going when the time to drain is up', async () => {
    const app = await createNetwork().start();
    const run = await app.start(ask('wait'));

    await app.stop({ drain: '20 millis' });
    expect(await run.outcome()).toMatchObject({ payload: { reason: 'shutdown' } });
  });

  test('is idempotent: every call resolves when it is done, a shorter drain cuts it short', async () => {
    const app = await createNetwork().start();
    const run = await app.start(ask('wait'), { idleTimeout: Infinity, maxDuration: Infinity });

    const patient = app.stop({ drain: Infinity });
    const waited = await Promise.race([patient.then(() => 'stopped'), run.outcome(), later(30)]);
    expect(waited).toBe('later');

    await Promise.all([app.stop(), patient, app.stop({ drain: '1 hour' })]);
    expect(await run.outcome()).toMatchObject({ payload: { reason: 'shutdown' } });
    await app.stop();
  });

  test('refuses a drain that is no duration, and stops nothing', async () => {
    await withApp(async (app) => {
      const bad = 'soon' as unknown as number;

      await expect(app.stop({ drain: bad })).rejects.toThrow(
        "app.stop: drain must be a duration such as '30 seconds', got soon",
      );
      expect(await app.run(ask('answer'), { until: Answered })).toEqual({ text: 'Hi', at });
    });
  });

  test('history and handles can still be read afterwards', async () => {
    const app = await createNetwork().start();
    const run = await app.start(ask('answer'), { contextId: 'c' });
    await waitForEvent(run, 'answered');
    await app.stop();

    expect(names((await app.history({ contextId: 'c' }).context()).events)).toEqual([
      'asked',
      'answered',
      RunLifecycleEvent.cancelled,
    ]);
    expect(await run.cancel()).toBe(false);
    expect(await app.cancel(run.runId)).toBe(false);
    expect(await app.reply(run, ApprovalGiven.make({ approved: true }))).toBe(false);
  });

  test('a store that never answers holds it up for a moment only; the run still ends for its readers', async () => {
    // `setImmediate` is among them for Effect: its scheduler runs fibers on it.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate'],
    });
    try {
      const inner = createInMemoryNetworkStore();
      const app = await started(
        createNetwork({
          store: onEachWrite(inner, ({ name }, goOn) =>
            name === RunLifecycleEvent.cancelled ? new Promise<never>(() => {}) : goOn(),
          ),
        }).start(),
      );
      const run = await started(app.start(ask('wait')));

      await started(app.stop(), 10_000);

      expect(await run.outcome()).toMatchObject({ payload: { reason: 'shutdown' } });
      expect(names(await collect(run.events()))).toEqual(['asked', RunLifecycleEvent.cancelled]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('stops the runs of its own app only', async () => {
    const network = createNetwork();
    const [first, second] = [await network.start(), await network.start()];
    const run = await second.start(ask('wait'));

    await first.stop();
    expect(await Promise.race([run.outcome(), later(20)])).toBe('later');
    // Any app of the network reaches it.
    expect(await first.cancel(run.runId)).toBe(true);
    await second.stop();
  });
});

/** `promise`, while faked time passes; fails when it does not settle within `millis`. */
async function started<A>(promise: Promise<A>, millis = 100): Promise<A> {
  let settled = false;
  void promise.finally(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(millis);
  expect(settled).toBe(true);
  return promise;
}

const later = (millis: number): Promise<'later'> =>
  new Promise((resolve) => setTimeout(() => resolve('later'), millis));

describe('network.start and startScoped', () => {
  test('startScoped is the same as an effect: closing its scope stops the app', async () => {
    const network = createNetwork();
    const { run, app } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* network.startScoped();
          const run = yield* Effect.promise(() => app.start(ask('wait')));
          return { app, run };
        }),
      ),
    );

    expect(await run.outcome()).toMatchObject({ payload: { reason: 'shutdown' } });
    await expect(app.start(ask('answer'))).rejects.toThrow(NetworkStoppedError);
  });

  test('an app stopped by itself leaves its scope nothing to do', async () => {
    const scope = Effect.runSync(Scope.make());
    const app = await Effect.runPromise(createNetwork().startScoped().pipe(Scope.provide(scope)));
    await app.stop();

    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  test('refuse bad options before anything starts, naming the call', async () => {
    const network = createNetwork();

    await expect(network.start({ maxDepth: -1 })).rejects.toThrow('network.start: maxDepth');
    await expect(network.start({ idleTimeout: 'soon' as unknown as number })).rejects.toThrow(
      'network.start: idleTimeout must be a duration',
    );
    expect(() => network.startScoped({ maxDepth: -1 })).toThrow('network.startScoped: maxDepth');
  });

  test('layers: required in types and at runtime, and what agents get', async () => {
    const Greeting = DependencyLayer.of({ name: 'Greeting' }).define<{ hello: string }>();
    const greeter = Agent.of('greeter')
      .listensTo([Asked])
      .emits([Answered])
      .dependsOn(Greeting)
      .logic(async ({ layers, emit }) => emit(Answered.make({ text: layers.Greeting.hello, at })));
    const network = AgentNetwork.dependsOn(Greeting).setup(({ mainChannel, registerAgent }) => {
      registerAgent(greeter).subscribe(mainChannel).publishTo(mainChannel);
    });

    // @ts-expect-error - the network needs its layers
    await expect(network.start()).rejects.toThrow(
      'The network needs its layers: pass { layers } with Greeting',
    );
    // @ts-expect-error - Property 'Greeting' is missing
    await expect(network.start({ layers: {} })).rejects.toThrow('layer(s): Greeting');

    const app = await network.start({ layers: { Greeting: Greeting.make({ hello: 'Moin' }) } });
    expect(await app.run(ask('answer'), { until: Answered })).toEqual({ text: 'Moin', at });
    await app.stop();
  });

  test('agents share the `mailboxCapacity` it is started with', async () => {
    await withApp(
      async (app) => {
        const runs = await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            app.run(ask('stream', String(i)), { until: Answered }),
          ),
        );
        expect(runs.map((run) => run.text)).toEqual(Array.from({ length: 20 }, (_, i) => `${i}`));
      },
      { start: { mailboxCapacity: 1 } },
    );
  });
});
