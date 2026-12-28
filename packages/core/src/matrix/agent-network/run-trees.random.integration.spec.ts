import { Effect, Fiber, Schema as S } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { Tool } from '../tool.js';
import { ToolTimeoutError } from '../tool-errors.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName } from './channel.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { NetworkStoppedError } from './run-errors.js';
import {
  type ChildEndedPayload,
  type ChildStartedPayload,
  isRunEndEnvelope,
  RunLifecycleEvent,
} from './run-lifecycle.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * Runs that begin runs, three levels deep, with everything that may end one at any time: an answer,
 * an agent that fails, one that waits for ever, `complete()`, a budget, a cancel from outside of any
 * run of the tree, a stop. Some are begun by tools that time out, fail and are tried again, or are
 * cut short by who called them. Some begin with a request, and some have readers that never read.
 * Whatever happens, each run ends exactly once, after those begun in it and before the one it was
 * begun in, nothing of the tree is left behind, and at no moment do more invocations go on than
 * `.concurrency(n)` allows.
 */

/** What an agent does in a run, and what those do that it begins. */
type Plan = {
  readonly pause: number;
  readonly tokens: number;
  readonly children: ReadonlyArray<
    Plan & {
      /** `quick` and `patient` are tools: one with a timeout that is often too short. */
      readonly how: 'run' | 'start' | 'abandon' | 'quick' | 'patient';
      /** How many attempts of the tool fail once they have their answer. */
      readonly failures: number;
      /** When who called the tool aborts the call. */
      readonly cutAfter: number | undefined;
    }
  >;
  /** Begins its children all at once. */
  readonly isParallel: boolean;
  readonly end: 'answer' | 'throw' | 'complete' | 'wait';
};
const Grow = AgentNetworkEvent.of('grow', S.Struct({ plan: S.Unknown }));
const Grown = AgentNetworkEvent.of('grown', S.Struct({}));
const Noted = AgentNetworkEvent.of('noted', S.Struct({}));

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const drawPlan = (random: Random, level = 0): Plan => ({
  pause: random.upTo(4),
  tokens: random.upTo(3),
  children:
    level === 2
      ? []
      : Array.from({ length: random.upTo(3) }, () => ({
          ...drawPlan(random, level + 1),
          how: random.oneOf(['run', 'run', 'start', 'abandon', 'quick', 'quick', 'patient']),
          failures: random.oneOf([0, 0, 1, 2]),
          cutAfter: random.chance(0.2) ? random.upTo(6) : undefined,
        })),
  isParallel: random.chance(0.5),
  end: random.oneOf(['answer', 'answer', 'answer', 'throw', 'complete', 'wait']),
});

const CAP = 3;

/** Works for some time, or until `stopped` aborts. */
type AtWork = (millis: number, stopped?: AbortSignal) => Promise<void>;

