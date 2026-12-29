import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream, type SseProxyHandle } from '../io/proxy-consumer.js';
import type { ExposedStream } from '../io/types.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent, type EventMeta } from './agent-network-event.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { NetworkStoppedError, RunEndedError } from './run-errors.js';
import { isRunEndEnvelope, type RunOutcome } from './run-lifecycle.js';
import type { RunHandle } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * Many runs at once, with random cancels, leaving clients, slow readers and a stop in the middle.
 * What happens to a run is drawn from a fixed seed; how it interleaves is up to the timers. Whatever
 * it is, each run that started ends exactly once, and nothing of it is left behind.
 */

const Task = S.Literals(['answer', 'throw', 'complete', 'wait', 'approve']);
const Asked = AgentNetworkEvent.of(
  'asked',
  S.Struct({ task: Task, steps: S.Number, pause: S.Number }),
);
const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
const Checked = AgentNetworkEvent.of('checked', S.Struct({ n: S.Number }));
const Token = AgentNetworkEvent.of('token', S.Struct({ n: S.Number }), { transient: true });
const Approval = AgentNetworkEvent.of('approval', S.Struct({}));
const Approved = AgentNetworkEvent.of('approved', S.Struct({}));
const Answered = AgentNetworkEvent.of('answered', S.Struct({}));

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const worker = Agent.of('worker')
  .listensTo([Asked])
  .emits([Step, Token, Approval, Answered])
  .logic(async ({ triggerEvent, emit, ask, complete, signal }) => {
    const { task, steps, pause } = triggerEvent.payload;
    for (let n = 0; n < steps; n++) {
      emit(Token.make({ n }));
      const checked = ask(Step.make({ n }), Checked);
      // Not every ask is waited for.
      if (n % 2 === 0) await checked;
      else checked.catch(() => {});
      await sleep(pause);
    }
    if (task === 'throw') throw new Error('failed on purpose');
    if (task === 'complete') complete();
    if (task === 'answer') emit(Answered.make({}));
    if (task === 'approve') {
      await ask(Approval.make({}), Approved);
      emit(Answered.make({}));
    }
    if (task === 'wait' && !signal.aborted) {
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
    }
  });

const checker = Agent.of('checker')
  .listensTo([Step])
  .emits([Checked], { reply: true })
  .concurrency(3)
  .logic(async ({ triggerEvent, emit }) => {
    await sleep(triggerEvent.payload.n % 3);
    emit(Checked.make(triggerEvent.payload));
  });

/** A network whose store answers when it likes, and notes what it stored, in order. */
function createNetwork(random: Random) {
  const inner = createInMemoryNetworkStore();
  const stored = new Map<string, StoredEvent[]>();
  const store = onEachWrite(inner, async (event, goOn) => {
    if (random.chance(0.3)) await sleep(random.upTo(3));
    if (!(await goOn())) return;
    const { runId } = event.meta;
    stored.set(runId, [...(stored.get(runId) ?? []), event]);
  });
  const network = AgentNetwork.setup(
    ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(worker).subscribe(mainChannel).publishTo(mainChannel).publishTo(client);
      registerAgent(checker).subscribe(mainChannel).publishTo(mainChannel);
      endsOn(Answered);
    },
    // How they wait for each other has a spec of its own (`when-busy.random`).
    { store, whenBusy: 'parallel' },
  );
  return { network, stored };
}

const draw = (random: Random) =>
  Asked.make({
    task: random.oneOf(['answer', 'answer', 'throw', 'complete', 'wait', 'approve']),
    steps: random.upTo(5),
    pause: random.upTo(4),
  });

/** What is checked once a run is over: how many of the calls to cancel or answer it said they did. */
type Fate = {
  readonly runId: string;
  readonly cancels: Array<Promise<boolean>>;
  readonly replies: Array<Promise<boolean>>;
};

