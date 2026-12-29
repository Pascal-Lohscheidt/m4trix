import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { sseEventId } from '../io/expose.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { Envelope } from './envelope.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import { type Finish, withLastWords } from './last-words.spec-helper.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { type RunData, reportIn, startIdOf, takerIdOf, withdrawnIn } from './run-data.js';
import { ConversationBusyError } from './run-errors.js';
import { isRunEndEnvelope, type RunOutcome } from './run-lifecycle.js';
import type { RunningNetwork } from './running-network.js';
import { ledgerKeyOf } from './start-once.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { OpenRun, RunLedger } from './stores/run-ledger.js';
import type { BusyPolicy } from './when-busy.js';

/**
 * Two processes with one store, and many starts in few conversations: by handles, calls and
 * requests, some of them sent twice with one key, to either process. Some steer the run that goes on.
 * Runs begin runs, also detached ones, are cancelled, fail, wait for ever; clients leave. The store is
 * slow, fails before or after it has done what it was asked, and takes some calls only long after
 * their caller has given up. And a process sleeps for longer than its lease, again and again, or until
 * all the others are done: its agents work on, and all it wrote arrives when it wakes. Whatever
 * happens:
 *
 * - a conversation never has two exclusive runs at once, by what the log says;
 * - no event is there twice, and what the agents of a run said is there in order, without a gap, up
 *   to where the run ended for the store;
 * - every run that began has exactly one end, and nothing of it comes after that, whoever ended it;
 * - all starts with one key get one run, and a key of a client is never one of the app;
 * - what steers is in one run, or begins one, and no agent gets it twice; what was taken back while
 *   it waited is in none;
 * - the end of a detached run is told once where that was begun, whichever process ended it;
 * - who follows a run is told what the log has, once, and one end;
 * - every start comes to something, and every conversation goes on;
 * - in the end no process has a run, a place or a timer left.
 */

type Plan = {
  readonly id: string;
  readonly policy: BusyPolicy;
  /** Whether it takes what waits to steer the run, before each step. */
  readonly takes: boolean;
  readonly steps: number;
  readonly pause: number;
  readonly end: 'answer' | 'throw' | 'complete' | 'wait';
  readonly finish: Finish;
  readonly children: ReadonlyArray<{
    readonly plan: Plan;
    readonly contextId: string;
    readonly detached: boolean;
  }>;
};
const Work = AgentNetworkEvent.of('work', S.Struct({ plan: S.Unknown }));
const Step = AgentNetworkEvent.of('step', S.Struct({ id: S.String }));
const Worked = AgentNetworkEvent.of('worked', S.Struct({ id: S.String }));
const Rang = AgentNetworkEvent.of('rang', S.Struct({ runId: S.String }));

const QUEUED = 'm4trix:run.queued';
/** Which piece of work an event asks for, if any. */
const workOf = ({ name, payload }: Pick<Envelope, 'name' | 'payload'>): string | undefined =>
  name === 'work' ? (payload as { plan: Plan }).plan.id : undefined;
/** The detached run of which an event says that it is over, if it does. */
const reportedIn = ({ name, payload }: StoredEvent): string | undefined => {
  const { detached, runId } = payload as { detached?: boolean; runId?: string };
  return name === 'm4trix:child.ended' && detached ? runId : undefined;
};

const CONVERSATIONS = ['a', 'b', 'c'] as const;
const LEASE = 1_000;
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));
/** Cancels a run, wherever it is. The store may have to be asked again. */
const cancelIn = async (app: Pick<RunningNetwork, 'cancel'>, runId: string): Promise<void> => {
  for (;;) {
    try {
      await app.cancel(runId);
      return;
    } catch {
      await sleep(50);
    }
  }
};

