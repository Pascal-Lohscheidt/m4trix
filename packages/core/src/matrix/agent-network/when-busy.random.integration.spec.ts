import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { type Finish, withLastWords } from './last-words.spec-helper.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { ConversationBusyError, NetworkStoppedError, RunIdInUseError } from './run-errors.js';
import { isRunEndEnvelope, type RunOutcome } from './run-lifecycle.js';
import type { RunPlace } from './run-places.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { BusyPolicy } from './when-busy.js';

/**
 * Many runs in few conversations, begun by two apps, by requests with a plane of their own (some of
 * them two at once), and by runs in other conversations; each with any policy. Some are cancelled at
 * any time, and have last words then, some clients leave, one app stops in the middle, and the store
 * is slow and fails now and then. Whatever happens:
 *
 * - at most one exclusive run is in a conversation at any time, or those of one request, by what the
 *   store has;
 * - every start gets exactly one outcome or one error;
 * - those that queue begin in the order they came;
 * - only one that came later interrupts a run, and none that was refused;
 * - of a run that never began, nothing is in the store;
 * - in the end nobody is in a conversation, and nobody waits.
 */

type Plan = {
  readonly policy: BusyPolicy;
  readonly pause: number;
  readonly end: 'answer' | 'throw' | 'complete' | 'wait';
  /** What the agent does once its run is cancelled. */
  readonly finish: Finish;
  /** Runs it begins, each in one of the conversations or in one of its own. */
  readonly children: ReadonlyArray<{
    readonly plan: Plan;
    readonly contextId: string | undefined;
    readonly isWaitedFor: boolean;
  }>;
};
const Work = AgentNetworkEvent.of('work', S.Struct({ plan: S.Unknown }));
const Worked = AgentNetworkEvent.of('worked', S.Struct({}));
const Noted = AgentNetworkEvent.of('noted', S.Struct({ text: S.String }));
const planOf = ({ payload }: { readonly payload: unknown }) =>
  (payload as { readonly plan: Plan }).plan;

const CONVERSATIONS = ['a', 'b', 'c'] as const;
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const drawPlan = (random: Random, level = 0): Plan => ({
  policy: random.oneOf(['queue', 'queue', 'queue', 'queue', 'reject', 'interrupt', 'parallel']),
  pause: random.upTo(3),
  end: random.oneOf(['answer', 'answer', 'answer', 'answer', 'throw', 'complete', 'wait']),
  finish: random.oneOf(['silent', 'at once', 'late']),
  children:
    level === 2 || random.chance(0.6)
      ? []
      : Array.from({ length: 1 + random.upTo(1) }, () => ({
          plan: drawPlan(random, level + 1),
          contextId: random.oneOf([...CONVERSATIONS, undefined]),
          isWaitedFor: random.chance(0.7),
        })),
});

/** A run that asked for a place, in the order in which they did. */
type Claimed = {
  readonly runId: string;
  readonly contextId: string;
  readonly policy: BusyPolicy;
  readonly parentRunId: string | undefined;
  readonly place: RunPlace;
  /** How many events were stored by then. */
  readonly after: number;
  readonly isRefused: () => boolean;
};