/** A network whose store answers when it likes, and notes what it stored of all runs, in order. */
function createNetwork(random: Random) {
  const inner = createInMemoryNetworkStore();
  const stored: StoredEvent[] = [];
  const store: AgentNetworkStore = {
    ...inner,
    append: async (key, event) => {
      if (random.chance(0.3)) await sleep(random.upTo(3));
      await inner.append(key, event);
      stored.push(event);
    },
  };
  /**
   * Invocations that do anything but wait for runs, as they see it themselves. Each counts once,
   * however many of its tools are at work, and not at all once its run is over.
   */
  const work = { now: 0, peak: 0 };
  /** How the calls of tools work for their invocation, by the id of the call. */
  const desks = new Map<string, { readonly atWork: AtWork; failures: number }>();
  const growing = (name: 'quick' | 'patient') =>
    Tool.of({ name, description: 'Grows a tree in a run of its own' })
      .input(S.Struct({ plan: S.Unknown }))
      .output(S.String)
      .emits([Grow])
      .retry({ times: 1 });
  const grow: Parameters<ReturnType<typeof growing>['define']>[0] = async (call) => {
    const desk = desks.get(call.toolCallId);
    if (!desk) throw new Error('an attempt after the end of the call');
    await desk.atWork(1, call.signal);
    const plan = call.input.plan as Plan;
    // Now and then it waits for two at once.
    const runs = Array.from({ length: plan.isParallel ? 2 : 1 }, () =>
      call.run(Grow.make({ plan }), { until: Grown }),
    );
    await Promise.all(runs);
    await desk.atWork(1, call.signal);
    if (desk.failures-- > 0) throw new Error('not yet');
    return 'grown';
  };
  const quick = growing('quick').timeout(6).define(grow);
  const patient = growing('patient').timeout(2_000).define(grow);
  /** Called with the run of an agent that waits for ever: only an end from outside helps. */
  let onStuck = (_runId: string): void => {};
  const node = Agent.of('node')
    .listensTo([Grow])
    .emits([Grow, Grown])
    .tools(quick, patient)
    .concurrency(CAP)
    .logic(async ({ triggerEvent, run, start, tools, emit, complete, reportUsage, signal }) => {
      const plan = triggerEvent.payload.plan as Plan;
      const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve());
      });
      let busy = 0;
      const atWork: AtWork = async (millis, stopped = signal) => {
        if (stopped.aborted) return;
        let isAtWork = true;
        if (busy++ === 0) work.peak = Math.max(work.peak, ++work.now);
        const stop = (): void => {
          if (isAtWork && --busy === 0) work.now--;
          isAtWork = false;
        };
        stopped.addEventListener('abort', stop);
        await sleep(millis);
        stop();
      };
      await atWork(plan.pause);
      reportUsage({ inputTokens: plan.tokens });
      const cuts = new Set<AbortController>();
      const begin = async (child: Plan['children'][number]): Promise<void> => {
        const event = Grow.make({ plan: child });
        if (child.how === 'start') await start(event, { until: Grown });
        else if (child.how === 'abandon') void run(event, { until: Grown });
        else if (child.how === 'run') await run(event, { until: Grown });
        else {
          const toolCallId = crypto.randomUUID();
          desks.set(toolCallId, { atWork, failures: child.failures });
          const cut = new AbortController();
          cuts.add(cut);
          if (child.cutAfter !== undefined) setTimeout(() => cut.abort(), child.cutAfter);
          await tools
            .get(child.how === 'quick' ? quick : patient)
            .execute({ plan: child }, { toolCallId, signal: cut.signal })
            .catch((error) => {
              if (error instanceof ToolTimeoutError) timeouts++;
            });
          desks.delete(toolCallId);
          // It has its place again, also after a failure; unless a run is waited for besides.
          if (!plan.isParallel && plan.children.every(({ how }) => how !== 'abandon')) {
            await atWork(1);
          }
        }
      };
      // An agent that fails takes the calls with it that it made at once.
      const cutAll = (error: unknown): never => {
        for (const cut of cuts) cut.abort();
        throw error;
      };
      if (plan.isParallel) await Promise.all(plan.children.map(begin)).catch(cutAll);
      else for (const child of plan.children) await begin(child);
      // Its place is its own again only once it waits for none of them.
      if (plan.children.every(({ how }) => how !== 'abandon')) await atWork(1);
      if (plan.end === 'throw') throw new Error('failed on purpose');
      if (plan.end === 'complete') complete();
      if (plan.end === 'answer') emit(Grown.make({}));
      if (plan.end === 'wait') {
        onStuck(triggerEvent.meta.runId);
        await aborted;
      }
    });
  const listener = Agent.of('listener')
    .listensTo([ChildRunEnded])
    .emits([Noted])
    .parallel(2)
    .logic(async ({ emit }) => emit(Noted.make({})));
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      registerAgent(node).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(listener).subscribe(mainChannel).publishTo(mainChannel);
    },
    { store, wiring: { ignore: ['unconsumed-event'] }, logger: { warn: () => {} } },
  );
  return {
    network,
    stored,
    work,
    whenStuck: (listener: typeof onStuck) => {
      onStuck = listener;
    },
  };
}

const runIdOf = (event: Envelope): string => event.meta.runId;

/** What has to be true of all events of one tree, or of several, in the order they came. */
function expectTrees(events: readonly Envelope[]): { readonly childRuns: number } {
  const at = new Map(events.map((event, i) => [event, i]));
  const byRun = new Map<string, Envelope[]>();
  for (const event of events) {
    byRun.set(runIdOf(event), [...(byRun.get(runIdOf(event)) ?? []), event]);
  }
  let childRuns = 0;
  for (const [runId, own] of byRun) {
    const ends = own.filter(isRunEndEnvelope);
    expect(ends, runId).toHaveLength(1);
    expect(own.at(-1), runId).toBe(ends[0]);

    const { parentRunId } = own[0]?.meta ?? {};
    expect(new Set(own.map(({ meta }) => meta.parentRunId)), runId).toEqual(new Set([parentRunId]));
    if (parentRunId === undefined) continue;
    childRuns++;
    // The parent says once that it began, before, and once that it is over, after.
    const said = (name: string) =>
      (byRun.get(parentRunId) ?? []).filter(
        (event) => event.name === name && (event.payload as ChildStartedPayload).runId === runId,
      );
    const [started, ended] = [
      said(RunLifecycleEvent.childStarted),
      said(RunLifecycleEvent.childEnded),
    ];
    expect([started.length, ended.length], runId).toEqual([1, 1]);
    const placeOf = (event: Envelope | undefined) => at.get(event as Envelope) as number;
    expect(placeOf(started[0]), runId).toBeLessThan(placeOf(own[0]));
    expect(placeOf(ended[0]), runId).toBeGreaterThan(placeOf(own.at(-1)));
    const { status, usage, error, result } = ended[0]?.payload as ChildEndedPayload;
    expect(`m4trix:run.${status}`, runId).toBe(ends[0]?.name);
    expect({ usage, error }, runId).toEqual({
      usage: ends[0]?.payload.usage,
      error: (ends[0]?.payload as { error?: unknown }).error,
    });
    if (result) expect(own.map(({ meta }) => meta.eventId)).toContain(result.meta.eventId);
  }
  return { childRuns };
}