let plans = 0;
const drawPlan = (random: Random, level = 0): Plan => ({
  id: `plan-${++plans}`,
  policy: random.oneOf([
    ...(['queue', 'queue', 'queue', 'queue', 'reject', 'interrupt', 'parallel'] as const),
    ...(['steer', 'steer', 'steer', 'steer'] as const),
  ]),
  takes: random.chance(0.3),
  steps: random.upTo(5),
  pause: random.oneOf([1, 20, 100, 300]),
  end: random.oneOf(['answer', 'answer', 'answer', 'answer', 'throw', 'complete', 'wait']),
  finish: random.oneOf(['silent', 'at once', 'late']),
  children:
    level === 1 || random.chance(0.7)
      ? []
      : [
          {
            plan: drawPlan(random, level + 1),
            contextId: random.oneOf(CONVERSATIONS),
            detached: random.chance(0.5),
          },
        ],
});
const lastPlan = (): Plan => ({
  id: `plan-${++plans}`,
  policy: 'queue',
  takes: false,
  steps: 1,
  pause: 1,
  end: 'answer',
  finish: 'silent',
  children: [],
});

type SharedStore = AgentNetworkStore & { readonly runs: RunLedger };

/** The store as it is, which runs it has opened, and which events have steered another one. */
function createTruth() {
  const inner = createInMemoryNetworkStore({ durable: true }) as SharedStore;
  const opened = new Map<string, OpenRun>();
  const taken = new Map<string, OpenRun & { readonly by: string }>();
  /** The ids of the events that were taken back while they waited. */
  const withdrawn = new Set<string | undefined>();
  const refusals = { count: 0 };
  const open: RunLedger['open'] = async (run) => {
    const answer = await inner.runs.open(run);
    // What says that the end of a run is to be told is no run.
    if (answer.status !== 'opened' || reportIn(answer.run.data)) return answer;
    // Asked again, the store may say that another run has taken the event before.
    const by = takerIdOf(answer.run.data);
    if (by !== undefined) taken.set(run.runId, { ...run, by });
    else if (withdrawnIn(answer.run.data)) withdrawn.add(startIdOf(run.data));
    else opened.set(run.runId, run);
    return answer;
  };
  const store: SharedStore = { ...inner, runs: { ...inner.runs, open } };
  const log = async (contextId: string) =>
    (await inner.readContext({ namespace: 'anonymous', contextId })).events;
  return { store, opened, taken, withdrawn, log, refusals };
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

async function startProcess(
  truth: Truth,
  random: Random,
  options: { failures: number; recovery: boolean },
) {
  const line = lineTo(truth, random, options);
  const storeTimeout = random.oneOf([300, 10_000]);
  /** What the agents said, by run. */
  const said = new Map<string, string[]>();
  /** The work they got, and the detached runs of whose end they were told, with the run they got it in. */
  const got: Array<{ readonly what: string; readonly runId: string; readonly isTaken?: boolean }> =
    [];
  let lost = 0;
  let untold = 0;
  /** The runs of which it said that nobody had them. */
  const ended: string[] = [];
  /** The work for which it began no detached run, as the conversation was busy. */
  const refused: string[] = [];
  const bell = Agent.of('bell')
    .listensTo([ChildRunEnded])
    .emits([Rang])
    .logic(async ({ triggerEvent: { payload, meta }, emit }) => {
      if (!payload.detached) return;
      got.push({ what: payload.runId, runId: meta.runId });
      emit(Rang.make({ runId: payload.runId }));
    });
  const worker = Agent.of('worker')
    .listensTo([Work])
    .emits([Work, Step, Worked])
    .logic(async ({ triggerEvent, run, start, inbox, emit, complete, signal }) => {
      const { runId } = triggerEvent.meta;
      const plan = triggerEvent.payload.plan as Plan;
      const words = said.get(runId) ?? [];
      said.set(runId, words);
      got.push({ what: plan.id, runId });
      const say = (event: typeof Step | typeof Worked): void => {
        const id = crypto.randomUUID();
        words.push(id);
        emit(event.make({ id }));
      };
      const finished = withLastWords(signal, plan.finish, () => say(Step));
      for (let n = 0; n < plan.steps; n++) {
        await sleep(plan.pause);
        for (const { payload } of plan.takes ? inbox.take([Work]) : []) {
          got.push({ what: (payload.plan as Plan).id, runId, isTaken: true });
        }
        say(Step);
      }
      for (const { plan: work, contextId, detached } of plan.children) {
        const [event, options] = [Work.make({ plan: work }), { until: Worked, contextId }];
        const begun = detached ? start(event, { ...options, detached }) : run(event, options);
        await begun.catch((error) => {
          if (detached && error instanceof ConversationBusyError) refused.push(work.id);
        });
      }
      if (plan.end === 'throw') throw new Error('failed on purpose');
      if (plan.end === 'complete') complete();
      if (plan.end === 'answer') say(Worked);
      if (plan.end === 'wait' && !signal.aborted) {
        void sleep(200).then(() => cancelIn(app, runId));
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      }
      await finished();
    });
  const network = AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      for (const agent of [worker, bell]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    },
    {
      name: 'random',
      store: line.store,
      lease: LEASE,
      storeTimeout,
      whenBusy: ({ payload }) => (payload as { plan: Plan }).plan.policy,
      wiring: { ignore: ['unconsumed-event'] },
      logger: {
        warn: (message) => {
          if (String(message).includes('no agent was told')) untold += 1;
          ended.push(...(/ended run (\S+) as failed/.exec(String(message))?.slice(1) ?? []));
        },
        error: (message) => {
          if (String(message).includes('lost run')) lost += 1;
        },
      },
    },
  );
  const app = await network.start({ recovery: options.recovery && {} });
  const api = network.expose(registerSSEStream({ triggerEvents: [Work], reconnectWindow: 50 }));
  const counts = () => ({ lost, untold });
  return { ...line, storeTimeout, network, app, api, said, got, ended, refused, counts };
}
type Process = Awaited<ReturnType<typeof startProcess>>;

