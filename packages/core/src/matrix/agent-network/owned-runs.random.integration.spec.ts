import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { sseEventId } from '../io/expose.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import { type Finish, withLastWords } from './last-words.spec-helper.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { isRunEndEnvelope, type RunOutcome } from './run-lifecycle.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { OpenRun, RunLedger } from './stores/run-ledger.js';
import type { BusyPolicy } from './when-busy.js';

/**
 * Two processes with one store, and many starts in few conversations: by handles, calls and
 * requests, some of them sent twice with one key, to either process. Runs begin runs, are cancelled,
 * fail, wait for ever; clients leave. The store is slow, fails before or after it has done what it
 * was asked, and takes some calls only long after their caller has given up. And a process sleeps for
 * longer than its lease, again and again, or until all the others are done: its agents work on, and
 * all it wrote arrives when it wakes. Whatever happens:
 *
 * - a conversation never has two exclusive runs at once, by what the log says;
 * - no event is there twice, and what the agents of a run said is there in order, without a gap, up
 *   to where the run ended for the store;
 * - every run that began has exactly one end, and nothing of it comes after that, whoever ended it;
 * - all starts with one key get one run;
 * - who follows a run is told what the log has, once, and one end;
 * - every start comes to something, and every conversation goes on;
 * - in the end no process has a run, a place or a timer left.
 */

type Plan = {
  readonly policy: BusyPolicy;
  readonly steps: number;
  readonly pause: number;
  readonly end: 'answer' | 'throw' | 'complete' | 'wait';
  readonly finish: Finish;
  readonly children: ReadonlyArray<{ readonly plan: Plan; readonly contextId: string }>;
};
const Work = AgentNetworkEvent.of('work', S.Struct({ plan: S.Unknown }));
const Step = AgentNetworkEvent.of('step', S.Struct({ id: S.String }));
const Worked = AgentNetworkEvent.of('worked', S.Struct({ id: S.String }));

const QUEUED = 'm4trix:run.queued';
const CONVERSATIONS = ['a', 'b', 'c'] as const;
const LEASE = 1_000;
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const drawPlan = (random: Random, level = 0): Plan => ({
  policy: random.oneOf(['queue', 'queue', 'queue', 'queue', 'reject', 'interrupt', 'parallel']),
  steps: random.upTo(5),
  pause: random.oneOf([1, 20, 100, 300]),
  end: random.oneOf(['answer', 'answer', 'answer', 'answer', 'throw', 'complete', 'wait']),
  finish: random.oneOf(['silent', 'at once', 'late']),
  children:
    level === 1 || random.chance(0.7)
      ? []
      : [{ plan: drawPlan(random, level + 1), contextId: random.oneOf(CONVERSATIONS) }],
});
const LAST: Plan = {
  policy: 'queue',
  steps: 1,
  pause: 1,
  end: 'answer',
  finish: 'silent',
  children: [],
};

type SharedStore = AgentNetworkStore & { readonly runs: RunLedger };

/** The store as it is, and which runs it has opened. */
function createTruth() {
  const inner = createInMemoryNetworkStore({ durable: true }) as SharedStore;
  const opened = new Map<string, OpenRun>();
  const refusals = { count: 0 };
  const open: RunLedger['open'] = async (run) => {
    const answer = await inner.runs.open(run);
    if (answer.status === 'opened') opened.set(run.runId, run);
    return answer;
  };
  const store: SharedStore = { ...inner, runs: { ...inner.runs, open } };
  const log = async (contextId: string) =>
    (await inner.readContext({ namespace: 'anonymous', contextId })).events;
  return { store, opened, log, refusals };
}
type Truth = ReturnType<typeof createTruth>;