function createWorld(random: Random, { failures }: { readonly failures: number }) {
  const inner = createInMemoryNetworkStore();
  const stored: StoredEvent[] = [];
  let storeErrors = 0;
  let isCalm = false;
  const store: AgentNetworkStore = {
    ...inner,
    append: async (key, event) => {
      if (random.chance(0.4)) await sleep(random.upTo(4));
      if (!isCalm && random.chance(failures)) {
        storeErrors += 1;
        throw new Error('the store is down');
      }
      await inner.append(key, event);
      stored.push(event);
    },
  };
  /** Called with the run of an agent that waits for ever: only an end from outside helps. */
  let onStuck = (_runId: string): void => {};
  /** What became of the runs that others began. */
  const refused: unknown[] = [];
  const worker = Agent.of('worker')
    .listensTo([Work])
    .emits([Work, Worked, Noted])
    .logic(async ({ triggerEvent, run, emit, complete, signal }) => {
      const plan = planOf(triggerEvent);
      const finished = withLastWords(signal, plan.finish, (text) => emit(Noted.make({ text })));
      await sleep(plan.pause);
      const begun = plan.children.map(async (child) => {
        const options = { until: Worked, contextId: child.contextId };
        const answer = run(Work.make({ plan: child.plan }), options).catch((error) => {
          refused.push(error);
        });
        if (child.isWaitedFor) await answer;
      });
      await Promise.all(begun);
      if (plan.end === 'throw') throw new Error('failed on purpose');
      if (plan.end === 'complete') complete();
      if (plan.end === 'answer') emit(Worked.make({}));
      if (plan.end === 'wait' && !signal.aborted) {
        onStuck(triggerEvent.meta.runId);
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      }
      await finished();
    });
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent, proxy }) => {
      mainChannel.proxy(proxy.sse());
      registerAgent(worker).subscribe(mainChannel).publishTo(mainChannel);
    },
    {
      store,
      whenBusy: (event) => planOf(event as { payload: unknown }).policy,
      wiring: { ignore: ['unconsumed-event'] },
      logger: { warn: () => {}, error: () => {} },
    },
  );
  const places = network.getRunPlaces();
  const claimed: Claimed[] = [];
  const { claim } = places;
  vi.spyOn(places, 'claim').mockImplementation((request) => {
    const place = claim(request);
    const { runId, contextId } = request.meta;
    const parentRunId = request.parent?.meta.runId;
    const { policy } = request;
    const { take } = place;
    let refusal: unknown;
    const taking: RunPlace['take'] = (ask) =>
      take(ask).catch((error) => {
        refusal = error;
        throw error;
      });
    // The same object: others know it.
    Object.assign(place, { take: taking });
    const isRefused = () =>
      refusal instanceof ConversationBusyError || refusal instanceof RunIdInUseError;
    claimed.push({ runId, contextId, policy, parentRunId, place, after: stored.length, isRefused });
    return place;
  });
  return {
    network,
    stored,
    claimed,
    refused,
    storeErrors: () => storeErrors,
    whenStuck: (listener: typeof onStuck) => {
      onStuck = listener;
    },
    /** The store does its work from now on. */
    calmDown: () => {
      isCalm = true;
    },
  };
}
type World = ReturnType<typeof createWorld>;