type Start = {
  readonly plan: Plan;
  readonly contextId: string;
  readonly idempotencyKey?: string;
  /** Whether a client sends the key, or the app has made it. Without a key it is all the same. */
  readonly isKeySent?: boolean;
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
  /** What that one was told before it left. */
  readonly before?: readonly Envelope[];
};

/**
 * Begins a run in `process`, in one way or another, and follows it to its end. `onMove` is called for
 * a client that goes on with `other`.
 */
async function begin(
  [process, other]: readonly [Process, Process],
  random: Random,
  start: Start,
  onMove: () => void,
): Promise<Told> {
  const { app, api } = process;
  const { plan, contextId, idempotencyKey, isKeySent, runId } = start;
  const ofApp = ['start', 'start', 'run'] as const;
  const anyhow = [...ofApp, 'request', 'request'] as const;
  const how = isKeySent ? 'request' : random.oneOf(isKeySent === false ? ofApp : anyhow);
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
      const cut = new AbortController();
      if (random.chance(0.2)) void sleep(random.upTo(3_000)).then(() => cut.abort());
      await app.run(event, { ...ids, until: Worked, signal: cut.signal });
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
    const before = [...events];
    await sleep(random.upTo(400));
    const lastEventId = sseEventId(last.meta) as string;
    const back = new Request('http://test/', { headers: { 'last-event-id': lastEventId } });
    const next = random.oneOf([process, other]);
    if (next !== process) onMove();
    await next.api.createStream({ contextId, request: back }, async (stream) => {
      for await (const it of stream) events.push(it);
    });
    return { ...told, process: next, isBack: true, before };
  } catch (error) {
    return { process, start, events, error: error as Error };
  }
}

/** Whether another process ended the run with it. */
const isAbandoned = ({ payload }: { readonly payload: unknown }): boolean =>
  (payload as { error?: { kind?: string } }).error?.kind === 'abandoned';