/** What lies between a process and its store. */
function lineTo({ store, refusals }: Truth, random: Random, options: { failures: number }) {
  let failures = options.failures;
  let awake: Promise<void> | undefined;
  let wakeUp = (): void => {};
  const through =
    <Args extends unknown[], A>(call: (...args: Args) => Promise<A>) =>
    async (...args: Args): Promise<A> => {
      const [isLost, isAnswerLost, isStuck] = [0, 0, 0].map(() => random.chance(failures));
      await sleep(random.upTo(4));
      if (isStuck) await sleep(random.upTo(3 * LEASE));
      await awake;
      if (isLost) throw new Error('the store is down');
      try {
        const answer = await call(...args);
        await awake;
        if (isAnswerLost) throw new Error('the answer got lost');
        return answer;
      } catch (error) {
        if ((error as Error).name === 'RunFencedError') refusals.count += 1;
        throw error;
      }
    };
  const linedUp = <T extends object>(target: T): T =>
    Object.fromEntries(
      Object.entries(target).map(([name, member]) => [
        name,
        typeof member === 'function' ? through(member as () => Promise<unknown>) : member,
      ]),
    ) as T;
  return {
    store: { ...linedUp(store), runs: linedUp(store.runs) },
    fallAsleep: (): void => {
      awake ??= new Promise((resolve) => {
        wakeUp = resolve;
      });
    },
    wakeUp: (): void => {
      awake = undefined;
      wakeUp();
    },
    calmDown: (): void => {
      failures = 0;
    },
  };
}

async function startProcess(truth: Truth, random: Random, options: { failures: number }) {
  const line = lineTo(truth, random, options);
  const storeTimeout = random.oneOf([300, 10_000]);
  /** What the agents said, by run. */
  const said = new Map<string, string[]>();
  let lost = 0;
  const worker = Agent.of('worker')
    .listensTo([Work])
    .emits([Work, Step, Worked])
    .logic(async ({ triggerEvent, run, emit, complete, signal }) => {
      const { runId } = triggerEvent.meta;
      const plan = triggerEvent.payload.plan as Plan;
      const words: string[] = [];
      said.set(runId, words);
      const say = (event: typeof Step | typeof Worked): void => {
        const id = crypto.randomUUID();
        words.push(id);
        emit(event.make({ id }));
      };
      const finished = withLastWords(signal, plan.finish, () => say(Step));
      for (let n = 0; n < plan.steps; n++) {
        await sleep(plan.pause);
        say(Step);
      }
      for (const { plan: work, contextId } of plan.children) {
        await run(Work.make({ plan: work }), { until: Worked, contextId }).catch(() => {});
      }
      if (plan.end === 'throw') throw new Error('failed on purpose');
      if (plan.end === 'complete') complete();
      if (plan.end === 'answer') say(Worked);
      if (plan.end === 'wait' && !signal.aborted) {
        void sleep(200).then(() => app.cancel(runId));
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      }
      await finished();
    });
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      registerAgent(worker).subscribe(mainChannel).publishTo(mainChannel);
    },
    {
      name: 'random',
      store: line.store,
      lease: LEASE,
      storeTimeout,
      whenBusy: ({ payload }) => (payload as { plan: Plan }).plan.policy,
      wiring: { ignore: ['unconsumed-event'] },
      logger: {
        warn: () => {},
        error: (message) => {
          if (String(message).includes('lost run')) lost += 1;
        },
      },
    },
  );
  const app = await network.start();
  const api = network.expose(registerSSEStream({ triggerEvents: [Work], reconnectWindow: 50 }));
  return { ...line, storeTimeout, network, app, api, said, lost: () => lost };
}
type Process = Awaited<ReturnType<typeof startProcess>>;

type Start = {
  readonly plan: Plan;
  readonly contextId: string;
  readonly idempotencyKey?: string;
  readonly runId?: string;
};

/** What a start came to. */
type Told = {
  /** That which was asked last. */
  readonly process: Process;
  readonly start: Start;
  readonly runId?: string;
  readonly isDuplicate?: boolean;
  readonly events: readonly Envelope[];
  readonly outcome?: RunOutcome;
  readonly error?: Error;
  /** A client that left, for good, or came back to one of the processes. */
  readonly hasLeft?: boolean;
  readonly isBack?: boolean;
};