/** Tool calls that timed out, in all networks. */
let timeouts = 0;

const SEEDS = [1, 2, 3, 5, 8, 13, 21, 34];
const TREES = 30;

describe('random trees of runs', () => {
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
  afterAll(() => {
    // Else the tools had it too easy.
    expect(timeouts).toBeGreaterThan(SEEDS.length);
  });

  test.each(SEEDS)('end from the bottom up, stopped in the middle (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const { network, stored, work, whenStuck } = createNetwork(random);
    const app = await network.start({ capacity: random.oneOf([1, 2, 16]) });
    whenStuck((runId) => void sleep(random.upTo(5)).then(() => app.cancel(runId)));
    const api = app.expose(
      registerSSEStream({ triggerEvents: [Grow], children: true, reconnectWindow: 0 }),
    );
    /** Reads the channel of them all, or would. */
    const reader = Effect.runFork(
      Effect.scoped(Effect.andThen(app.plane.subscribe(ChannelName('main')), Effect.never)),
    );
    let ended = 0;
    let halfway = (): void => {};
    const middle = new Promise<void>((resolve) => {
      halfway = resolve;
    });

    /** One tree: started, followed, perhaps cancelled at some level. */
    const tree = async (own: Random, runId: string): Promise<void> => {
      await sleep(own.upTo(40));
      const [plan, cancelAt] = [drawPlan(own), own.chance(0.4) ? own.upTo(12) : undefined];
      const events: Envelope[] = [];
      const follow = async (stream: AsyncIterable<Envelope>): Promise<void> => {
        for await (const event of stream) {
          events.push(event);
          if (events.length === cancelAt) void app.cancel(runIdOf(event));
        }
      };
      let isRead = true;
      if (own.chance(0.3)) {
        isRead = own.chance(0.7);
        const request = new Request('http://test/', {
          method: 'POST',
          body: JSON.stringify({ plan }),
          headers: { 'content-type': 'application/json' },
        });
        await api.createStream({ runId, request }, async (stream) => {
          if (isRead) return follow(stream);
          await Effect.runPromise(app.plane.awaitRunEnd(runId));
        });
      } else {
        const run = await app.start(Grow.make({ plan }), {
          runId,
          until: Grown,
          maxTokens: own.oneOf([4, 1_000, 1_000]),
        });
        const unread = run.events({ children: true })[Symbol.asyncIterator]();
        if (own.chance(0.5)) await unread.next();
        await follow(run.events({ children: true }));
      }
      const begun = stored.filter(({ name }) => name === RunLifecycleEvent.childStarted);
      if (++ended === TREES || (ended >= TREES / 2 && begun.length > TREES)) halfway();
      if (!isRead) return;
      // Read as one stream, it is a tree too.
      expect(events.at(-1)?.meta.runId).toBe(runId);
      expect(isRunEndEnvelope(events.at(-1) as Envelope)).toBe(true);
      expectTrees(events);
    };
    const trees = Array.from({ length: TREES }, (_, i) =>
      tree(randomFrom(seed * 1_000 + i), `tree-${i}`).then(
        () => 'ended',
        (error: unknown) => {
          if (!(error instanceof NetworkStoppedError)) throw error;
          return 'refused';
        },
      ),
    );
    await middle;
    await app.stop({ drain: random.oneOf([0, 20, 60]) });
    const inTheEnd = stored.length;
    const outcomes = await Promise.all(trees);
    await Effect.runPromise(Fiber.interrupt(reader));

    expect(outcomes).toContain('ended');
    // Nothing follows the end of the last one.
    await sleep(5);
    expect(stored).toHaveLength(inTheEnd);
    const { childRuns } = expectTrees(stored);
    expect(childRuns).toBeGreaterThan(TREES / 2);
    expect(work.now).toBe(0);
    expect(work.peak).toBe(CAP);
    expect(network.getRunRegistry().size()).toBe(0);
    expect(inspectEventPlane(app.plane)).toMatchObject({
      activeRuns: 0,
      mailboxes: 0,
      outboxes: 0,
      pendingEvents: 0,
      childRuns: 0,
    });
    expect(unhandled).toEqual([]);
  });
});