/** What has to be true of the log of one conversation. `isPatient`: see `expectTold`. */
function expectLog(
  log: readonly StoredEvent[],
  opened: Truth['opened'],
  {
    said,
    isPatient,
    recovery,
  }: {
    readonly said: Array<Process['said']>;
    readonly isPatient: boolean;
    readonly recovery: boolean;
  },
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
    const { data, slot, idempotencyKey } = opened.get(runId) as OpenRun;
    const start = log.find(({ meta }) => meta.eventId === startIdOf(data));
    // A store that said too late that it has an event which steers has it in the run that was to take
    // it, and that failed. Only one with a key or an id of its own is known to be that one.
    const isLate = !isPatient && idempotencyKey === undefined && !runId.startsWith('run-');
    if (!isLate || start === own[0]) expect(start, `the first event of ${runId}`).toBe(own[0]);
    else expect(start?.meta.runId, `the start of ${runId}`).toBeDefined();

    const stored = own.flatMap(({ name, payload }) =>
      name === 'step' || name === 'worked' ? (payload as { id: string }).id : [],
    );
    const words = said.flatMap((of) => of.get(runId) ?? []);
    const inOrder = words.slice(0, stored.length);
    // One that is being cancelled goes on without what the store does not take, or takes only later.
    // Another process may be the one to end it.
    const isCancelled = ends[0]?.name === 'm4trix:run.cancelled' || ends.some(isAbandoned);
    // And when a run is carried on, its agents begin again: the log has what it had, and then theirs.
    const mayLack = (!isPatient && isCancelled) || recovery;
    expect(mayLack ? words : inOrder, `what ${runId} said`).toEqual(
      mayLack ? expect.arrayContaining(stored) : stored,
    );
    const [from, to] = [own[0], own.at(-1)].map((event) => at.get(event as StoredEvent) as number);
    return { runId, slot, from: from as number, to: to as number, hasStart: start === own[0] };
  });
  const placed = spans.filter(({ slot }) => slot !== 'none').sort((a, b) => a.from - b.from);
  for (const [i, run] of placed.entries()) {
    for (const later of placed.slice(i + 1)) {
      // One that goes beside others begins at once, but it is in the way of who comes later. And when
      // one began whose first event is elsewhere, the log does not say.
      if (later.slot === 'shared' || !later.hasStart) continue;
      expect(later.from, `${later.runId} begins after ${run.runId}`).toBeGreaterThan(run.to);
    }
  }
  return byRun;
}

const kindOf = (end: { readonly payload: unknown } | undefined): string | undefined =>
  (end?.payload as { error?: { kind?: string } } | undefined)?.error?.kind;

/**
 * What has to be true of what somebody was told of a run that the log has as `own`; `known` are the ids
 * of the events in all logs. `isPatient`: no call to the store failed, and none took longer than its
 * process waits.
 */
