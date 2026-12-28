import { Effect, Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { ConfiguredChannel } from './channel.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { RunMeta } from './envelope.js';
import { createInMemoryTransport } from './event-transport.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { isRunEndEnvelope } from './run-lifecycle.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * Runs that nobody ends, of agents that hand out work in every way there is, waiting for it or not,
 * with a store, a transport and a tracer that take their time, and publishers from outside. A run is
 * complete as soon as nothing is left to do: so all of it was done before, and nothing comes after.
 */

type Job = {
  readonly id: string;
  readonly pause: number;
  readonly parts: ReadonlyArray<{ readonly how: How; readonly job: Job }>;
  readonly fails: boolean;
};
/** How a job hands out a part: with an emit, an `ask` or a run, waiting for it or not. */
const WAYS = ['emit', 'emit', 'ask', 'ask-later', 'run', 'start', 'start-later'] as const;
type How = (typeof WAYS)[number];

const Work = AgentNetworkEvent.of('work', S.Struct({ job: S.Unknown }));
const Asked = AgentNetworkEvent.of('asked', S.Struct({ job: S.Unknown }));
const Handed = AgentNetworkEvent.of('handed', S.Struct({ job: S.Unknown }));
const Answered = AgentNetworkEvent.of('answered', S.Struct({ id: S.String }));
const Progress = AgentNetworkEvent.of('progress', S.Struct({ id: S.String }), { transient: true });

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const LEVELS = 3;
const drawJob = (random: Random, id: string, level = 0): Job => ({
  id,
  pause: random.upTo(3),
  fails: random.chance(0.1),
  parts: Array.from({ length: level === LEVELS ? 0 : random.upTo(2) }, (_, i) => {
    const how = random.oneOf(WAYS);
    // The answer ends such a run, whatever else is left to do in it.
    return { how, job: drawJob(random, `${id}.${i}`, how === 'run' ? LEVELS : level + 1) };
  }),
});
const simple = (id: string): Job => ({ id, pause: 0, parts: [], fails: false });

/**
 * In the order it happened: a job was given to a run, or done; an event of a run was stored, or its
 * end.
 */
type Entry = {
  readonly what: 'given' | 'done' | 'stored' | 'ended';
  readonly runId: string;
  readonly id: string;
};

function createNetwork(random: Random) {
  const log: Entry[] = [];
  /** Takes some time, now and then. */
  const dawdle = async (): Promise<void> => {
    if (random.chance(0.4)) await sleep(random.upTo(3));
    else if (random.chance(0.5)) await new Promise((resolve) => setImmediate(resolve));
  };
  const inner = createInMemoryNetworkStore();
  const store: AgentNetworkStore = {
    ...inner,
    append: async (key, event) => {
      await dawdle();
      await inner.append(key, event);
      const { runId } = event.meta;
      const { reason } = event.payload as { reason?: string };
      if (isRunEndEnvelope(event)) log.push({ what: 'ended', runId, id: String(reason) });
      else log.push({ what: 'stored', runId, id: event.name });
    },
  };
  const worker = Agent.of('worker')
    .listensTo([Work, Asked, Handed])
    .emits([Work, Asked, Handed, Answered, Progress])
    .parallel(100)
    .logic(async ({ triggerEvent, emit, ask, run, start }) => {
      const { runId } = triggerEvent.meta;
      const { id, pause, parts, fails } = triggerEvent.payload.job as Job;
      await sleep(pause);
      for (const { how, job } of parts) {
        log.push({ what: 'given', runId, id: job.id });
        if (how === 'emit') emit(Work.make({ job }));
        if (how === 'ask') await ask(Asked.make({ job }), Answered).catch(() => {});
        if (how === 'ask-later') {
          const answer = ask(Asked.make({ job }), Answered).catch(() => {});
          // What it does with the answer is to be done as well, although it waits for neither.
          void answer.then(() => {
            const next = simple(`${job.id}, then`);
            log.push({ what: 'given', runId, id: next.id });
            emit(Work.make({ job: next }));
          });
        }
        if (how === 'run') {
          const options = { until: Answered, idleTimeout: 5 };
          await run(Handed.make({ job }), options).catch(() => {});
        }
        if (how === 'start') await start(Handed.make({ job }));
        if (how === 'start-later') void start(Handed.make({ job }));
        emit(Progress.make({ id }));
      }
      log.push({ what: 'done', runId, id });
      if (fails) throw new Error('failed on purpose');
      if (triggerEvent.name !== 'work') emit(Answered.make({ id }));
    });
  const told = Agent.of('told')
    .listensTo([ChildRunEnded])
    .emits([Work])
    .logic(async ({ triggerEvent, emit }) => {
      const job = simple(`after ${triggerEvent.payload.runId}`);
      log.push({ what: 'given', runId: triggerEvent.meta.runId, id: job.id });
      emit(Work.make({ job }));
    });
  const memory = createInMemoryTransport();
  let main: ConfiguredChannel | undefined;
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      main = mainChannel.proxy(proxy.sse());
      registerAgent(worker).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(told).subscribe(mainChannel).publishTo(mainChannel);
    },
    {
      store,
      onAgentError: 'continue',
      logger: { warn: () => {} },
      transport: {
        ...memory,
        publish: (channels, envelope) =>
          Effect.andThen(Effect.promise(dawdle), memory.publish(channels, envelope)),
      },
      networkTracer: {
        ...noopNetworkTracer,
        onRunStart: dawdle,
        onEventPublish: dawdle,
        onAgentInvokeStart: async (invocation) => {
          await dawdle();
          return noopNetworkTracer.onAgentInvokeStart(invocation);
        },
        onAgentInvokeEnd: dawdle,
      },
    },
  );
  return { network, log, main: main as ConfiguredChannel };
}