/** Cancels the run at some time, or not; sometimes twice at a time, sometimes again later. */
function maybeCancel(random: Random, fate: Fate, cancel: () => Promise<boolean>): Promise<void> {
  const [after, again] = [random.upTo(30), random.upTo(10)];
  const [cancels, twice, later] = [random.chance(0.5), random.chance(0.5), random.chance(0.3)];
  return (async () => {
    if (!cancels) return;
    await sleep(after);
    fate.cancels.push(cancel());
    if (twice) fate.cancels.push(cancel());
    if (!later) return;
    await sleep(again);
    fate.cancels.push(cancel());
  })();
}

/** Answers the approval of `meta` twice at a time. */
async function approve(fate: Fate, reply: SseProxyHandle['reply'], meta: EventMeta): Promise<void> {
  const replies = [reply(meta, Approved.make({})), reply(meta, Approved.make({}))];
  fate.replies.push(...replies);
  await Promise.all(replies);
}

/** A client that reads at its own pace, approves what it is asked, and may leave. */
function client(random: Random, fate: Fate, reply: SseProxyHandle['reply']) {
  const [pace, approves] = [random.upTo(3), random.chance(0.7)];
  const leaving = new AbortController();
  if (random.chance(0.3)) setTimeout(() => leaving.abort(), random.upTo(30));
  const names: string[] = [];
  return {
    signal: leaving.signal,
    names,
    read: async (stream: ExposedStream) => {
      for await (const event of stream) {
        names.push(event.name);
        if (event.name === 'approval' && approves) await approve(fate, reply, event.meta);
        await sleep(pace);
      }
    },
  };
}

/** One streamed request, from its start to the end of its response. */
async function request(random: Random, api: SseProxyHandle, runId: string, fates: Fate[]) {
  const fate: Fate = { runId, cancels: [], replies: [] };
  const visitor = client(random, fate, api.reply);
  const body = JSON.stringify(draw(random).payload);
  const cancelling = maybeCancel(random, fate, () => api.cancel(runId));
  try {
    await api.createStream(
      {
        runId,
        contextId: `context-${random.upTo(3)}`,
        request: new Request('http://test/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: visitor.signal,
        }),
      },
      visitor.read,
    );
    fates.push(fate);
  } catch (error) {
    // Refused: the app had stopped.
    expect(error).toBeInstanceOf(NetworkStoppedError);
  }
  await cancelling;
  await Promise.all(fate.cancels);
  // Whoever read to the end saw the end.
  if (visitor.names.some((name) => name.startsWith('m4trix:run.'))) {
    expect(visitor.names.at(-1)).toMatch(/^m4trix:run\./);
  }
}

/** One run of `app.start` or `app.run`, whatever becomes of it. */
async function own(random: Random, app: RunningNetwork, runId: string, fates: Fate[]) {
  const fate: Fate = { runId, cancels: [], replies: [] };
  const event = draw(random);
  const leaving = new AbortController();
  if (random.chance(0.3)) setTimeout(() => leaving.abort(), random.upTo(30));
  const cancelling = maybeCancel(random, fate, () => app.cancel(runId));
  const options = { runId, contextId: `context-${random.upTo(3)}`, signal: leaving.signal };
  const [waitsForAnswer, readers, pace] = [random.chance(0.4), random.upTo(2), random.upTo(2)];

  const follow = async (run: RunHandle): Promise<RunOutcome> => {
    const reading = Array.from({ length: readers }, async () => {
      const names: string[] = [];
      for await (const { name, meta } of run.events()) {
        names.push(name);
        if (name === 'approval') await approve(fate, app.reply, meta);
        await sleep(pace);
      }
      expect(names.filter((name) => name.startsWith('m4trix:run.'))).toEqual([names.at(-1)]);
    });
    const outcome = await run.outcome();
    await Promise.all(reading);
    return outcome;
  };

  try {
    if (waitsForAnswer) {
      await app.run(event, { ...options, until: Answered });
      fates.push(fate);
    } else {
      const run = await app.start(event, options);
      fates.push(fate);
      const outcome = await follow(run);
      expect(['completed', 'failed', 'cancelled']).toContain(outcome.status);
    }
  } catch (error) {
    if (error instanceof RunEndedError) fates.push(fate);
    // Never started: the app had stopped, or the caller had left already.
    else if (!(error instanceof NetworkStoppedError)) expect(error).toBe(leaving.signal.reason);
  }
  await cancelling;
  await Promise.all(fate.cancels);
}