function expectTold(
  { events, runId, hasLeft, isBack, before = events, outcome, start }: Told,
  own: readonly StoredEvent[],
  {
    known,
    isPatient,
    isAwake,
  }: {
    readonly known: ReadonlySet<string | undefined>;
    readonly isPatient: boolean;
    readonly isAwake: boolean;
  },
): void {
  const last = events.at(-1);
  const end = last && isRunEndEnvelope(last) ? last : undefined;
  const others = (end ? events.slice(0, -1) : events).filter(({ name }) => name !== QUEUED);
  expect(others.filter(isRunEndEnvelope), `the end of ${runId}`).toEqual([]);

  /** It is told of the run from its own event on, which may have steered that (see `expectLog`). */
  const from = own.findIndex((event) => workOf(event) === start.plan.id);
  const inLog = own.map(({ meta }) => meta.eventId);
  // What steers is in a run that failed when the store said too late that it has it (see
  // `expectLog`). And what the runtime says of a run is told also when it cannot be stored.
  const isLate = (event: Envelope): boolean =>
    workOf(event) !== undefined &&
    !inLog.includes(event.meta.eventId) &&
    known.has(event.meta.eventId);
  const kept = isPatient
    ? others
    : others.filter((it) => !it.name.startsWith('m4trix:') && !isLate(it));
  const places = kept.map(({ meta }) => inLog.indexOf(meta.eventId));
  // An event that the store has, and did not say so, is told late: once its reader looks there. Who
  // leaves right after that one, and comes back, is told once more what the log has after it.
  const told = kept.filter((event) => before.includes(event)).length;
  // That it has begun a detached run is said by each process that carries a run on, with one id. The
  // one that was silent for too long may say so before it has read what came in between.
  const isCarriedOn = own.some(({ name }) => name === 'm4trix:run.recovered');
  const isSaidTwice =
    isCarriedOn && others.some(({ meta }) => meta.eventId?.startsWith('started:'));
  const parts = [places.slice(0, told), places.slice(told)].map((part) =>
    isSaidTwice ? part.sort((a, b) => a - b) : part,
  );
  expect(parts, `what was told of ${runId}`).toEqual(
    isPatient
      ? parts.map((part, i) => part.map((_, j) => from + i * told + j))
      : parts.map((part) => [...new Set(part)]),
  );
  const unknown = kept.filter((_, i) => places[i] === -1);
  expect(unknown, `what was told of ${runId} and is not in its log`).toEqual([]);
  if (hasLeft) return;

  if (!end) {
    // It could not be read, so the stream is over without an end: its client is to come back.
    expect(isBack && !(isPatient && isAwake), `an end of ${runId}`).toBe(true);
    return;
  }
  const kind = kindOf(end);
  // What nobody could store or read is said to be so. And one that sleeps knows nothing better.
  // Nor does one whose store took so long to keep the end that another process has ended the run, or
  // carried it on.
  const isUnsure =
    kind === 'store-error' ||
    (isBack && kind === 'run-unavailable') ||
    (end.meta.eventId === undefined && (kindOf(own.at(-1)) === 'abandoned' || isCarriedOn));
  if (others.length === 0 || !isPatient || isUnsure || !isAwake) return;
  expect(end.name, `the end of ${runId}`).toBe(own.at(-1)?.name);
  if (outcome) expect(end.name, `the outcome of ${runId}`).toBe(`m4trix:run.${outcome.status}`);
}

/** What came of all of it, in all schedules. */
const seen = {
  lost: 0,
  refused: 0,
  abandoned: 0,
  carriedOn: 0,
  duplicates: 0,
  steered: 0,
  steeredAgain: 0,
  withdrawn: 0,
  reported: 0,
  reportedOfAbandoned: 0,
  failed: 0,
  waited: 0,
  left: 0,
  back: 0,
};