/** What has to be true of what the store has, of the runs that asked for a place there. */
function expectPlacesKept({ stored, claimed }: Pick<World, 'stored' | 'claimed'>) {
  const at = new Map(stored.map((event, i) => [event, i]));
  const byRun = new Map<string, StoredEvent[]>();
  for (const event of stored) {
    byRun.set(event.meta.runId, [...(byRun.get(event.meta.runId) ?? []), event]);
  }
  /** From its first event to its last one; one whose end is not stored left with what it said last. */
  const spanOf = ({ runId }: Claimed) => {
    const events = byRun.get(runId);
    if (!events) return undefined;
    expect(events.filter(isRunEndEnvelope).length, runId).toBeLessThanOrEqual(1);
    return [at.get(events[0] as StoredEvent), at.get(events.at(-1) as StoredEvent)] as [
      number,
      number,
    ];
  };
  let waited = 0;
  let together = 0;
  for (const contextId of new Set(claimed.map((run) => run.contextId))) {
    const here = claimed.filter((run) => run.contextId === contextId);
    for (const run of here) {
      const { place, runId, policy } = run;
      // A second one with the id of another run is not the one whose events these are.
      const isOnly = claimed.filter((other) => other.runId === runId).length === 1;
      if (place.hasBegun() === false && isOnly) {
        expect(byRun.get(runId), `${runId} never began`).toBeUndefined();
      }
      if (place.waitingSince() !== undefined) waited += 1;
      // The second run of a request waits for the first one, whatever that is to do.
      const isFirst = here.find((other) => other.place.turn === place.turn) === run;
      if (policy === 'parallel' || (policy === 'reject' && isFirst)) {
        expect(place.waitingSince(), `${runId} is to ${policy}`).toBeUndefined();
      }
      const isInterrupted = byRun
        .get(runId)
        ?.some(({ payload }) => (payload as { reason?: string }).reason === 'interrupted');
      if (isInterrupted && isOnly) {
        const by = here.filter(
          (other) =>
            other.policy === 'interrupt' && other.place.turn > place.turn && !other.isRefused(),
        );
        expect(by.length, `somebody interrupted ${runId}`).toBeGreaterThan(0);
      }
    }
    const spans = here.flatMap((run) => {
      const span = run.place.hasBegun() === false ? undefined : spanOf(run);
      return span && run.place.slot !== 'none' ? [{ ...run, from: span[0], to: span[1] }] : [];
    });
    /** Those that want to be alone, turn by turn: the runs of one request have one. */
    const alone = [...new Set(spans.map(({ place }) => place.turn))]
      .sort((one, other) => one - other)
      .flatMap((turn) => {
        const first = here.find(({ place }) => place.turn === turn);
        // One that goes beside others takes the second one of its request along.
        if (first?.place.slot !== 'exclusive') return [];
        const all = spans.filter(({ place }) => place.turn === turn && place.slot === 'exclusive');
        const [one] = all;
        if (!one) return [];
        together += all.length - 1;
        const from = Math.min(...all.map((run) => run.from));
        const to = Math.max(...all.map((run) => run.to));
        return [{ runId: all.map(({ runId }) => runId).join('+'), after: one.after, from, to }];
      });
    alone.forEach((run, i) => {
      const before = alone[i - 1];
      if (!before) return;
      // In the order they came, and only once the one before is over.
      expect(run.from, `${run.runId} begins after ${before.runId}`).toBeGreaterThan(before.to);
    });
    // One that goes beside others is in the way as well of those that want to be alone and come later.
    for (const { from, after, runId } of alone) {
      const beside = spans.filter((other) => other.from < after && other.to > from);
      expect(
        beside.map((other) => other.runId),
        `beside ${runId}`,
      ).toEqual([]);
    }
  }
  return { waited, together };
}

/** What the starts came to, in all worlds. */
const seen = {
  waited: 0,
  together: 0,
  lastWords: 0,
  refused: 0,
  cancelled: 0,
  interrupted: 0,
  storeErrors: 0,
};

const SEEDS = Array.from({ length: 24 }, (_, i) => i + 1);
const STARTS = 40;