/** Begins a run in `process`, in one way or another, and follows it to its end. */
async function begin(
  [process, other]: readonly [Process, Process],
  random: Random,
  start: Start,
): Promise<Told> {
  const { app, api } = process;
  const { plan, contextId, idempotencyKey, runId } = start;
  const how = random.oneOf(['start', 'start', 'run', 'request', 'request']);
  const event = Work.make({ plan });
  const events: Envelope[] = [];
  const ids = { contextId, ...(runId && { runId }), ...(idempotencyKey && { idempotencyKey }) };
  try {
    if (how === 'start') {
      const handle = await app.start(event, { ...ids, until: Worked });
      for await (const it of handle.events()) events.push(it);
      const outcome = await handle.outcome();
      return {
        process,
        start,
        runId: handle.runId,
        isDuplicate: handle.duplicate,
        events,
        outcome,
      };
    }
    if (how === 'run') {
      const signal = random.chance(0.2) ? AbortSignal.timeout(random.upTo(500)) : undefined;
      await app.run(event, { ...ids, until: Worked, signal });
      return { process, start, events, hasLeft: true };
    }
    const headers = {
      'content-type': 'application/json',
      ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
    };
    const gone = new AbortController();
    const request = new Request('http://test/', {
      method: 'POST',
      body: JSON.stringify({ plan }),
      headers,
      signal: gone.signal,
    });
    const leavesAfter = random.chance(0.4) ? random.upTo(4) : undefined;
    await api.createStream({ contextId, ...(runId && { runId }), request }, async (stream) => {
      for await (const it of stream) {
        events.push(it);
        if (events.length === leavesAfter) return gone.abort();
      }
    });
    const last = events.filter(({ name }) => name !== QUEUED).at(-1);
    const told = { process, start, runId: last?.meta.runId, events };
    if (!gone.signal.aborted || !last) return { ...told, hasLeft: gone.signal.aborted };
    if (isRunEndEnvelope(last) || random.chance(0.4)) return { ...told, hasLeft: true };
    await sleep(random.upTo(400));
    const lastEventId = sseEventId(last.meta) as string;
    const back = new Request('http://test/', { headers: { 'last-event-id': lastEventId } });
    const next = random.oneOf([process, other]);
    await next.api.createStream({ contextId, request: back }, async (stream) => {
      for await (const it of stream) events.push(it);
    });
    return { ...told, process: next, isBack: true };
  } catch (error) {
    return { process, start, events, error: error as Error };
  }
}

/** Whether another process ended the run with it. */
const isAbandoned = ({ payload }: { readonly payload: unknown }): boolean =>
  (payload as { error?: { kind?: string } }).error?.kind === 'interrupted';

/** What has to be true of the log of one conversation. `isPatient`: see `expectTold`. */
function expectLog(
  log: readonly StoredEvent[],
  opened: Truth['opened'],
  { said, isPatient }: { readonly said: Array<Process['said']>; readonly isPatient: boolean },
) {
  const byRun = new Map<string, StoredEvent[]>();
  for (const event of log) {
    byRun.set(event.meta.runId, [...(byRun.get(event.meta.runId) ?? []), event]);
  }
  const at = new Map(log.map((event, i) => [event, i]));
  const spans = [...byRun].map(([runId, own]) => {
    const ends = own.filter(isRunEndEnvelope);
    expect(ends, `ends of ${runId}`).toHaveLength(1);
    expect(own.at(-1), `the last event of ${runId}`).toBe(ends[0]);
    expect(own[0]?.name, `the first event of ${runId}`).toBe('work');

    const stored = own.flatMap(({ name, payload }) =>
      name === 'step' || name === 'worked' ? (payload as { id: string }).id : [],
    );
    const words = said.flatMap((of) => of.get(runId) ?? []);
    const inOrder = words.slice(0, stored.length);
    // One that is being cancelled goes on without what the store does not take, or takes only later.
    // Another process may be the one to end it.
    const isCancelled = ends[0]?.name === 'm4trix:run.cancelled' || ends.some(isAbandoned);
    const mayLack = !isPatient && isCancelled;
    expect(mayLack ? words : inOrder, `what ${runId} said`).toEqual(
      mayLack ? expect.arrayContaining(stored) : stored,
    );
    const { slot } = opened.get(runId) as OpenRun;
    const [from, to] = [own[0], own.at(-1)].map((event) => at.get(event as StoredEvent) as number);
    return { runId, slot, from: from as number, to: to as number };
  });
  const placed = spans.filter(({ slot }) => slot !== 'none').sort((a, b) => a.from - b.from);
  for (const [i, run] of placed.entries()) {
    for (const later of placed.slice(i + 1)) {
      // One that goes beside others begins at once, but it is in the way of who comes later.
      if (later.slot === 'shared') continue;
      expect(later.from, `${later.runId} begins after ${run.runId}`).toBeGreaterThan(run.to);
    }
  }
  return byRun;
}