const seeds = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
/** With and without `recovery`. */
const SEEDS = [
  ...seeds(1, 30).map((seed) => [seed, false] as const),
  ...seeds(31, 15).map((seed) => [seed, true] as const),
];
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

  const timeout = 30_000;
  test.each(SEEDS)(
    'are the runs of one (seed %i, recovery: %s)',
    { timeout },
    async (seed, recovery) => {
      const random = randomFrom(seed);
      const failures = seed % 3 === 0 ? 0.05 : 0;
      const truth = createTruth();
      const here = await startProcess(truth, random, { failures, recovery });
      const there = await startProcess(truth, random, { failures, recovery });
      /** One that sleeps until the other one is done with everything. */
      const sleeper = seed % 4 === 0 ? there : undefined;
      let isAsleep = sleeper !== undefined;

      const byKey = new Map<string, Start>();
      const drawStart = (own: Random, i: number): Start => {
        const start = { plan: drawPlan(own), contextId: own.oneOf(CONVERSATIONS) };
        if (own.chance(0.5)) return { ...start, ...(own.chance(0.5) && { runId: `run-${i}` }) };
        // The same words are another key when a client sends them.
        const key = { idempotencyKey: `key-${own.upTo(3)}`, isKeySent: own.chance(0.4) };
        const known = byKey.get(JSON.stringify(key));
        if (known) return known;
        const first = { ...start, ...key, ...(own.chance(0.3) && { runId: `run-${i}` }) };
        byKey.set(JSON.stringify(key), first);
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
        const { runId } = start;
        if (runId && own.chance(0.4)) {
          void sleep(own.upTo(300)).then(() => cancelIn(own.oneOf([here, there]).app, runId));
        }
        let move = (): void => {};
        const hasMoved = new Promise<void>((resolve) => {
          move = resolve;
        });
        return { process: both[0], hasMoved, told: begin(both, own, start, move) };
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
      /**
       * Every conversation goes on, whatever was left in it. What the sleeper has sent before may get
       * into such a run, or interrupt it.
       */
      const goOnIn = (process: Process) =>
        letTimePass(
          Promise.all(
            CONVERSATIONS.map(async (contextId) => {
              const run = await process.app.start(Work.make({ plan: lastPlan() }), { contextId });
              const { status } = await run.outcome();
              if (!isAsleep) expect(status).toBe('completed');
            }),
          ),
          20,
        );
      if (sleeper) {
        // Who came back to the one that sleeps hears the rest when that is awake.
        const those = begun.filter(({ process }) => process === here);
        const telling = those.map(({ told, hasMoved }) => Promise.race([told, hasMoved]));
        await letTimePass(Promise.all(telling), 20);
        await goOnIn(here);
        sleeper.wakeUp();
        isAsleep = false;
      }
      const told = await letTimePass(Promise.all(begun.map(({ told }) => told)), 20);
      await goOnIn(there);
      await goOnIn(here);
      // Clients that left, and what is still to be written.
      await letTimePass(sleep(10 * LEASE), 20);

      // Nothing is left, but for asking whether there is a run to carry on.
      if (!recovery) expect(vi.getTimerCount()).toBe(0);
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
      const sweeper = { owner: 'sweeper', leaseMs: LEASE, network: 'random', limit: 1_000 };
      expect(await truth.store.runs.claim(sweeper)).toEqual([]);

      // The log is that of one process.
      const logs = await Promise.all(CONVERSATIONS.map(truth.log));
      const isPatient =
        failures === 0 && Math.min(here.storeTimeout, there.storeTimeout) > 5 * LEASE;
      const context = { said: [here.said, there.said], isPatient, recovery };
      const byRun = new Map(logs.flatMap((log) => [...expectLog(log, truth.opened, context)]));
      expect([...byRun.keys()].sort()).toEqual([...truth.opened.keys()].sort());
      const ids = logs.flat().map(({ meta }) => meta.eventId);
      expect(new Set(ids).size).toBe(ids.length);
      /** The run that has the event of each key. */
      const withKey = [
        ...[...truth.opened.values()].map((run) => [run.idempotencyKey, run.runId] as const),
        ...[...truth.taken.values()].map((run) => [run.idempotencyKey, run.by] as const),
      ].filter(([key]) => key !== undefined);
      const runOfKey = new Map(withKey);
      expect(runOfKey.size).toBe(withKey.length);

      // What steered is in the log once, and no agent got anything twice.
      const works = logs.flat().flatMap((event) => workOf(event) ?? []);
      const isIn = (runId: string, what: string): boolean =>
        byRun.get(runId)?.some((it) => (workOf(it) ?? reportedIn(it)) === what) ?? false;
      const all = [...here.got, ...there.got];
      // One that is taken when the run is lost goes to another run.
      const got = all.filter(({ runId, what }) => isIn(runId, what)).map(({ what }) => what);
      const isStored = ({ runId, what }: { runId: string; what: string }): boolean =>
        isIn(runId, what) || (!isPatient && works.includes(what));
      expect(all.filter((it) => !it.isTaken && !isStored(it))).toEqual([]);
      if (isPatient) expect(works.length, 'work in the log').toBe(new Set(works).size);
      if (!recovery) expect(got.length, 'work that agents got').toBe(new Set(got).size);
      for (const { by, start } of truth.taken.values()) {
        const inRun = byRun.get(by)?.filter(({ meta }) => meta.eventId === start?.meta.eventId);
        expect(inRun, `what has steered ${by}`).toHaveLength(1);
      }

      // The end of a detached run is told once, where that was begun.
      const reported = logs.flat().flatMap((event) => reportedIn(event) ?? []);
      expect(reported.length, 'reports').toBe(new Set(reported).size);
      // The store may have opened one after all that was refused.
      const refused = [...here.refused, ...there.refused];
      const detached = [...truth.opened.values()].filter(
        ({ data, start }) =>
          (data as RunData).origin && !refused.includes(start ? (workOf(start) ?? '') : ''),
      );
      const untold = here.counts().untold + there.counts().untold;
      expect(reported.length + untold, 'detached runs').toBeGreaterThanOrEqual(detached.length);
      if (isPatient) expect(untold).toBe(0);

      // Everybody was told what it says.
      expect(told).toHaveLength(STARTS);
      const known = new Set(logs.flat().map(({ meta }) => meta.eventId));
      expect([...truth.withdrawn].filter((id) => known.has(id))).toEqual([]);
      for (const it of told) {
        const own = byRun.get(it.runId ?? '') ?? [];
        if (!it.error) expectTold(it, own, { known, isPatient, isAwake: it.process !== sleeper });
        const { idempotencyKey, isKeySent, contextId } = it.start;
        if (idempotencyKey === undefined || it.events.length === 0 || own.length === 0) continue;
        const first = runOfKey.get(
          ledgerKeyOf(idempotencyKey, contextId, isKeySent ? 0 : undefined),
        );
        expect(first).toBe(it.runId);
      }

      const ends = logs.flat().filter(isRunEndEnvelope);
      const abandoned = ends.filter(isAbandoned).map(({ meta }) => meta.runId);
      expect(abandoned).toEqual(expect.arrayContaining([...here.ended, ...there.ended]));
      seen.lost += here.counts().lost + there.counts().lost;
      seen.refused += truth.refusals.count;
      seen.abandoned += abandoned.length;
      seen.carriedOn += logs.flat().filter(({ name }) => name === 'm4trix:run.recovered').length;
      seen.steered += [...byRun.values()].flatMap((own) =>
        own.slice(1).filter((event) => workOf(event) ?? reportedIn(event)),
      ).length;
      const takers = [...truth.taken.values()].map(({ by }) => by);
      seen.steeredAgain += told.filter(
        (it) => it.isDuplicate && takers.includes(it.runId as string),
      ).length;
      seen.withdrawn += truth.withdrawn.size;
      seen.reported += reported.length;
      seen.reportedOfAbandoned += ends.filter(
        (end) => isAbandoned(end) && reported.includes(end.meta.runId),
      ).length;
      seen.duplicates += told.filter(({ isDuplicate }) => isDuplicate).length;
      seen.failed += told.filter(({ error }) => error).length;
      seen.waited += told.filter(({ events }) => events.some(({ name }) => name === QUEUED)).length;
      seen.left += told.filter(({ hasLeft }) => hasLeft).length;
      seen.back += told.filter(({ isBack }) => isBack).length;

      await letTimePass(Promise.all([here.app.stop(), there.app.stop()]));
      // It does not wait for the answer when it has just asked for runs to carry on.
      if (recovery) await letTimePass(sleep(LEASE), 20);
      expect(vi.getTimerCount()).toBe(0);
      expect(unhandled).toEqual([]);
    },
  );
});
