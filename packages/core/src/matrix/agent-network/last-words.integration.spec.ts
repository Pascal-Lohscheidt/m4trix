import { Effect, Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ContextFold } from '../context/context-fold.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { NetworkMetric } from '../metrics.js';
import { Tool } from '../tool.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { ConfiguredChannel } from './channel.js';
import type { Envelope } from './envelope.js';
import { createInMemoryTransport, type EventTransport } from './event-transport.js';
import { FAKED } from './fake-clock.spec-helper.js';
import { inspectEventPlane } from './plane-internals.js';
import { RunEndedError } from './run-errors.js';
import { AgentAbortedError } from './run-lifecycle.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * Last words: what an agent emits after its run was cancelled, while it finishes. They are kept and
 * streamed before the end of the run, and nothing comes of them.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Work = AgentNetworkEvent.of('work', S.Struct({}));
const Begun = AgentNetworkEvent.of('begun', S.Struct({}));
const Report = AgentNetworkEvent.of('report', S.Struct({ text: S.String }));
const Heard = AgentNetworkEvent.of('heard', S.Struct({}));
const Ping = AgentNetworkEvent.of('ping', S.Struct({}), { transient: true });

const ids = { runId: 'r', contextId: 'c' };
const cancelled = 'm4trix:run.cancelled';
/** Lets `millis` pass, in steps: what goes on in between needs a moment of real time. */
const pass = async (millis: number): Promise<void> => {
  for (let left = millis; left > 0; left -= 50) {
    await vi.advanceTimersByTimeAsync(Math.min(50, left));
  }
};

const apps: RunningNetwork[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const release of releases.splice(0)) release();
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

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
  releases.push(open);
  return {
    open,
    isReached,
    wait: (): Promise<void> => {
      reach();
      return isOpen;
    },
  };
}

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

type AgentOf = Parameters<
  Parameters<Parameters<typeof AgentNetwork.setup>[0]>[0]['registerAgent']
>[0];

/** An app with `agents` on the main channel, and what it logged. */
async function start(
  agents: readonly AgentOf[],
  {
    endsOn,
    timeouts,
    ...setup
  }: AgentNetworkSetupOptions & {
    readonly endsOn?: typeof Report;
    readonly timeouts?: NetworkStartOptions;
  } = {},
) {
  const logged: string[] = [];
  const log = (message: string, data?: unknown): void => {
    logged.push(data instanceof Error ? `${message} ${data.message}` : message);
  };
  let main: ConfiguredChannel | undefined;
  const network = AgentNetwork.setup(
    (ctx) => {
      main = ctx.mainChannel.proxy(ctx.proxy.sse());
      for (const agent of agents) {
        ctx.registerAgent(agent).subscribe(ctx.mainChannel).publishTo(ctx.mainChannel);
      }
      if (endsOn) ctx.endsOn(endsOn);
    },
    {
      wiring: { ignore: ['unconsumed-event'] },
      logger: { warn: log, error: log },
      ...setup,
    },
  );
  const app = await network.start(timeouts);
  apps.push(app);
  return { app, network, logged, main: main as ConfiguredChannel };
}

const storedOf = async (app: RunningNetwork, of: { runId: string; contextId: string } = ids) =>
  (await app.history(of).run()).map(({ name }) => name);

async function namesOf(events: AsyncIterable<{ readonly name: string }>): Promise<string[]> {
  const names: string[] = [];
  for await (const { name } of events) names.push(name);
  return names;
}

type Given = Parameters<
  Parameters<ReturnType<ReturnType<typeof reporterBuilder>['parallel']>['logic']>[0]
>[0];
const reporterBuilder = () =>
  Agent.of('reporter').listensTo([Go]).emits([Begun, Report, Work, Ping]);

/** An agent that says so once it is at work, and then does `after` once its run is stopped. */
const reporter = (after: (given: Given) => unknown) =>
  reporterBuilder()
    .parallel(1)
    .logic(async (given) => {
      const { signal, emit } = given;
      emit(Begun.make({}));
      await aborted(signal);
      await after(given);
    });
const lastReport = reporter(({ emit }) => emit(Report.make({ text: 'so far' })));

const post = (signal?: AbortSignal): Request =>
  new Request('http://test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    ...(signal && { signal }),
  });