/**
 * What has to be true of what somebody was told of a run that the log has as `own`. `isPatient`: no
 * call to the store failed, and none took longer than its process waits.
 */
function expectTold(
  { events, runId, hasLeft, isBack, outcome }: Told,
  own: readonly StoredEvent[],
  { isPatient, isAwake }: { readonly isPatient: boolean; readonly isAwake: boolean },
): void {
  const last = events.at(-1);
  const end = last && isRunEndEnvelope(last) ? last : undefined;
  const others = (end ? events.slice(0, -1) : events).filter(({ name }) => name !== QUEUED);
  expect(others.filter(isRunEndEnvelope), `the end of ${runId}`).toEqual([]);

  // What the store took too late, nobody was told. And what the runtime says of a run is told also
  // when it cannot be stored.
  const kept = isPatient ? others : others.filter(({ name }) => !name.startsWith('m4trix:'));
  const inLog = own.map(({ meta }) => meta.eventId);
  const places = kept.map(({ meta }) => inLog.indexOf(meta.eventId));
  // An event that the store has, and did not say so, is told late: once its reader looks there.
  expect(places, `what was told of ${runId}`).toEqual(
    isPatient ? places.map((_, i) => i) : [...new Set(places)],
  );
  expect(places, `what was told of ${runId}`).not.toContain(-1);
  if (hasLeft) return;

  if (!end) {
    // It could not be read, so the stream is over without an end: its client is to come back.
    expect(isBack && !(isPatient && isAwake), `an end of ${runId}`).toBe(true);
    return;
  }
  const kind = (end.payload as { error?: { kind?: string } }).error?.kind;
  // What nobody could store or read is said to be so. And one that sleeps knows nothing better.
  const isUnsure = kind === 'store-error' || (isBack && kind === 'run-unavailable');
  if (others.length === 0 || !isPatient || isUnsure || !isAwake) return;
  expect(end.name, `the end of ${runId}`).toBe(own.at(-1)?.name);
  if (outcome) expect(end.name, `the outcome of ${runId}`).toBe(`m4trix:run.${outcome.status}`);
}

/** What came of all of it, in all schedules. */
const seen = {
  lost: 0,
  refused: 0,
  abandoned: 0,
  duplicates: 0,
  failed: 0,
  waited: 0,
  left: 0,
  back: 0,
};

const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);
const STARTS = 36;