describe('random runs in few conversations', () => {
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
    // Else it was too easy.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(0);
  });

  test.each(SEEDS)('take turns (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const world = createWorld(random, { failures: seed % 3 === 0 ? 0.05 : 0 });
    const { network, whenStuck, refused } = world;
    const [stopped, stays] = [await network.start(), await network.start()];
    whenStuck((runId) => void sleep(random.upTo(8)).then(() => stays.cancel(runId)));
    const api = network.expose(
      registerSSEStream({
        reconnectWindow: 5,
        onRequest: ({ emitStartEvent, payload }) => {
          const { plan, second } = payload as {
            plan: Plan;
            second?: { runId: string; plan: Plan };
          };
          emitStartEvent({ event: Work.make({ plan }) });
          if (!second) return;
          emitStartEvent({ runId: second.runId, event: Work.make({ plan: second.plan }) });
        },
      }),
    );
    const outcomes: Array<RunOutcome['status'] | 'left' | 'refused'> = [];

    /** One start, from wherever, and what came of it. */
    const start = async (own: Random, runId: string): Promise<void> => {
      await sleep(own.upTo(60));
      const plan = drawPlan(own);
      const event = Work.make({ plan });
      const contextId = own.oneOf(CONVERSATIONS);
      if (own.chance(0.15)) void sleep(own.upTo(20)).then(() => stays.cancel(runId));
      const how = own.oneOf(['start', 'start', 'run', 'request', 'request']);
      const app = own.oneOf([stopped, stays]);
      try {
        if (how === 'start') {
          const handle = await app.start(event, { contextId, runId, until: Worked });
          const events: Envelope[] = [];
          for await (const it of handle.events()) events.push(it);
          const outcome = await handle.outcome();
          expect(events.filter(isRunEndEnvelope), runId).toHaveLength(1);
          expect(events.at(-1)?.name, runId).toBe(`m4trix:run.${outcome.status}`);
          outcomes.push(outcome.status);
        } else if (how === 'run') {
          const signal = own.chance(0.2) ? AbortSignal.timeout(own.upTo(20)) : undefined;
          await app.run(event, { contextId, runId, until: Worked, signal });
          outcomes.push('completed');
        } else {
          const gone = new AbortController();
          const leavesAfter = own.chance(0.2) ? own.upTo(3) : undefined;
          const request = new Request('http://test/', {
            method: 'POST',
            body: JSON.stringify({
              plan,
              ...(own.chance(0.4) && { second: { runId: `${runId}+`, plan: drawPlan(own) } }),
            }),
            headers: { 'content-type': 'application/json' },
            signal: gone.signal,
          });
          const events: Envelope[] = [];
          await api.createStream({ runId, contextId, request }, async (stream) => {
            for await (const it of stream) {
              events.push(it);
              if (events.length === leavesAfter) return gone.abort();
            }
          });
          const ends = events.filter(isRunEndEnvelope);
          expect(ends.length, runId).toBe(gone.signal.aborted ? ends.length : 1);
          outcomes.push(gone.signal.aborted ? 'left' : 'completed');
        }
      } catch (error) {
        const { name } = error as Error;
        if (error instanceof ConversationBusyError) {
          refused.push(error);
          if (how !== 'request') expect(plan.policy, String(error)).toBe('reject');
        } else if (how === 'run' && (name === 'RunEndedError' || name === 'TimeoutError')) {
          outcomes.push('failed');
          return;
        } else if (error instanceof NetworkStoppedError) expect(app).toBe(stopped);
        else expect(error, runId).toBeInstanceOf(RunIdInUseError);
        outcomes.push('refused');
      }
    };
    const starts = Array.from({ length: STARTS }, (_, i) =>
      // Now and then an id comes twice.
      start(randomFrom(seed * 1_000 + i), `run-${i % 20 === 7 ? i - 1 : i}`),
    );
    await sleep(30);
    await stopped.stop({ drain: random.oneOf([0, 10]) });
    await Promise.all(starts);
    expect(outcomes).toHaveLength(STARTS);
    world.calmDown();

    // Those whose clients have left, and those begun in others that were not waited for.
    await vi.waitFor(async () => {
      expect([...network.getRunRegistry().all()].map(({ meta }) => meta.runId)).toEqual([]);
      expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
    }, 2_000);
    for (const contextId of CONVERSATIONS) {
      expect(network.getRunPlaces().waitingIn({ namespace: 'anonymous', contextId })).toEqual([]);
    }
    expect(inspectEventPlane(stays.plane)).toMatchObject({
      activeRuns: 0,
      mailboxes: 0,
      outboxes: 0,
      pendingEvents: 0,
      childRuns: 0,
    });
    const { waited, together } = expectPlacesKept(world);
    await stays.stop();

    const ends = world.stored.filter(isRunEndEnvelope);
    const busy = refused.filter((error) => error instanceof ConversationBusyError);
    seen.waited += waited;
    seen.together += together;
    seen.lastWords += world.stored.filter(({ name }) => name === Noted.name).length;
    seen.refused += busy.length;
    seen.cancelled += ends.filter(({ name }) => name === 'm4trix:run.cancelled').length;
    seen.interrupted += ends.filter(
      ({ payload }) => (payload as { reason?: string }).reason === 'interrupted',
    ).length;
    seen.storeErrors += world.storeErrors();
    expect(unhandled).toEqual([]);
  });
});