/** Starts the run `r`, and waits until its agent is at work. */
async function begun(app: RunningNetwork) {
  const run = await app.start(Go.make({}), ids);
  const events = namesOf(run.events());
  await vi.waitFor(async () => expect(await storedOf(app)).toContain('begun'));
  return { run, events };
}

describe('the last words of a cancelled run', () => {
  test('are stored and streamed before its end', async () => {
    const { app } = await start([lastReport]);
    const { run, events } = await begun(app);

    expect(await run.cancel()).toBe(true);

    const all = ['go', 'begun', 'report', cancelled];
    expect(await events).toEqual(all);
    expect(await storedOf(app)).toEqual(all);
    expect(await run.outcome()).toEqual({ status: 'cancelled', payload: { reason: 'requested' } });
  });

  test('are taken for as long as the agent goes on, while who waits for the outcome only has that', async () => {
    const held = gate();
    const slow = reporter(async ({ emit }) => {
      emit(Report.make({ text: 'one' }));
      await held.wait();
      emit(Report.make({ text: 'two' }));
    });
    const { app } = await start([slow]);
    const { run, events } = await begun(app);
    const outcome = Effect.runPromise(app.plane.awaitRunEnd('r'));

    const cancelling = run.cancel();
    expect(await outcome).toMatchObject({ status: 'cancelled' });
    await held.isReached;
    expect(await storedOf(app)).not.toContain(cancelled);
    held.open();

    expect(await cancelling).toBe(true);
    expect(await events).toEqual(['go', 'begun', 'report', 'report', cancelled]);
  });

  test('are the last of a run that is stopped by who started it', async () => {
    const { app } = await start([lastReport]);
    const controller = new AbortController();
    const run = await app.start(Go.make({}), { ...ids, signal: controller.signal });
    const events = namesOf(run.events());
    await vi.waitFor(async () => expect(await storedOf(app)).toContain('begun'));

    controller.abort();

    expect(await events).toEqual(['go', 'begun', 'report', cancelled]);
    expect((await run.outcome()).payload).toEqual({ reason: 'client-abort' });
  });

  test('reach who reads the channel when the app stops, however long they are on their way', async () => {
    const networkTracer = {
      ...noopNetworkTracer,
      onEventPublish: () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
    };
    const slow = reporter(async ({ emit }) => {
      emit(Report.make({ text: 'one' }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      emit(Report.make({ text: 'two' }));
    });
    const { app } = await start([slow], { networkTracer });
    const reading = app.expose(registerSSEStream()).createStream({}, namesOf);
    await begun(app);
    await app.stop();
    expect(await reading).toEqual(['go', 'begun', 'report', 'report', cancelled]);
  });

  test('are the last of a run whose app stops', async () => {
    const { app } = await start([lastReport]);
    const { run, events } = await begun(app);

    await app.stop();

    expect(await events).toEqual(['go', 'begun', 'report', cancelled]);
    expect((await run.outcome()).payload).toEqual({ reason: 'shutdown' });
  });

  test('are the last of a run whose client left', async () => {
    const { app } = await start([lastReport]);
    const api = app.expose(registerSSEStream({ triggerEvents: [Go], reconnectWindow: 0 }));
    const client = new AbortController();
    const request = post(client.signal);
    const seen: string[] = [];
    const streaming = api.createStream({ request, ...ids }, async (stream) => {
      for await (const { name } of stream) seen.push(name);
    });
    await vi.waitFor(() => expect(seen).toContain('begun'));

    client.abort();
    await streaming;

    await vi.waitFor(async () =>
      expect(await storedOf(app)).toEqual(['go', 'begun', 'report', cancelled]),
    );
  });

  test('come to the clients that stream it', async () => {
    const { app } = await start([lastReport]);
    const api = app.expose(registerSSEStream({ triggerEvents: [Go] }));
    const request = post();
    const seen: string[] = [];
    const streaming = api.createStream({ request, ...ids }, async (stream) => {
      for await (const { name } of stream) seen.push(name);
    });
    await vi.waitFor(() => expect(seen).toContain('begun'));

    expect(await api.cancel('r')).toBe(true);
    await streaming;

    expect(seen).toEqual(['go', 'begun', 'report', cancelled]);
  });

  test('of a run begun in another one come before its end, and that before the end of the other', async () => {
    const child = { runId: 'child', contextId: 'of the child' };
    const parent = Agent.of('parent')
      .listensTo([Work])
      .emits([Go])
      .logic(async ({ start: begin }) => {
        await begin(Go.make({}), child);
      });
    const { app } = await start([parent, lastReport]);
    const run = await app.start(Work.make({}), ids);
    const events = namesOf(run.events({ children: true }));
    await vi.waitFor(async () => expect(await storedOf(app, child)).toContain('begun'));

    await run.cancel();

    expect(await events).toEqual([
      'work',
      'm4trix:child.started',
      'go',
      'begun',
      'report',
      cancelled,
      'm4trix:child.ended',
      cancelled,
    ]);
    const stored = await app.history(ids).run();
    expect(stored.find(({ name }) => name === 'm4trix:child.ended')?.payload).not.toHaveProperty(
      'result',
    );
  });

  test('of a tool are taken for as long as its agent waits for it, as is what that says then', async () => {
    const booking = Tool.of({ name: 'book', description: 'Books' })
      .input(S.Struct({}))
      .emits([Report])
      .define(async ({ signal, emit }) => {
        await aborted(signal);
        await new Promise((resolve) => setImmediate(resolve));
        emit(Report.make({ text: 'taken back' }));
        return null;
      });
    const booker = Agent.of('booker')
      .listensTo([Go])
      .emits([Begun, Report])
      .tools([booking])
      .logic(async ({ tools, emit, triggerEvent }) => {
        const call = tools.get(booking).execute({});
        emit(Begun.make({}));
        const isAwaited = triggerEvent.meta.runId === 'awaited';
        if (!isAwaited) return void call.catch(() => {});
        await call;
        emit(Report.make({ text: 'and what the agent makes of it' }));
      });
    const { app } = await start([booker]);
    for (const [runId, reports] of [
      ['awaited', ['report', 'report']],
      ['left alone', []],
    ] as const) {
      const run = await app.start(Go.make({}), { runId, contextId: 'c', idleTimeout: '1 hour' });
      const events = namesOf(run.events());
      await vi.waitFor(async () =>
        expect(await storedOf(app, { runId, contextId: 'c' })).toContain('begun'),
      );
      await run.cancel();
      expect(await events, runId).toEqual(['go', 'begun', ...reports, cancelled]);
    }
  });

  test.each([
    'throws',
    'returns',
  ])('are over when the agent is, also when a tool that it left behind %s', async (how) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    releases.push(() => process.off('unhandledRejection', unhandled));
    const goOn = gate();
    const isOver = gate();
    const slow = Tool.of({ name: 'slow', description: 'Takes its time' })
      .input(S.Struct({}))
      .output(S.String)
      .emits([Report])
      .define(async ({ signal, emit }) => {
        await aborted(signal);
        emit(Report.make({ text: 'of the tool, in time' }));
        await goOn.wait();
        emit(Report.make({ text: 'of the tool, too late' }));
        void isOver.wait();
        if (how === 'throws') throw new Error('out of order');
        return 'done';
      });
    const agent = reporterBuilder()
      .tools(slow)
      .logic(async ({ signal, emit, tools }) => {
        emit(Begun.make({}));
        void tools.get(slow).execute({});
        await aborted(signal);
        emit(Report.make({ text: 'of the agent' }));
      });
    const { app } = await start([agent]);
    const run = await app.start(Go.make({}), ids);
    await vi.waitFor(async () => expect(await storedOf(app)).toContain('begun'));
    expect(await run.cancel()).toBe(true);
    goOn.open();
    await isOver.isReached;
    await new Promise((resolve) => setTimeout(resolve, 5));

    const reports = (await app.history(ids).run()).filter(({ name }) => name === 'report');
    expect(reports.map(({ payload }) => payload)).toEqual([
      { text: 'of the tool, in time' },
      { text: 'of the agent' },
    ]);
    expect((await storedOf(app)).at(-1)).toBe(cancelled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  test('of an agent that learns of the stop from a call that rejects are taken', async () => {
    const asker = Agent.of('asker')
      .listensTo([Go])
      .emits([Work, Begun, Report])
      .logic(async ({ ask, run, emit, triggerEvent }) => {
        const waits = triggerEvent.meta.runId === 'ask' ? ask : run;
        emit(Begun.make({}));
        await (waits === ask
          ? ask(Work.make({}), Heard)
          : run(Work.make({}), { until: Heard })
        ).catch(() => emit(Report.make({ text: 'no answer' })));
      });
    const silent = Agent.of('silent')
      .listensTo([Work])
      .emits([Heard])
      .logic(async ({ signal }) => aborted(signal));
    const { app } = await start([asker, silent]);
    for (const runId of ['ask', 'run']) {
      const run = await app.start(Go.make({}), { runId, contextId: 'c' });
      await vi.waitFor(async () =>
        expect((await storedOf(app, { runId, contextId: 'c' })).length).toBeGreaterThan(2),
      );
      await run.cancel();
      const stored = await storedOf(app, { runId, contextId: 'c' });
      expect(stored, runId).toContain('report');
      expect(stored[stored.length - 1]).toBe(cancelled);
    }
  });

  test('come after what was emitted before the stop and is not stored yet', async () => {
    const held = gate();
    const inner = createInMemoryNetworkStore();
    const store = {
      ...inner,
      append: async (...[key, event]: Parameters<typeof inner.append>) => {
        if (event.name === 'begun') await held.wait();
        return inner.append(key, event);
      },
    };
    const eager = reporterBuilder().logic(async ({ emit }) => {
      emit(Begun.make({}));
      emit(Report.make({ text: 'before' }));
      emit(Ping.make({}));
    });
    const { app } = await start([eager], { store });
    const run = await app.start(Go.make({}), ids);
    const events = namesOf(run.events());
    await held.isReached;

    const cancelling = run.cancel();
    held.open();
    await cancelling;

    // Its agent had returned by then: what it had said is kept all the same.
    expect(await events).toEqual(['go', 'begun', 'report', cancelled]);
    expect(await storedOf(app)).toEqual(['go', 'begun', 'report', cancelled]);
  });

  test('can be read by who said them', async () => {
    const reports = ContextFold.of('reports')
      .initial((): readonly string[] => [])
      .on(Report, (state, { payload }) => [...state, payload.text]);
    const read: unknown[] = [];
    const reading = reporterBuilder()
      .folds([reports])
      .logic(async ({ signal, emit, folds, history }) => {
        emit(Begun.make({}));
        await aborted(signal);
        emit(Report.make({ text: 'so far' }));
        read.push(
          await folds.reports(),
          (await history.run()).map(({ name }) => name),
        );
      });
    const { app } = await start([reading]);
    const { run } = await begun(app);

    await run.cancel();

    expect(read).toEqual([['so far'], ['go', 'begun', 'report']]);
  });
});

/** As one that goes over a wire: who waits for an event gets a copy of it. */
const createCopyingTransport = (): EventTransport => {
  const inner = createInMemoryTransport();
  return {
    ...inner,
    publish: (channels, envelope) => inner.publish(channels, structuredClone(envelope)),
  };
};

describe('nothing comes of last words', () => {
  test.each([
    ['in memory', createInMemoryTransport],
    ['that copies them', createCopyingTransport],
  ])('no agent gets them, they answer nobody, and the run stays cancelled: with a transport %s', async (_, createTransport) => {
    const heard: string[] = [];
    const listener = Agent.of('listener')
      .listensTo([Report])
      .emits([Heard])
      .logic(async ({ triggerEvent }) => {
        heard.push(triggerEvent.name);
      });
    const { app, main } = await start([lastReport, listener], {
      endsOn: Report,
      transport: createTransport(),
    });
    const running = app.run(Go.make({}), { ...ids, until: Report });
    const failed = running.catch((error: unknown) => error);
    await vi.waitFor(async () => expect(await storedOf(app)).toContain('begun'));
    const answers: Envelope[] = [];
    const waiting = Effect.runPromise(
      app.plane.publishAndAwait(
        [main],
        Heard.makeBound(ids, {}),
        ({ name, payload }) => {
          return name === 'report' && (payload as { text: string }).text === 'so far';
        },
        { timeout: 50 },
      ),
    ).then(
      (answer) => answers.push(answer),
      () => {},
    );
    await vi.waitFor(async () => expect(await storedOf(app)).toContain('heard'));

    expect(await app.cancel('r')).toBe(true);
    await waiting;

    expect(await failed).toBeInstanceOf(RunEndedError);
    expect(await failed).toMatchObject({ outcome: { status: 'cancelled' } });
    expect(answers).toEqual([]);
    expect(heard).toEqual([]);
    expect(await storedOf(app)).toEqual(['go', 'begun', 'heard', 'report', cancelled]);
  });

  test('they begin no ask and no run, and neither complete nor fail the run', async () => {
    const told: unknown[] = [];
    const busy = reporter(async ({ ask, run, start: begin, complete, fail, emit }) => {
      const failures = await Promise.allSettled([
        ask(Work.make({}), Heard),
        run(Work.make({}), { until: Heard }),
        begin(Work.make({})),
      ]);
      for (const failure of failures) if (failure.status === 'rejected') told.push(failure.reason);
      complete();
      fail(new Error('too late'));
      emit(Report.make({ text: 'so far' }));
      throw new Error('and more of it');
    });
    const worked: string[] = [];
    const worker = Agent.of('worker')
      .listensTo([Work])
      .emits([Heard])
      .logic(async ({ emit }) => {
        worked.push('worked');
        emit(Heard.make({}));
      });
    const { app, network } = await start([busy, worker]);
    const { run, events } = await begun(app);

    await run.cancel();

    expect(told).toHaveLength(3);
    for (const error of told) expect(error).toBeInstanceOf(AgentAbortedError);
    expect(worked).toEqual([]);
    expect(await events).toEqual(['go', 'begun', 'report', cancelled]);
    expect(await run.outcome()).toMatchObject({ status: 'cancelled' });
    expect(network.getRunRegistry().on(app.plane)).toEqual([]);
    expect(inspectEventPlane(app.plane)).toMatchObject({
      activeRuns: 0,
      mailboxes: 0,
      outboxes: 0,
      pendingEvents: 0,
      childRuns: 0,
    });
  });

  test('an event that is not one of the agent, or no valid one, is not kept, and is logged', async () => {
    const thrown: unknown[] = [];
    for (const event of [Heard.make({}), { name: Report.name, payload: { text: 1 } }]) {
      const wrong = reporter(({ emit }) => {
        try {
          emit(event as never);
        } catch (error) {
          thrown.push(error);
        }
      });
      const { app, logged } = await start([wrong]);
      const { run, events } = await begun(app);
      await run.cancel();
      expect(await events).toEqual(['go', 'begun', cancelled]);
      const { message } = thrown[thrown.length - 1] as Error;
      expect(logged).toEqual([
        `[m4trix] agent "reporter" failed in run r (invalid-emit), which had been cancelled before: ${message}`,
      ]);
    }
    expect(thrown).toHaveLength(2);
  });

  test('transient events are dropped', async () => {
    const pinging = reporter(({ emit }) => {
      emit(Ping.make({}));
      emit(Report.make({ text: 'so far' }));
      emit(Ping.make({}));
    });
    const { app } = await start([pinging]);
    const { run, events } = await begun(app);

    await run.cancel();

    expect(await events).toEqual(['go', 'begun', 'report', cancelled]);
  });

  test('they count: what is over the limit of events is dropped, and that is logged once', async () => {
    const metrics: NetworkMetric[] = [];
    const talkative = reporter(({ emit }) => {
      for (const text of ['one', 'two', 'three', 'four', 'five']) emit(Report.make({ text }));
    });
    const { app, logged } = await start([talkative], {
      maxEvents: 4,
      onMetric: (metric) => metrics.push(metric),
    });
    const { run, events } = await begun(app);

    await run.cancel();

    expect(await events).toEqual(['go', 'begun', 'report', 'report', cancelled]);
    expect((await run.outcome()).status).toBe('cancelled');
    expect(logged).toEqual([expect.stringMatching(/dropped "report".*maxEvents|limit/)]);
    const counted = metrics.filter(
      ({ name, attributes }) =>
        name === 'm4trix.run.events' &&
        (attributes as { durability?: string }).durability === 'durable',
    );
    expect(counted.map(({ value }) => value)).toEqual([4]);
  });

  test('one that cannot be stored is logged, and the run ends as it would', async () => {
    const inner = createInMemoryNetworkStore();
    const store = {
      ...inner,
      append: async (...[key, event]: Parameters<typeof inner.append>) => {
        if (event.name === 'report') throw new Error('disk full');
        return inner.append(key, event);
      },
    };
    const { app, logged } = await start([lastReport], { store });
    const { run, events } = await begun(app);

    await run.cancel();

    expect(await events).toEqual(['go', 'begun', cancelled]);
    expect(logged).toEqual(['[m4trix] could not store report of run r: disk full']);
  });

  test('nor is one lost unseen that was on its way to the store when the run was cancelled', async () => {
    const held = gate();
    const inner = createInMemoryNetworkStore();
    const store = {
      ...inner,
      append: async (...[key, event]: Parameters<typeof inner.append>) => {
        if (event.name !== 'report') return inner.append(key, event);
        await held.wait();
        throw new Error('disk full');
      },
    };
    const early = reporterBuilder().logic(async ({ emit }) => {
      emit(Report.make({ text: 'before the stop' }));
    });
    const { app, logged } = await start([early], { store });
    const run = await app.start(Go.make({}), ids);
    await held.isReached;

    const cancelling = run.cancel();
    held.open();
    await cancelling;

    expect(await storedOf(app)).toEqual(['go', cancelled]);
    expect(logged).toEqual(['[m4trix] could not store report of run r: disk full']);
  });

  test('the request of an ask that was still to be published is dropped', async () => {
    const held = gate();
    const inner = createInMemoryNetworkStore();
    const store = {
      ...inner,
      append: async (...[key, event]: Parameters<typeof inner.append>) => {
        if (event.name === 'begun') await held.wait();
        return inner.append(key, event);
      },
    };
    const asker = reporterBuilder().logic(async ({ emit, ask }) => {
      emit(Begun.make({}));
      await ask(Work.make({}), Heard).catch(() => {});
    });
    const { app } = await start([asker], { store });
    const run = await app.start(Go.make({}), ids);
    await held.isReached;

    const cancelling = run.cancel();
    held.open();
    await cancelling;

    expect(await storedOf(app)).toEqual(['go', 'begun', cancelled]);
  });

  test('an agent that had not begun when the run was cancelled does not begin', async () => {
    const held = gate();
    const began: string[] = [];
    const late = reporterBuilder().logic(async ({ emit }) => {
      began.push('began');
      emit(Report.make({ text: 'too late' }));
    });
    const { app } = await start([late], {
      networkTracer: {
        ...noopNetworkTracer,
        onAgentInvokeStart: async (invocation) => {
          await held.wait();
          return noopNetworkTracer.onAgentInvokeStart(invocation);
        },
      },
    });
    const run = await app.start(Go.make({}), ids);
    await held.isReached;

    const cancelling = run.cancel();
    held.open();
    await cancelling;

    expect(began).toEqual([]);
    expect(await storedOf(app)).toEqual(['go', cancelled]);
  });
});

describe('a run that ends in another way takes no last words', () => {
  test.each([
    ['completed by an agent', 'm4trix:run.completed'],
    ['failed by an agent', 'm4trix:run.failed'],
    ['over a limit', 'm4trix:run.failed'],
  ])('%s', async (how, end) => {
    const held = gate();
    const ender = Agent.of('ender')
      .listensTo([Go])
      .emits([Heard])
      .logic(async ({ complete, fail, emit }) => {
        await held.wait();
        if (how.startsWith('completed')) complete();
        else if (how.startsWith('failed')) fail(new Error('on purpose'));
        else emit(Heard.make({}));
      });
    const { app } = await start(
      [lastReport, ender],
      how.startsWith('over') ? { maxEvents: 2 } : {},
    );
    const { run, events } = await begun(app);
    held.open();
    await run.outcome();

    expect(await events).toEqual(['go', 'begun', end]);
    expect(await storedOf(app)).toEqual(['go', 'begun', end]);
  });
});

describe('nobody waits longer for a stop', () => {
  test('than for an agent that does not look at its signal', async () => {
    const held = gate();
    const deaf = reporterBuilder().logic(async ({ emit }) => {
      emit(Begun.make({}));
      await held.wait();
      emit(Report.make({ text: 'as if nothing had happened' }));
    });
    const { app } = await start([deaf]);
    const { run, events } = await begun(app);

    // It does not come back before the gate opens.
    await run.cancel();
    expect(await events).toEqual(['go', 'begun', cancelled]);
    held.open();
    await new Promise((resolve) => setImmediate(resolve));

    expect(await storedOf(app)).toEqual(['go', 'begun', cancelled]);
  });

  test('than for an agent that has gone on without a tool whose time was up', async () => {
    const held = gate();
    const slow = Tool.of({ name: 'slow', description: 'Takes its time' })
      .input(S.Struct({}))
      .timeout(5)
      .define(async ({ signal }) => {
        await aborted(signal);
        await held.wait();
        return null;
      });
    const deaf = reporterBuilder()
      .tools(slow)
      .logic(async ({ emit, tools }) => {
        await tools
          .get(slow)
          .execute({})
          .catch(() => {});
        emit(Begun.make({}));
        await held.wait();
      });
    const { app } = await start([deaf]);
    const { run, events } = await begun(app);

    // Neither of them comes back before the gate opens.
    await run.cancel();

    expect(await events).toEqual(['go', 'begun', cancelled]);
  });

  test('than the settle timeout for one that never comes back', async () => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    const said: string[] = [];
    const never = reporter(async ({ emit }) => {
      for (let i = 0; ; i++) {
        said.push(`${i}`);
        emit(Report.make({ text: `${i}` }));
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    });
    const { app } = await start([never]);
    const run = await app.start(Go.make({}), ids);
    const events = namesOf(run.events());
    while (!(await storedOf(app)).includes('begun')) await pass(1);
    let isOver = false;
    const cancelling = run.cancel().then(() => {
      isOver = true;
    });

    await pass(4_900);
    expect(isOver).toBe(false);
    await pass(200);
    expect(isOver).toBe(true);
    await cancelling;
    await pass(5_000);

    const all = ['go', 'begun', ...Array.from({ length: 5 }, () => 'report'), cancelled];
    expect(await events).toEqual(all);
    expect(await storedOf(app)).toEqual(all);
    expect(said.length).toBeGreaterThan(5);
  });

  test('than for the store to keep the end, when it never answers', async () => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    const inner = createInMemoryNetworkStore();
    const store = {
      ...inner,
      append: (...[key, event]: Parameters<typeof inner.append>) =>
        event.name === 'report' ? new Promise<never>(() => {}) : inner.append(key, event),
    };
    const { app } = await start([lastReport], { store });
    const run = await app.start(Go.make({}), ids);
    const events = namesOf(run.events());
    while (!(await storedOf(app)).includes('begun')) await pass(1);
    let isOver = false;
    const cancelling = run.cancel().then(() => {
      isOver = true;
    });

    await pass(5_100);

    expect(isOver).toBe(true);
    await cancelling;
    expect(await events).toEqual(['go', 'begun', cancelled]);
  });
});

test('an agent keeps its place until it has said its last words', async () => {
  const held = gate();
  const order: string[] = [];
  const single = reporterBuilder()
    .concurrency(1)
    .logic(async ({ signal, triggerEvent, emit }) => {
      const { runId } = triggerEvent.meta;
      order.push(`${runId} begins`);
      if (runId !== 'r') return;
      emit(Begun.make({}));
      await aborted(signal);
      await held.wait();
      order.push(`${runId} is over`);
    });
  const { app } = await start([single]);
  const { run } = await begun(app);
  const next = await app.start(Go.make({}), { runId: 'next', contextId: 'c' });

  const cancelling = run.cancel();
  await held.isReached;
  held.open();
  await cancelling;
  await next.outcome();

  expect(order).toEqual(['r begins', 'r is over', 'next begins']);
});

test.each([
  'never returns',
  'returns too late',
])('an agent that %s has lost its place when its run is over', async (how) => {
  vi.useFakeTimers({ toFake: [...FAKED] });
  const order: string[] = [];
  const single = reporterBuilder()
    .concurrency(1)
    .logic(async ({ signal, triggerEvent, emit }) => {
      const { runId } = triggerEvent.meta;
      order.push(`${runId} begins`);
      if (runId !== 'r') return;
      emit(Begun.make({}));
      await aborted(signal);
      await new Promise((resolve) => {
        if (how === 'returns too late') setTimeout(resolve, 20_000);
      });
    });
  const { app } = await start([single]);
  const run = await app.start(Go.make({}), ids);
  while (!(await storedOf(app)).includes('begun')) await pass(1);
  const next = await app.start(Go.make({}), { runId: 'next', contextId: 'c' });

  const cancelling = run.cancel();
  await pass(4_900);
  expect(order).toEqual(['r begins']);
  await pass(200);
  await cancelling;

  expect(order).toEqual(['r begins', 'next begins']);
  expect((await next.outcome()).status).toBe('completed');
});
