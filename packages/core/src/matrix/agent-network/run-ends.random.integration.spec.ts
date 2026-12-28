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
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import { drawFinish, FINISHES, type Finish, withLastWords } from './last-words.spec-helper.js';
import { inspectEventPlane, inspectRun } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { isRunEndEnvelope } from './run-lifecycle.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * Runs that nobody ends, of agents that hand out work in every way there is, waiting for it or not,
 * with a store, a transport and a tracer that take their time, and publishers from outside. A run is
 * complete as soon as nothing is left to do: so all of it was done before, and nothing comes after.
 *
 * And the same runs when somebody cancels them, whatever their agents still have to say.
 */

type Job = {
  readonly id: string;
  readonly pause: number;
  readonly parts: ReadonlyArray<{ readonly how: How; readonly job: Job }>;
  readonly fails: boolean;
  /** What its agent does once the run is cancelled. */
  readonly finish: Finish;
};
/** How a job hands out a part: with an emit, an `ask` or a run, waiting for it or not. */
const WAYS = ['emit', 'emit', 'ask', 'ask-later', 'run', 'start', 'start-later'] as const;
type How = (typeof WAYS)[number];

const Work = AgentNetworkEvent.of('work', S.Struct({ job: S.Unknown }));
const Asked = AgentNetworkEvent.of('asked', S.Struct({ job: S.Unknown }));
const Handed = AgentNetworkEvent.of('handed', S.Struct({ job: S.Unknown }));
const Answered = AgentNetworkEvent.of('answered', S.Struct({ id: S.String }));
const Farewell = AgentNetworkEvent.of('farewell', S.Struct({ text: S.String }));
const Progress = AgentNetworkEvent.of('progress', S.Struct({ id: S.String }), { transient: true });

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const LEVELS = 3;
const drawJob = (random: Random, id: string, level = 0): Job => ({
  id,
  pause: random.upTo(3),
  fails: random.chance(0.1),
  finish: drawFinish(random),
  parts: Array.from({ length: level === LEVELS ? 0 : random.upTo(2) }, (_, i) => {
    const how = random.oneOf(WAYS);
    // The answer ends such a run, whatever else is left to do in it.
    return { how, job: drawJob(random, `${id}.${i}`, how === 'run' ? LEVELS : level + 1) };
  }),
});
const simple = (id: string): Job => ({ id, pause: 0, parts: [], fails: false, finish: 'at once' });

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
  /** What agents said after the end of their run, and whether that was in time. */
  const farewells: Array<{ text: string; runId: string; finish: Finish; isInTime: boolean }> = [];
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
      const { text } = event.payload as { text?: string };
      if (isRunEndEnvelope(event)) log.push({ what: 'ended', runId, id: String(reason) });
      else log.push({ what: 'stored', runId, id: text ?? event.name });
    },
  };
  const worker = Agent.of('worker')
    .listensTo([Work, Asked, Handed])
    .emits([Work, Asked, Handed, Answered, Farewell, Progress])
    .parallel(100)
    .logic(async ({ triggerEvent, emit, ask, run, start, signal }) => {
      const { runId } = triggerEvent.meta;
      const { id, pause, parts, fails, finish } = triggerEvent.payload.job as Job;
      const leave = withLastWords(signal, finish, (said, isInTime) => {
        const text = `${id} ${said}`;
        farewells.push({ text, runId, finish, isInTime });
        emit(Farewell.make({ text }));
      });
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
        // It rejects in a run that was cancelled, as `ask` and `run` do.
        if (how === 'start') await start(Handed.make({ job })).catch(() => {});
        if (how === 'start-later') void start(Handed.make({ job }));
        emit(Progress.make({ id }));
      }
      log.push({ what: 'done', runId, id });
      if (!fails && triggerEvent.name !== 'work') emit(Answered.make({ id }));
      await leave();
      if (fails) throw new Error('failed on purpose');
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
  return { network, log, farewells, main: main as ConfiguredChannel };
}

