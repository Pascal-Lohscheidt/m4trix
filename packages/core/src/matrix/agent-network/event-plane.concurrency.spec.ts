import { Effect, Fiber, Layer, Queue, Schema as S, Tracer } from 'effect';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentBuilder } from '../agent-builder.js';
import { ChannelName } from '../identifiers/channel-name.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { ExposedStream } from '../io/types.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import { noopRunTraceScope } from '../tracing/network-tracer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent, type AgentNetworkEventDef } from './agent-network-event.js';
import { type Envelope, inspectEventPlane } from './event-plane.js';

const job = AgentNetworkEvent.of('job', S.Struct({ n: S.Number }));
const tick = AgentNetworkEvent.of('tick', S.Struct({ n: S.Number }), { transient: true });
const done = AgentNetworkEvent.of('done', S.Struct({ n: S.Number }));

const main = ChannelName('main');
const client = ChannelName('client');
const side = ChannelName('side');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Waits until `done()` holds instead of sleeping a fixed time: on a loaded CI machine the agents
 * can take far longer than locally. Fails after `ms` if it never holds.
 */
async function until(done: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${ms}ms`);
    await sleep(5);
  }
}

/** A promise with its resolver, for holding an agent until the test lets it go. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Counts concurrent invocations, overall and per run. */
function inFlightTracker() {
  const perRun = new Map<string, number>();
  const maxPerRun = new Map<string, number>();
  let current = 0;
  let max = 0;
  return {
    enter(runId: string): void {
      current++;
      max = Math.max(max, current);
      const n = (perRun.get(runId) ?? 0) + 1;
      perRun.set(runId, n);
      maxPerRun.set(runId, Math.max(maxPerRun.get(runId) ?? 0, n));
    },
    leave(runId: string): void {
      current--;
      perRun.set(runId, (perRun.get(runId) ?? 1) - 1);
    },
    get max() {
      return max;
    },
    maxFor: (runId: string) => maxPerRun.get(runId) ?? 0,
  };
}

const meta = (runId: string) => ({ runId, contextId: `ctx of ${runId}` });

describe('event plane concurrency', () => {
  test("run A's slow invocation does not delay the same agent handling run B", async () => {
    const holdA = gate();
    let aInFlight = false;
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
      const out = createChannel('client');
      registerAgent(
        Agent.of('job-listener')
          .listensTo([job])
          .emits([done])
          .logic(async ({ triggerEvent, emit }) => {
            if (triggerEvent.meta.runId === 'run-a') {
              aInFlight = true;
              await Promise.race([holdA.wait, sleep(500)]);
              aInFlight = false;
            }
            emit(done.make({ n: triggerEvent.payload.n }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(out);
    });

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      const out = yield* plane.subscribe(client);
      yield* plane.publish(main, job.makeBound(meta('run-a'), { n: 1 }));
      yield* plane.publish(main, job.makeBound(meta('run-b'), { n: 2 }));

      const first = yield* Queue.take(out);
      const aWasStillRunning = aInFlight;
      holdA.open();
      const second = yield* Queue.take(out);
      return { first, second, aWasStillRunning };
    });

    const { first, second, aWasStillRunning } = await Effect.runPromise(
      program.pipe(Effect.scoped),
    );

    expect(first.meta.runId).toBe('run-b');
    expect(aWasStillRunning).toBe(true);
    expect(second.meta.runId).toBe('run-a');
  });

  test('within a run an agent sees its events in order, one at a time; runs overlap', async () => {
    const tracker = inFlightTracker();
    const seen = new Map<string, number[]>();
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('job-listener')
          .listensTo([job])
          .logic(async ({ triggerEvent }) => {
            const { runId } = triggerEvent.meta;
            tracker.enter(runId);
            // Later events finish faster: overlapping invocations would reorder them.
            await sleep(12 - 2 * triggerEvent.payload.n);
            seen.set(runId, [...(seen.get(runId) ?? []), triggerEvent.payload.n]);
            tracker.leave(runId);
          }),
      ).subscribe(mainChannel);
    });

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      for (let n = 0; n < 5; n++) {
        yield* plane.publish(main, job.makeBound(meta('run-1'), { n }));
        yield* plane.publish(main, job.makeBound(meta('run-2'), { n }));
      }
      yield* Effect.promise(() =>
        until(() => ['run-1', 'run-2'].every((runId) => (seen.get(runId)?.length ?? 0) >= 5)),
      );
    });

    await Effect.runPromise(program.pipe(Effect.scoped));

    for (const runId of ['run-1', 'run-2']) {
      expect(seen.get(runId)).toEqual([0, 1, 2, 3, 4]);
      expect(tracker.maxFor(runId)).toBe(1);
    }
    expect(tracker.max).toBe(2);
  });

  test('.concurrency(n) caps concurrent invocations of an agent across runs', async () => {
    const tracker = inFlightTracker();
    let finished = 0;
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('job-listener')
          .listensTo([job])
          .concurrency(2)
          .logic(async ({ triggerEvent }) => {
            tracker.enter(triggerEvent.meta.runId);
            await sleep(15);
            tracker.leave(triggerEvent.meta.runId);
            finished++;
          }),
      ).subscribe(mainChannel);
    });

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      for (let n = 0; n < 6; n++) {
        yield* plane.publish(main, job.makeBound(meta(`run-${n}`), { n }));
      }
      yield* Effect.promise(() => until(() => finished >= 6));
    });

    await Effect.runPromise(program.pipe(Effect.scoped));

    expect(finished).toBe(6);
    expect(tracker.max).toBe(2);
  });

  test('a full mailbox of run A blocks only run A; transient events slide instead', async () => {
    const holdA = gate();
    const seen: string[] = [];
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('job-listener')
          .listensTo([job, tick])
          .logic(async ({ triggerEvent }) => {
            const { runId } = triggerEvent.meta;
            seen.push(`${runId}:${triggerEvent.name}:${triggerEvent.payload.n}`);
            if (runId === 'run-a' && triggerEvent.name === 'job' && triggerEvent.payload.n === 1) {
              await holdA.wait;
            }
          }),
      ).subscribe(mainChannel);
    });

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped({ mailboxCapacity: 2 });
      // Job 1 is taken and held; job 2 and one tick fill the mailbox.
      yield* plane.publish(main, job.makeBound(meta('run-a'), { n: 1 }));
      yield* Effect.promise(() => until(() => seen.length === 1));
      yield* plane.publish(main, job.makeBound(meta('run-a'), { n: 2 }));
      yield* plane.publish(main, tick.makeBound(meta('run-a'), { n: 1 }));
      // Transient events never block: each replaces the oldest buffered tick.
      yield* plane.publish(main, tick.makeBound(meta('run-a'), { n: 2 })).pipe(
        Effect.timeoutOrElse({
          duration: '50 millis',
          orElse: () => Effect.fail('tick 2 blocked'),
        }),
      );
      yield* plane.publish(main, tick.makeBound(meta('run-a'), { n: 3 })).pipe(
        Effect.timeoutOrElse({
          duration: '50 millis',
          orElse: () => Effect.fail('tick 3 blocked'),
        }),
      );
      // A durable event for the full mailbox waits for room...
      const blockedA = yield* Effect.forkChild(
        plane.publish(main, job.makeBound(meta('run-a'), { n: 3 })),
      );
      yield* Effect.promise(() => sleep(20));
      const aBlocked = blockedA.pollUnsafe() === undefined;
      // ...while run B goes straight through.
      yield* plane.publish(main, job.makeBound(meta('run-b'), { n: 1 })).pipe(
        Effect.timeoutOrElse({
          duration: '50 millis',
          orElse: () => Effect.fail('run B blocked'),
        }),
      );
      yield* Effect.promise(() => until(() => seen.length === 2));
      const seenWhileHeld = [...seen];

      holdA.open();
      yield* Fiber.join(blockedA);
      yield* Effect.promise(() => until(() => seen.length === 5));
      return { aBlocked, seenWhileHeld };
    });

    const { aBlocked, seenWhileHeld } = await Effect.runPromise(program.pipe(Effect.scoped));

    expect(aBlocked).toBe(true);
    expect(seenWhileHeld).toEqual(['run-a:job:1', 'run-b:job:1']);
    expect(seen.filter((s) => s.startsWith('run-a'))).toEqual([
      'run-a:job:1',
      'run-a:job:2',
      'run-a:tick:3',
      'run-a:job:3',
    ]);
  });

  test('ending a run drops its queued events and frees publishers waiting for room', async () => {
    const seen: number[] = [];
    // Slow tracing keeps the aborted invocation busy: only dropping the queue frees publishers.
    const tracer: NetworkTracer = {
      onRunStart: async () => {},
      onRunEnd: async () => {},
      onEventPublish: async () => {},
      onAgentInvokeStart: async ({ trigger }) => noopRunTraceScope(trigger.meta),
      onAgentInvokeEnd: () => sleep(300),
      flush: async () => {},
    };
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('job-listener')
            .listensTo([job])
            .logic(async ({ triggerEvent, signal }) => {
              seen.push(triggerEvent.payload.n);
              await new Promise((resolve) => signal.addEventListener('abort', resolve));
            }),
        ).subscribe(mainChannel);
      },
      { networkTracer: tracer },
    );

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped({ mailboxCapacity: 1 });
      yield* plane.publish(main, job.makeBound(meta('run-a'), { n: 1 }));
      yield* Effect.promise(() => until(() => seen.length === 1));
      yield* plane.publish(main, job.makeBound(meta('run-a'), { n: 2 }));
      const blocked = yield* Effect.forkChild(
        plane.publish(main, job.makeBound(meta('run-a'), { n: 3 })),
      );
      yield* Effect.promise(() => sleep(10));
      const wasBlocked = blocked.pollUnsafe() === undefined;

      const ending = yield* Effect.forkChild(
        plane.endRun(meta('run-a'), { status: 'cancelled', payload: { reason: 'client-abort' } }),
      );
      yield* Fiber.join(blocked).pipe(
        Effect.timeoutOrElse({
          duration: '100 millis',
          orElse: () => Effect.fail('publisher still blocked'),
        }),
      );
      yield* Fiber.join(ending);
      return { wasBlocked, stats: inspectEventPlane(plane) };
    });

    const { wasBlocked, stats } = await Effect.runPromise(program.pipe(Effect.scoped));

    expect(wasBlocked).toBe(true);
    expect(seen).toEqual([1]);
    expect(stats).toMatchObject({ activeRuns: 0, mailboxes: 0, outboxes: 0, pendingEvents: 0 });
  });

  test('an agent on two channels has one ordered inbox per run, without duplicates', async () => {
    const tracker = inFlightTracker();
    const seen: number[] = [];
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
      const sideChannel = createChannel('side');
      registerAgent(
        Agent.of('job-listener')
          .listensTo([job])
          .logic(async ({ triggerEvent }) => {
            tracker.enter(triggerEvent.meta.runId);
            await sleep(12 - 3 * triggerEvent.payload.n);
            seen.push(triggerEvent.payload.n);
            tracker.leave(triggerEvent.meta.runId);
          }),
      )
        .subscribe(mainChannel)
        .subscribe(sideChannel);
    });

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      const channels = network.getChannels();
      const both = [channels.get(main), channels.get(side)].filter((c) => c !== undefined);
      yield* plane.publish(main, job.makeBound(meta('run-1'), { n: 0 }));
      yield* plane.publish(side, job.makeBound(meta('run-1'), { n: 1 }));
      yield* plane.publishToChannels(both, job.makeBound(meta('run-1'), { n: 2 }));
      yield* plane.publish(side, job.makeBound(meta('run-1'), { n: 3 }));
      // A duplicate of n: 2 would sit next to it in the run's ordered inbox, so it shows up within
      // the first four.
      yield* Effect.promise(() => until(() => seen.length >= 4));
    });

    await Effect.runPromise(program.pipe(Effect.scoped));

    expect(seen).toEqual([0, 1, 2, 3]);
    expect(tracker.maxFor('run-1')).toBe(1);
  });

  test('emits keep their order on network.start() with a slow, variable-latency tracer', async () => {
    const request = AgentNetworkEvent.of('request', S.Struct({ n: S.Number }));
    const reply = AgentNetworkEvent.of('reply', S.Struct({ n: S.Number }));
    // Earlier events take longer to trace: any out-of-band publish overtakes them.
    const delays: Record<string, number> = { 'done:1': 30, 'done:2': 20, 'request:3': 0 };
    const tracer: NetworkTracer = {
      onRunStart: async () => {},
      onRunEnd: async () => {},
      onEventPublish: async ({ name, payload }) => {
        await sleep(delays[`${name}:${(payload as { n: number }).n}`] ?? 0);
      },
      onAgentInvokeStart: async ({ trigger }) => noopRunTraceScope(trigger.meta),
      onAgentInvokeEnd: async () => {},
      flush: async () => {},
    };
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, registerAgent }) => {
        const out = createChannel('client');
        const work = createChannel('work');
        registerAgent(
          Agent.of('job-listener')
            .listensTo([job])
            .emits([done, request])
            .logic(async ({ emit, ask }) => {
              emit(done.make({ n: 1 }));
              emit(done.make({ n: 2 }));
              await ask(request.make({ n: 3 }), reply);
              emit(done.make({ n: 4 }));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(out)
          .publishTo(work);
        registerAgent(
          Agent.of('request-listener')
            .listensTo([request])
            .emits([reply], { reply: true })
            .logic(async ({ emit }) => emit(reply.make({ n: 0 }))),
        )
          .subscribe(work)
          .publishTo(work);
      },
      { networkTracer: tracer },
    );

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      const out = yield* plane.subscribe(client);
      yield* plane.publish(main, job.makeBound(meta('run-1'), { n: 0 }));
      const received: Envelope[] = [];
      for (let i = 0; i < 4; i++) received.push(yield* Queue.take(out));
      return received;
    });

    const received = await Effect.runPromise(program.pipe(Effect.scoped));

    expect(received.map((e) => `${e.name}:${(e.payload as { n: number }).n}`)).toEqual([
      'done:1',
      'done:2',
      'request:3',
      'done:4',
    ]);
  });

  test('a reply queued behind a full mailbox of the awaiting agent still arrives promptly', async () => {
    const request = AgentNetworkEvent.of('request', S.Struct({ n: S.Number }));
    const reply = AgentNetworkEvent.of('reply', S.Struct({ n: S.Number }));
    const seen: number[] = [];
    let waitedMs: number | undefined;
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      // X asks Y and waits; Y first floods X's mailbox with jobs (the run's outbox delivers
      // them in order), then replies. The reply must not wait for X's mailbox to drain.
      registerAgent(
        Agent.of('job-listener')
          .listensTo([job])
          .emits([request])
          .logic(async ({ triggerEvent, ask }) => {
            seen.push(triggerEvent.payload.n);
            if (triggerEvent.payload.n !== 0) return;
            const startedAt = Date.now();
            await ask(request.make({ n: 0 }), reply, { timeout: '3 seconds' });
            waitedMs = Date.now() - startedAt;
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
      registerAgent(
        Agent.of('request-listener')
          .listensTo([request])
          .emits([job])
          .emits([reply], { reply: true })
          .logic(async ({ emit }) => {
            for (let n = 1; n <= 5; n++) emit(job.make({ n }));
            emit(reply.make({ n: 0 }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    });

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped({ mailboxCapacity: 2 });
      yield* plane.publish(main, job.makeBound(meta('run-1'), { n: 0 }));
      yield* Effect.promise(() => until(() => seen.length >= 6));
    });

    await Effect.runPromise(program.pipe(Effect.scoped));

    expect(waitedMs).toBeDefined();
    // Well before the 3 s timeout a reply stuck behind the full mailbox would run into (with room
    // for a loaded CI machine).
    expect(waitedMs).toBeLessThan(2_000);
    // The jobs that overflowed X's mailbox were not lost, and kept their order.
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("agent fibers keep the network's Effect context when an outside caller publishes", async () => {
    const spans: string[] = [];
    const base = Effect.runSync(Effect.tracer);
    const recordingTracer = Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return base.span(options);
      },
    });
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('job-listener')
            .listensTo([job])
            .logic(async () => {}),
        ).subscribe(mainChannel);
      },
      { tracingLayer: Layer.succeed(Tracer.Tracer, recordingTracer) },
    );

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      // Published from a plain promise, outside the network's tracing layer.
      yield* Effect.promise(() =>
        Effect.runPromise(plane.publish(main, job.makeBound(meta('run-1'), { n: 1 }))),
      );
      yield* Effect.promise(() => until(() => spans.includes('agent.invoke')));
    });

    await Effect.runPromise(program.pipe(Effect.scoped));

    expect(spans).toEqual(expect.arrayContaining(['agent.listen', 'agent.invoke']));
  });

  test('a tracing layer that throws is logged; the agent goes on with its next event', async () => {
    const base = Effect.runSync(Effect.tracer);
    let broken = true;
    const flaky = Tracer.make({
      span: (options) => {
        if (options.name === 'agent.listen' && broken) {
          broken = false;
          throw new Error('exporter bug');
        }
        return base.span(options);
      },
    });
    const seen: number[] = [];
    const error = vi.fn();
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('job-listener')
            .listensTo([job])
            .logic(async ({ triggerEvent }) => {
              seen.push(triggerEvent.payload.n);
            }),
        ).subscribe(mainChannel);
      },
      { tracingLayer: Layer.succeed(Tracer.Tracer, flaky), logger: { warn: () => {}, error } },
    );

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      yield* plane.publish(main, job.makeBound(meta('run-1'), { n: 1 }));
      yield* plane.publish(main, job.makeBound(meta('run-1'), { n: 2 }));
      yield* Effect.promise(() => until(() => seen.length > 0));
    });
    await Effect.runPromise(program.pipe(Effect.scoped));

    expect(seen).toEqual([2]);
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/^\[m4trix\] agent .+ failed:$/),
      expect.stringContaining('exporter bug'),
    );
  });

  test('ended runs release their per-run state on a shared plane', async () => {
    const released = { activeRuns: 0, mailboxes: 0, outboxes: 0, pendingEvents: 0 };
    let goOn = (): void => {};
    const allBegun = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent, endsOn }) => {
      const out = createChannel('client');
      registerAgent(
        Agent.of('job-listener')
          .listensTo([job])
          .emits([done])
          .logic(async ({ triggerEvent, emit }) => {
            await allBegun;
            emit(done.make({ n: triggerEvent.payload.n }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(out);
      endsOn(done);
    });

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      for (let n = 0; n < 10; n++) {
        yield* plane.publish(main, job.makeBound(meta(`run-${n}`), { n }));
      }
      const during = inspectEventPlane(plane);
      goOn();
      yield* Effect.forEach(
        Array.from({ length: 10 }, (_, n) => `run-${n}`),
        (runId) => plane.awaitRunEnd(runId),
        { concurrency: 'unbounded' },
      );
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(inspectEventPlane(plane)).toMatchObject(released), 5_000),
      );
      return { during, after: inspectEventPlane(plane), outcome: plane.getRunOutcome('run-3') };
    });

    const { during, after, outcome } = await Effect.runPromise(program.pipe(Effect.scoped));

    expect(during.activeRuns).toBe(10);
    expect(after).toMatchObject(released);
    expect(after.rememberedRuns).toBe(10);
    // Recently ended runs are still known, so late events for them are dropped.
    expect(outcome?.status).toBe('completed');
  });
});

describe('.concurrency(n) across the planes of a network', () => {
  /** An agent capped at `limit` that holds each job for `ms` (or until its signal aborts). */
  function cappedAgent(limit: number, ms: number) {
    const tracker = inFlightTracker();
    const started: string[] = [];
    const agent = Agent.of('agent')
      .listensTo([job])
      .emits([done])
      .concurrency(limit)
      .logic(async ({ triggerEvent, emit, signal }) => {
        const { runId } = triggerEvent.meta;
        started.push(runId);
        tracker.enter(runId);
        await Promise.race([
          sleep(ms),
          new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
        ]);
        tracker.leave(runId);
        emit(done.make({ n: triggerEvent.payload.n }));
      })
      .produce();
    return { agent, tracker, started };
  }

  const networkOf = (agent: ReturnType<typeof cappedAgent>['agent']) =>
    AgentNetwork.setup(({ mainChannel, createChannel, registerAgent, endsOn, proxy }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(agent).subscribe(mainChannel).publishTo(client);
      endsOn(done);
    });

  const request = (runId: string, n: number, signal?: AbortSignal) => ({
    runId,
    request: new Request('http://test/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ n }),
      signal,
    }),
  });

  const lastName = async (stream: ExposedStream): Promise<string | undefined> => {
    let last: string | undefined;
    for await (const envelope of stream) last = envelope.name;
    return last;
  };

  test('requests on a default expose() (a plane each) share the cap', async () => {
    const { agent, tracker, started } = cappedAgent(2, 15);
    const api = networkOf(agent).expose(registerSSEStream({ triggerEvents: [job] }));

    const ends = await Promise.all(
      Array.from({ length: 10 }, (_, n) => api.createStream(request(`run-${n}`, n), lastName)),
    );

    expect(ends).toEqual(Array(10).fill('m4trix:run.completed'));
    expect(started).toHaveLength(10);
    expect(tracker.max).toBe(2);
  });

  test('started apps and exposed requests share it too', async () => {
    const { agent, tracker, started } = cappedAgent(2, 15);
    const network = networkOf(agent);
    const api = network.expose(registerSSEStream({ triggerEvents: [job] }));

    const program = Effect.gen(function* () {
      const planes = [(yield* network.startScoped()).plane, (yield* network.startScoped()).plane];
      const streams = Array.from({ length: 4 }, (_, n) =>
        api.createStream(request(`exposed-${n}`, n), lastName),
      );
      for (const [p, plane] of planes.entries()) {
        for (let n = 0; n < 3; n++) {
          yield* plane.publish(main, job.makeBound(meta(`plane-${p}-${n}`), { n }));
        }
      }
      yield* Effect.promise(() => Promise.all(streams));
      yield* Effect.promise(() => until(() => started.length >= 10));
    });
    await Effect.runPromise(program.pipe(Effect.scoped));

    expect(tracker.max).toBe(2);
  });

  test('two networks never share permits, not even for the same agent', async () => {
    const { agent, tracker } = cappedAgent(1, 60);
    const apis = [networkOf(agent), networkOf(agent)].map((network) =>
      network.expose(registerSSEStream({ triggerEvents: [job] })),
    );

    await Promise.all(
      apis.flatMap((api, a) =>
        [0, 1].map((n) => api.createStream(request(`run-${a}-${n}`, n), lastName)),
      ),
    );

    // One at a time in each network, both networks at once.
    expect(tracker.max).toBe(2);
  });

  test('a run that ended while waiting for a permit never invokes the agent and gives it back', async () => {
    const { agent, started } = cappedAgent(1, 60);
    const network = networkOf(agent);

    const program = Effect.gen(function* () {
      const { plane } = yield* network.startScoped();
      yield* plane.publish(main, job.makeBound(meta('holds'), { n: 0 }));
      yield* Effect.promise(() => until(() => started.length === 1));
      yield* plane.publish(main, job.makeBound(meta('waits'), { n: 1 }));
      yield* plane.endRun(meta('waits'), {
        status: 'cancelled',
        payload: { reason: 'client-abort' },
      });
      yield* plane.publish(main, job.makeBound(meta('next'), { n: 2 }));
      yield* plane.awaitRunEnd('next');
    });
    await Effect.runPromise(program.pipe(Effect.scoped));

    expect(started).toEqual(['holds', 'next']);
  });

  test('a plane closed while its invocations wait (or run) leaves no waiter and no permit behind', async () => {
    const { agent, tracker, started } = cappedAgent(1, 5_000);
    const network = networkOf(agent);
    const api = network.expose(registerSSEStream({ triggerEvents: [job], reconnectWindow: 0 }));
    const holds = new AbortController();
    const waits = new AbortController();

    const holding = api.createStream(request('holds', 0, holds.signal), lastName);
    await until(() => started.length === 1);
    const waiting = api.createStream(request('waits', 1, waits.signal), lastName);
    await sleep(20);
    waits.abort();
    await waiting;
    holds.abort();
    await holding;
    // The only permit is free again, and nobody is in line before the next request.
    const last = new AbortController();
    const next = api.createStream(request('next', 2, last.signal), lastName);
    await until(() => started.length === 2);
    last.abort();
    await next;

    expect(started).toEqual(['holds', 'next']);
    expect(tracker.max).toBe(1);
  });
});

describe('event plane concurrency types', () => {
  test('.concurrency() keeps the builder type and takes a number', () => {
    const builder = Agent.of('agent').listensTo([job]).emits([done]);
    expectTypeOf(builder.concurrency(4)).toEqualTypeOf(builder);
    expectTypeOf(builder.concurrency).parameters.toEqualTypeOf<[limit: number]>();
  });

  test('.concurrency() rejects anything but a positive integer or Infinity', () => {
    const builder = Agent.of('agent');
    expect(() => builder.concurrency(0)).toThrow(/positive integer/);
    expect(() => builder.concurrency(1.5)).toThrow(/positive integer/);
    expect(() => builder.concurrency(Number.NaN)).toThrow(/positive integer/);
    expect(builder.concurrency(Infinity)).toBeInstanceOf(AgentBuilder);
  });

  test('transient flag on event definitions defaults to false', () => {
    expect(job.transient).toBe(false);
    expect(tick.transient).toBe(true);
    expectTypeOf(tick.transient).toEqualTypeOf<boolean>();
    expectTypeOf(tick).toEqualTypeOf<
      AgentNetworkEventDef<'tick', S.Struct<{ readonly n: typeof S.Number }>>
    >();
    expectTypeOf<Parameters<typeof AgentNetworkEvent.of>[2]>().toEqualTypeOf<
      { transient?: boolean } | undefined
    >();
  });
});