/** Every run that started ended once, with that event as its last one. */
async function expectEnds(fates: Fate[], stored: Map<string, StoredEvent[]>): Promise<void> {
  const started = new Set(fates.map(({ runId }) => runId));
  expect(started.size).toBe(fates.length);
  // Nothing is stored of a run that was refused.
  expect([...stored.keys()].filter((runId) => !started.has(runId))).toEqual([]);
  for (const { runId, cancels, replies } of fates) {
    const events = stored.get(runId);
    // Cancelled in the moment it was started: it never began.
    if (!events) continue;
    const ends = events.filter(isRunEndEnvelope);
    expect(ends, runId).toHaveLength(1);
    expect(events.at(-1), runId).toBe(ends[0]);
    const cancelled = (await Promise.all(cancels)).filter(Boolean);
    const { reason } = ends[0]?.payload as { reason?: string };
    expect(cancelled, `${runId}: ${reason}`).toHaveLength(reason === 'requested' ? 1 : 0);
    // One answer to what was asked once; whoever was told `false` left nothing in the run.
    const answered = (await Promise.all(replies)).filter(Boolean).length;
    expect(answered, runId).toBeLessThanOrEqual(1);
    expect(events.filter(({ name }) => name === 'approved')).toHaveLength(answered);
  }
}

const SEEDS = [1, 2, 3, 5, 8, 13, 21, 34];
const RUNS = 40;

describe('random runs', () => {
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

  test.each(SEEDS)('on network.start(), stopped in the middle (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const { network, stored } = createNetwork(random);
    const app = await network.start({ mailboxCapacity: random.oneOf([1, 2, 16]) });
    const api = app.expose(registerSSEStream({ triggerEvents: [Asked], reconnectWindow: 0 }));
    const fates: Fate[] = [];
    const drain = random.oneOf([0, 5, 30]);
    let begun = 0;
    let halfway = (): void => {};
    const middle = new Promise<void>((resolve) => {
      halfway = resolve;
    });

    const runs = Array.from({ length: RUNS }, async (_, i) => {
      await sleep(random.upTo(50));
      if (++begun === RUNS / 2) halfway();
      const each = randomFrom(seed * 1_000 + i);
      const runId = `run-${i}`;
      return i % 3 === 0 ? request(each, api, runId, fates) : own(each, app, runId, fates);
    });
    await middle;
    const stopping = app.stop({ drain });
    await sleep(random.upTo(10));
    await Promise.all([app.stop({ drain }), stopping]);

    // Everything is over once it resolved, but for clients that read on.
    expect(network.getRunRegistry().size()).toBe(0);
    await Promise.all(runs);
    await sleep(5);

    // Both kinds of runs took place: some ended, some were refused.
    expect(fates.length).toBeGreaterThan(RUNS / 4);
    expect(fates.length).toBeLessThan(RUNS);
    await expectEnds(fates, stored);
    expect(network.getRunRegistry().size()).toBe(0);
    expect(inspectEventPlane(app.plane)).toMatchObject({
      activeRuns: 0,
      mailboxes: 0,
      outboxes: 0,
      pendingEvents: 0,
    });
    expect(unhandled).toEqual([]);
  });

  test.each(SEEDS)('on network.expose(), a plane per request (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const { network, stored } = createNetwork(random);
    const api = network.expose(
      registerSSEStream({ triggerEvents: [Asked], reconnectWindow: 0, maxDuration: 150 }),
    );
    const fates: Fate[] = [];

    await Promise.all(
      Array.from({ length: RUNS }, async (_, i) => {
        await sleep(random.upTo(50));
        await request(randomFrom(seed * 1_000 + i), api, `run-${i}`, fates);
      }),
    );
    await sleep(5);

    expect(fates).toHaveLength(RUNS);
    await expectEnds(fates, stored);
    expect(network.getRunRegistry().size()).toBe(0);
    expect(unhandled).toEqual([]);
  });
});
