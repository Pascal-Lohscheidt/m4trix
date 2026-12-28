import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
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
 * run of the tree, a stop. Whatever happens, each run ends exactly once, after those begun in it and
 * before the one it was begun in, and nothing of the tree is left behind.
 */

/** What an agent does in a run, and what those do that it begins. */
type Plan = {
  readonly pause: number;
  readonly tokens: number;
  readonly children: ReadonlyArray<Plan & { readonly how: 'run' | 'start' | 'abandon' }>;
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
          how: random.oneOf(['run', 'run', 'start', 'abandon']),
        })),
  isParallel: random.chance(0.5),
  end: random.oneOf(['answer', 'answer', 'answer', 'throw', 'complete', 'wait']),
});

const CAP = 3;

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
  /** Agents at work: neither those that wait for a run, nor those told to stop. */
  const work = { now: 0, peak: 0 };
  /** Called with the run of an agent that waits for ever: only an end from outside helps. */
  let onStuck = (_runId: string): void => {};
  const node = Agent.of('node')
    .listensTo([Grow])
    .emits([Grow, Grown])
    .concurrency(CAP)
    .logic(async ({ triggerEvent, run, start, emit, complete, reportUsage, signal }) => {
      const plan = triggerEvent.payload.plan as Plan;
      const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve());
      });
      const atWork = async (millis: number): Promise<void> => {
        if (signal.aborted) return;
        let isAtWork = true;
        const stop = (): void => {
          if (isAtWork) work.now--;
          isAtWork = false;
        };
        work.peak = Math.max(work.peak, ++work.now);
        signal.addEventListener('abort', stop);
        await sleep(millis);
        stop();
      };
      await atWork(plan.pause);
      reportUsage({ inputTokens: plan.tokens });
      const begin = async ({ how, ...child }: Plan['children'][number]): Promise<void> => {
        const event = Grow.make({ plan: child });
        if (how === 'start') await start(event, { until: Grown });
        else if (how === 'abandon') void run(event, { until: Grown });
        else await run(event, { until: Grown });
      };
      if (plan.isParallel) await Promise.all(plan.children.map(begin));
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
    ({ mainChannel, registerAgent }) => {
      registerAgent(node).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(listener).subscribe(mainChannel).publishTo(mainChannel);
    },
    { store, wiring: { ignore: ['unconsumed-event'] } },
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

  test.each(SEEDS)('end from the bottom up, stopped in the middle (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const { network, stored, work, whenStuck } = createNetwork(random);
    const app = await network.start({ capacity: random.oneOf([1, 2, 16]) });
    whenStuck((runId) => void sleep(random.upTo(5)).then(() => app.cancel(runId)));
    let ended = 0;
    let halfway = (): void => {};
    const middle = new Promise<void>((resolve) => {
      halfway = resolve;
    });

    /** One tree: started, followed, perhaps cancelled at some level. */
    const tree = async (own: Random, runId: string): Promise<void> => {
      await sleep(own.upTo(40));
      const run = await app.start(Grow.make({ plan: drawPlan(own) }), {
        runId,
        until: Grown,
        maxTokens: own.oneOf([4, 1_000, 1_000]),
      });
      const cancelAt = own.chance(0.4) ? own.upTo(12) : undefined;
      const events: Envelope[] = [];
      for await (const event of run.events({ children: true })) {
        events.push(event);
        if (events.length === cancelAt) void app.cancel(runIdOf(own.oneOf([event, event])));
      }
      if (++ended === TREES / 2) halfway();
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

    expect(outcomes).toContain('ended');
    // Nothing follows the end of the last one.
    await sleep(5);
    expect(stored).toHaveLength(inTheEnd);
    const { childRuns } = expectTrees(stored);
    expect(childRuns).toBeGreaterThan(TREES / 2);
    expect(work.now).toBe(0);
    expect(work.peak).toBeLessThanOrEqual(CAP);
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