describe('random runs of two processes with one store', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers({ toFake: [...FAKED] });
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.useRealTimers();
  });
  afterAll(() => {
    // Else it was too easy.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(0);
  });

  test.each(SEEDS)('are the runs of one (seed %i)', { timeout: 30_000 }, async (seed) => {
    const random = randomFrom(seed);
    const failures = seed % 3 === 0 ? 0.05 : 0;
    const truth = createTruth();
    const here = await startProcess(truth, random, { failures });
    const there = await startProcess(truth, random, { failures });
    /** One that sleeps until the other one is done with everything. */
    const sleeper = seed % 4 === 0 ? there : undefined;

    const byKey = new Map<string, Start>();
    const drawStart = (own: Random, i: number): Start => {
      const start = { plan: drawPlan(own), contextId: own.oneOf(CONVERSATIONS) };
      if (own.chance(0.5)) return { ...start, ...(own.chance(0.5) && { runId: `run-${i}` }) };
      const idempotencyKey = `key-${own.upTo(5)}`;
      const known = byKey.get(idempotencyKey);
      if (known) return known;
      const first = { ...start, idempotencyKey, ...(own.chance(0.3) && { runId: `run-${i}` }) };
      byKey.set(idempotencyKey, first);
      return first;
    };
    const starts = Array.from({ length: STARTS }, async (_, i) => {
      const own = randomFrom(seed * 1_000 + i);
      await sleep(own.upTo(6_000));
      const both = own.oneOf([
        [here, there],
        [there, here],
      ] as const);
      const start = drawStart(own, i);
      if (own.chance(0.15)) {
        void sleep(own.upTo(500)).then(() => own.oneOf([here, there]).app.cancel(`run-${i}`));
      }
      return { process: both[0], told: begin(both, own, start) };
    });
    const naps = async (process: Process, own: Random): Promise<void> => {
      for (let n = own.upTo(2); n >= 0; n--) {
        await sleep(own.upTo(2_000));
        process.fallAsleep();
        await sleep(own.oneOf([LEASE / 2, 2 * LEASE, 4 * LEASE]));
        if (process !== sleeper) process.wakeUp();
      }
    };
    const sleeping = [here, there].map((it, i) => naps(it, randomFrom(seed * 77 + i)));
    const begun = await letTimePass(Promise.all(starts), 5);
    await letTimePass(Promise.all(sleeping), 5);
    for (const process of [here, there]) process.calmDown();
    const tellingOf = (process: Process) =>
      Promise.all(begun.filter((it) => it.process === process).map(({ told }) => told));
    /** Every conversation goes on, whatever was left in it. */
    const goOnIn = (process: Process) =>
      letTimePass(
        Promise.all(
          CONVERSATIONS.map(async (contextId) => {
            const run = await process.app.start(Work.make({ plan: LAST }), { contextId });
            expect(await run.outcome()).toMatchObject({ status: 'completed' });
          }),
        ),
        20,
      );
    const told = await letTimePass(tellingOf(here), 20);
    await goOnIn(here);
    sleeper?.wakeUp();
    told.push(...(await letTimePass(tellingOf(there), 20)));
    await goOnIn(there);
    await goOnIn(here);
    // Clients that left, and what is still to be written.
    await letTimePass(sleep(10 * LEASE), 20);

    // Nothing is left.
    expect(vi.getTimerCount()).toBe(0);
    for (const { app, network } of [here, there]) {
      expect([...network.getRunRegistry().all()]).toEqual([]);
      const places = network.getRunPlaces().inspect();
      expect(await letTimePass(places)).toEqual({ open: 0, inLine: 0 });
      expect(inspectEventPlane(app.plane)).toMatchObject({
        activeRuns: 0,
        mailboxes: 0,
        outboxes: 0,
        pendingEvents: 0,
        childRuns: 0,
      });
    }
    vi.setSystemTime(Date.now() + 60_000);
    const sweeper = { owner: 'sweeper', leaseMs: LEASE, group: 'random', limit: 1_000 };
    expect(await truth.store.runs.claim(sweeper)).toEqual([]);

    // The log is that of one process.
    const logs = await Promise.all(CONVERSATIONS.map(truth.log));
    const isPatient = failures === 0 && Math.min(here.storeTimeout, there.storeTimeout) > 5 * LEASE;
    const context = { said: [here.said, there.said], isPatient };
    const byRun = new Map(logs.flatMap((log) => [...expectLog(log, truth.opened, context)]));
    expect([...byRun.keys()].sort()).toEqual([...truth.opened.keys()].sort());
    const ids = logs.flat().map(({ meta }) => meta.eventId);
    expect(new Set(ids).size).toBe(ids.length);
    const keys = [...truth.opened.values()].flatMap(({ idempotencyKey }) => idempotencyKey ?? []);
    expect(new Set(keys).size).toBe(keys.length);

    // Everybody was told what it says.
    expect(told).toHaveLength(STARTS);
    for (const it of told) {
      const own = byRun.get(it.runId ?? '') ?? [];
      if (!it.error) expectTold(it, own, { isPatient, isAwake: it.process !== sleeper });
      const { idempotencyKey, contextId } = it.start;
      if (idempotencyKey === undefined || it.events.length === 0 || own.length === 0) continue;
      const known = truth.opened.get(it.runId ?? '')?.idempotencyKey;
      expect(known).toBe(`${contextId.length}:${contextId}${idempotencyKey}`);
    }

    const ends = logs.flat().filter(isRunEndEnvelope);
    seen.lost += here.lost() + there.lost();
    seen.refused += truth.refusals.count;
    seen.abandoned += ends.filter(isAbandoned).length;
    seen.duplicates += told.filter(({ isDuplicate }) => isDuplicate).length;
    seen.failed += told.filter(({ error }) => error).length;
    seen.waited += told.filter(({ events }) => events.some(({ name }) => name === QUEUED)).length;
    seen.left += told.filter(({ hasLeft }) => hasLeft).length;
    seen.back += told.filter(({ isBack }) => isBack).length;

    await letTimePass(Promise.all([here.app.stop(), there.app.stop()]));
    expect(vi.getTimerCount()).toBe(0);
    expect(unhandled).toEqual([]);
  });
});