const SEEDS = [1, 2, 3, 5, 8, 13, 21, 34];
/** Many timers and many runs: on a busy machine that takes a while. */
const SLOW = { timeout: 20_000 };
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
    vi.useRealTimers();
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
      await vi.waitFor(() => expect(inspectRun(plane, runId)?.startId).toBeDefined());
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

  const finishes = new Set<Finish>();
  test.each(SEEDS)(
    'and are cancelled end once, after the last words (seed %i)',
    SLOW,
    async (seed) => {
      vi.useFakeTimers({ toFake: [...FAKED] });
      const random = randomFrom(seed);
      const { network, log, farewells } = createNetwork(random);
      const app = await network.start({ capacity: random.oneOf([1, 2, 16]) });
      /** How long who cancelled a run waited for that. */
      const waits: number[] = [];
      const cut = new Set<string>();
      const oneRun = async (own: Random, runId: string): Promise<void> => {
        await sleep(own.upTo(30));
        const run = await app.start(Work.make({ job: drawJob(own, runId) }), {
          runId,
          contextId: 'c',
          whenBusy: 'parallel',
        });
        const names: string[] = [];
        const reading = (async () => {
          for await (const { name } of run.events()) names.push(name);
        })();
        await sleep(own.upTo(12));
        const askedAt = Date.now();
        const isCancelled = await run.cancel();
        waits.push(Date.now() - askedAt);
        if (isCancelled) cut.add(runId);
        const { status } = await run.outcome();
        await reading;
        expect(names.filter((name) => name.startsWith('m4trix:run.'))).toEqual([
          `m4trix:run.${status}`,
        ]);
        expect(names.at(-1)).toBe(`m4trix:run.${status}`);
        expect(status === 'cancelled', runId).toBe(isCancelled);
      };
      const runs = Array.from({ length: RUNS }, (_, i) =>
        oneRun(randomFrom(seed * 1_000 + i), `run-${i}`),
      );
      // By then all are asked to stop. What takes longer than that takes seconds.
      await letTimePass(sleep(100));
      await letTimePass(Promise.all(runs), 10);
      // Time for those who went on after the limit.
      await letTimePass(sleep(6_000), 10);

      expect(cut.size).toBeGreaterThan(RUNS / 4);
      // Five seconds for last words, and a moment for a store that takes its time.
      expect(Math.max(...waits)).toBeLessThan(5_500);
      for (const runId of new Set(log.map((entry) => entry.runId))) {
        const own = log.filter((entry) => entry.runId === runId && entry.what !== 'given');
        const stored = own.filter(({ what }) => what === 'stored' || what === 'ended');
        expect(
          stored.map(({ what }) => what).filter((what) => what === 'ended'),
          runId,
        ).toEqual(['ended']);
        expect(stored.at(-1)?.what, runId).toBe('ended');
        const said = farewells.filter((farewell) => farewell.runId === runId);
        const inTime = said.filter(({ isInTime }) => isInTime).map(({ text }) => text);
        const kept = stored
          .map(({ id }) => id)
          .filter((id) => said.some(({ text }) => text === id));
        // Those begun in others are cancelled with them.
        const isCancelled = ['requested', 'parent-ended'].includes(stored.at(-1)?.id ?? '');
        expect(kept.sort(), runId).toEqual(isCancelled ? inTime.sort() : []);
      }
      for (const { finish } of farewells) finishes.add(finish);
      expect(inspectEventPlane(app.plane)).toMatchObject({
        activeRuns: 0,
        mailboxes: 0,
        outboxes: 0,
        pendingEvents: 0,
        childRuns: 0,
      });
      expect(unhandled).toEqual([]);
      await letTimePass(app.stop(), 10);
    },
  );

  test('whose agents had each kind of last words', () => {
    expect([...finishes, 'silent'].sort()).toEqual([...FINISHES].sort());
  });
});