const SEEDS = [1, 2, 3, 5, 8, 13, 21, 34];
const RUNS = 25;

describe('random runs that nobody ends', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  test.each(SEEDS)('are complete once all is done, and not before (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const { network, log, main } = createNetwork(random);
    const app = await network.start({ capacity: random.oneOf([1, 2, 16]) });
    const { plane } = app;
    const api = app.expose(registerSSEStream());
    let taken = 0;

    /** Publishes jobs into the run now and then, while it goes on and after. */
    const publishInto = async (own: Random, meta: RunMeta): Promise<void> => {
      const { runId } = meta;
      for (let i = own.upTo(4); i > 0; i--) {
        await sleep(own.upTo(8));
        const job = drawJob(own, `${runId}, outside ${i}`, LEVELS - 1);
        if (own.chance(0.7)) {
          const isTaken = await api.publish(Work.make({ job }), { meta });
          if (isTaken) {
            taken++;
            log.push({ what: 'given', runId, id: job.id });
          }
          continue;
        }
        const request = Asked.makeBound({ ...meta, correlationId: job.id }, { job });
        const answer = plane.publishAndAwait(
          [main],
          request,
          ({ name, meta: { correlationId } }) => name === 'answered' && correlationId === job.id,
          { timeout: 100 },
        );
        const isAnswered = await Effect.runPromise(answer).then(
          () => true,
          () => false,
        );
        if (!isAnswered) continue;
        // Who waited for the answer is in time with what follows from it.
        const next = simple(`${job.id}, then`);
        expect(await api.publish(Work.make({ job: next }), { meta })).toBe(true);
        log.push({ what: 'given', runId, id: next.id });
      }
    };

    /** One run, begun in one of the ways there are. */
    const oneRun = async (own: Random, runId: string): Promise<void> => {
      await sleep(own.upTo(30));
      const meta = { runId, contextId: 'c' };
      const job = drawJob(own, runId);
      const begin = Work.make({ job });
      log.push({ what: 'given', runId, id: job.id });
      const how = own.oneOf(['start', 'publish', 'request']);
      if (how === 'start') void app.start(begin, meta);
      if (how === 'publish') void api.publish(begin, { meta });
      if (how === 'request') {
        const slow = app.expose(
          registerSSEStream({
            onRequest: async ({ emitStartEvent }) => {
              emitStartEvent({ event: begin, ...meta });
              await sleep(own.upTo(20));
              const more = simple(`${runId}, more`);
              // However little there was to do meanwhile.
              expect(await api.publish(Work.make({ job: more }), { meta })).toBe(true);
              log.push({ what: 'given', runId, id: more.id });
            },
          }),
        );
        void slow.createStream({ request: new Request('http://test/') }, async (stream) => {
          for await (const _event of stream) await sleep(own.upTo(2));
        });
      }
      await vi.waitFor(() => expect(network.getRunRegistry().isUsed(runId)).toBe(true));
      await publishInto(own, meta);
    };
    await Promise.all(
      Array.from({ length: RUNS }, (_, i) => oneRun(randomFrom(seed * 1_000 + i), `run-${i}`)),
    );
    await vi.waitFor(() => expect(inspectEventPlane(plane).activeRuns).toBe(0), 10_000);
    await sleep(5);

    const at = (what: Entry['what'], is: Partial<Entry>): number[] =>
      log.flatMap((entry, i) =>
        entry.what === what &&
        (is.id ?? entry.id) === entry.id &&
        (is.runId ?? entry.runId) === entry.runId
          ? [i]
          : [],
      );
    for (const runId of new Set(log.map((entry) => entry.runId))) {
      const ends = at('ended', { runId });
      expect(ends, runId).toHaveLength(1);
      const [end = 0] = ends;
      expect(Math.max(...at('stored', { runId })), runId).toBeLessThan(end);
    }
    // What was given to a run was done before its end, by it or by one it began.
    for (const { runId, id } of log.filter(({ what }) => what === 'given')) {
      const done = at('done', { id });
      expect(done, id).toHaveLength(1);
      expect(done[0], id).toBeLessThan(at('ended', { runId })[0] as number);
    }
    for (let i = 0; i < RUNS; i++) {
      expect(at('ended', { runId: `run-${i}`, id: 'settled' })).toHaveLength(1);
    }
    expect(taken).toBeGreaterThan(0);
    const late = Work.make({ job: simple('late') });
    expect(await api.publish(late, { meta: { runId: 'run-0', contextId: 'c' } })).toBe(false);
    expect(inspectEventPlane(plane)).toMatchObject({
      activeRuns: 0,
      mailboxes: 0,
      outboxes: 0,
      pendingEvents: 0,
      childRuns: 0,
    });
    expect(unhandled).toEqual([]);
    await app.stop();
  });
});
