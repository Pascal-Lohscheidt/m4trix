// @vitest-environment node
import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './plane-internals.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { NetworkStoppedError, RunIdInUseError } from './run-errors.js';
import { isRunEndEnvelope, type RunOutcome } from './run-lifecycle.js';
import type { RunHandle } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { createTalk } from './when-busy.spec-helper.js';

/**
 * Many messages into few conversations at random moments, most of them steering. Their agents take
 * from the inbox or do not, runs end in every way there is, messages and runs are cancelled, clients
 * leave, an app stops in the middle, runs use up their budget, and the store is slow and fails now
 * and then. Whatever happens:
 *
 * - a message is in the store once, or not at all if it was cancelled before anybody had it;
 * - each agent that listens to it handles it once: as its event, or by taking it;
 * - it is where the agent took it: after what that had emitted by then, before what it emits next;
 * - its `start` resolves with the run that has it;
 * - those that steer are read in the order they came;
 * - a run that has used up its budget gets no other one;
 * - in the end nobody is in a conversation, and nobody waits.
 */

type Step = { readonly pause: number; readonly does: 'emit' | 'take all' | 'take some' };
type Plan = {
  readonly steps: ReadonlyArray<Step>;
  readonly end: 'nothing' | 'done' | 'complete' | 'throw' | 'wait' | 'spend';
};
/** What each agent does with a message. */
type Plans = { readonly [agentId: string]: Plan };

const payload = S.Struct({ id: S.String, plans: S.Unknown });
const Message = AgentNetworkEvent.of('message', payload);
const Note = AgentNetworkEvent.of('note', payload);
/** What an agent says: `did` identifies it. */
const Did = AgentNetworkEvent.of('did', S.Struct({ did: S.String }));
const Done = AgentNetworkEvent.of('done', S.Struct({}));

const AGENTS = {
  /** Handles one at a time. */
  writer: { listensTo: ['message', 'note'], parallel: 1 },
  helper: { listensTo: ['message'], parallel: 2 },
  /** Has nothing to do most of the time. */
  clerk: { listensTo: ['note'], parallel: 1 },
} as const;
const CONVERSATIONS = ['a', 'b'] as const;
/** The tokens a run may use. */
const maxTokens = 100;
/** The second conversation is somebody's. */
const principalOf = (contextId: string | null | undefined) =>
  contextId === 'b' ? { id: 'ann' } : undefined;
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));
const idOf = (event: { readonly payload: unknown }) => (event.payload as { id: string }).id;

const drawPlan = (random: Random): Plan => ({
  steps: Array.from({ length: random.upTo(4) }, () => ({
    pause: random.upTo(4),
    does: random.oneOf(['emit', 'take all', 'take all', 'take some']),
  })),
  end: random.oneOf([
    ...(['nothing', 'nothing', 'nothing', 'nothing', 'nothing', 'nothing'] as const),
    ...(['done', 'complete', 'throw', 'wait', 'spend'] as const),
  ]),
});
const drawPlans = (random: Random): Plans => ({
  writer: drawPlan(random),
  helper: drawPlan(random),
  clerk: { steps: [], end: 'nothing' },
});

/** An agent has a message, as its event or because it took it. */
type Handled = {
  readonly agentId: string;
  readonly id: string;
  readonly runId: string;
  readonly isTaken: boolean;
};

type WorldOptions = {
  readonly failures: number;
  /** Whether it is `done` that completes a run, or that nothing is left to do. */
  readonly endsOnDone: boolean;
};

function createWorld(random: Random, { failures, endsOnDone }: WorldOptions) {
  const handled: Handled[] = [];
  /** For each invocation what it emitted and took, in that order, as far as that was to be stored. */
  const performed: Array<{ readonly runId: string; readonly ids: string[] }> = [];
  /** The ids of the messages that the store was asked to keep. */
  const written = new Set<string>();
  /** The runs that have used up their budget, with those that were written before that. */
  const spent = new Map<string, ReadonlySet<string>>();
  let isCalm = false;
  let storeErrors = 0;
  /** Called with the run of an agent that waits for ever: only an end from outside helps. */
  let onStuck = (_runId: string): void => {};
  const agents = Object.entries(AGENTS).map(([agentId, { listensTo, parallel }]) =>
    Agent.of(agentId)
      .listensTo(
        [Message, Note].filter(({ name }) => (listensTo as readonly string[]).includes(name)),
      )
      .emits([Did, Done])
      .parallel(parallel)
      .logic(async ({ triggerEvent, inbox, emit, complete, signal, reportUsage }) => {
        const { runId } = triggerEvent.meta;
        const plan = (triggerEvent.payload.plans as Plans)[agentId] as Plan;
        handled.push({ agentId, id: idOf(triggerEvent), runId, isTaken: false });
        const ids: string[] = [];
        performed.push({ runId, ids });
        const say = (): void => {
          const did = `${agentId} ${idOf(triggerEvent)} ${ids.length}`;
          ids.push(did);
          emit(Did.make({ did }));
        };
        for (const { pause, does } of plan.steps) {
          await sleep(pause);
          if (does !== 'emit') {
            // These have their place already.
            const areWritten = new Set(written);
            const mayTake = inbox.has();
            const taken = does === 'take all' ? inbox.take() : inbox.take([Message]);
            if (does === 'take all') expect(taken.length > 0).toBe(mayTake);
            for (const event of taken) {
              handled.push({ agentId, id: idOf(event), runId, isTaken: true });
              if (!areWritten.has(idOf(event))) ids.push(idOf(event));
            }
          }
          say();
        }
        if (plan.end === 'done') emit(Done.make({}));
        if (plan.end === 'complete') complete();
        if (plan.end === 'throw') throw new Error('failed on purpose');
        if (plan.end === 'spend') {
          reportUsage({ inputTokens: maxTokens, outputTokens: 1 });
          if (!spent.has(runId)) spent.set(runId, new Set(written));
          // What the run has already it may still take.
          for (const event of inbox.take()) {
            expect(written).toContain(idOf(event));
            handled.push({ agentId, id: idOf(event), runId, isTaken: true });
          }
          // An answer that is paid for counts.
          say();
          if (endsOnDone) emit(Done.make({}));
        }
        if (plan.end === 'wait' && !signal.aborted) {
          onStuck(runId);
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        }
      }),
  );
  const talk = createTalk({
    hasSpeaker: false,
    agents,
    endsOn: endsOnDone ? [Done] : [],
    beforeAppend: async (event) => {
      if (isMessage(event)) written.add(idOf(event));
      if (random.chance(0.4)) await sleep(random.upTo(4));
      if (isCalm || !random.chance(failures)) return;
      storeErrors += 1;
      throw new Error('the store is down');
    },
    setup: {
      logger: { warn: () => {}, error: () => {} },
      wiring: { ignore: ['unconsumed-event'] },
    },
  });
  /** The ids of the messages in the order they came into a conversation. */
  const came: string[] = [];
  const places = talk.network.getRunPlaces();
  const { claim } = places;
  vi.spyOn(places, 'claim').mockImplementation((request) => {
    came.push(request.meta.runId);
    return claim(request);
  });
  return {
    ...talk,
    handled,
    performed,
    spent,
    came,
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

const isMessage = ({ name }: { readonly name: string }) => name === 'message' || name === 'note';

/** What has to be true of the messages that are in the store. */
function expectEachHandledOnce({ stored, handled, performed, spent }: World) {
  const at = new Map<string, number>();
  const endOf = new Map<string, StoredEvent>();
  stored.forEach((event, index) => {
    const id = event.name === 'did' ? (event.payload as { did: string }).did : idOf(event);
    if (isRunEndEnvelope(event)) endOf.set(event.meta.runId, event);
    if (!isMessage(event) && event.name !== 'did') return;
    expect(at.has(id), `${id} is stored twice`).toBe(false);
    at.set(id, index);
  });
  for (const event of stored.filter(isMessage)) {
    const [id, { runId }] = [idOf(event), event.meta];
    const isWhole = (endOf.get(runId)?.payload as { reason?: string } | undefined)?.reason;
    for (const [agentId, { listensTo }] of Object.entries(AGENTS)) {
      const by = handled.filter((it) => it.id === id && it.agentId === agentId);
      const here = by.filter((it) => it.runId === runId);
      const expected = (listensTo as readonly string[]).includes(event.name) ? 1 : 0;
      const what = `${agentId} with ${id} in ${runId}: ${JSON.stringify(by)}`;
      expect(here.length, what).toBeLessThanOrEqual(expected);
      // Only a run that was cut short may leave something undone.
      if (isWhole === 'settled') expect(here.length, what).toBe(expected);
      // It was taken by a run that ended before the store had it, so that it began the next one.
      expect(
        by.every((it) => it.runId === runId || it.isTaken),
        what,
      ).toBe(true);
    }
  }
  for (const event of stored.filter(isMessage)) {
    const [id, { runId }] = [idOf(event), event.meta];
    const before = spent.get(runId);
    if (!before || before.has(id)) continue;
    // Its agent had it by then.
    const here = handled.filter((it) => it.id === id && it.runId === runId);
    expect(here, `${id} came into ${runId}, which had used up its budget`).toMatchObject([
      { isTaken: true },
    ]);
  }
  for (const { runId, ids } of performed) {
    const places = ids
      .filter((id) => stored[at.get(id) ?? -1]?.meta.runId === runId)
      .map((id) => at.get(id));
    expect(places, `${runId}: ${ids}`).toEqual([...places].sort((a, b) => Number(a) - Number(b)));
  }
}

/** Cancels the run, in whichever conversation it is. */
const cancelIn = (app: RunningNetwork, runId: string) =>
  Promise.all(
    CONVERSATIONS.map((contextId) => app.cancel(runId, { principal: principalOf(contextId) })),
  );

/** What came of the messages, in all worlds. */
const seen = {
  ...{ steered: 0, taken: 0, again: 0, began: 0, cancelled: 0, left: 0, storeErrors: 0, spent: 0 },
};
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
  expect(unhandled).toEqual([]);
});

const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);
const MESSAGES = 50;

describe('random messages into few conversations', () => {
  afterAll(() => {
    // Else it was too easy.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(0);
  });

  test.each(SEEDS)('are each handled once (seed %i)', async (seed) => {
    const random = randomFrom(seed);
    const world = createWorld(random, {
      failures: seed % 3 === 0 ? 0.03 : 0,
      endsOnDone: seed % 4 === 0,
    });
    const { network, stored } = world;
    // Where nothing comes any more, the run fails.
    const idleTimeout = seed % 4 === 0 ? ('10 millis' as const) : undefined;
    const timeouts = { idleTimeout, maxTokens };
    const [stopped, stays] = [await network.start(timeouts), await network.start(timeouts)];
    world.whenStuck((runId) => {
      void sleep(random.upTo(8)).then(() =>
        Promise.all([stopped, stays].map((app) => cancelIn(app, runId))),
      );
    });
    const api = network.expose(
      registerSSEStream({
        ...{ triggerEvents: [Message, Note], whenBusy: 'steer', reconnectWindow: 5 },
        auth: ({ request }) => ({
          allowed: true,
          principal: principalOf(request?.headers.get('chat')),
        }),
        ...timeouts,
      }),
    );
    /** The run that a start has resolved with, by the id of its message; and those that got none. */
    const runOf = new Map<string, string>();
    const without = new Set<string>();
    const steers = new Set<string>();

    const send = async (own: Random, id: string): Promise<void> => {
      await sleep(own.upTo(60));
      const type = own.chance(0.7) ? Message : Note;
      const event = type.make({ id, plans: drawPlans(own) });
      const contextId = own.oneOf(CONVERSATIONS);
      const how = own.oneOf(['start', 'start', 'request']);
      const app = own.oneOf([stopped, stays]);
      if (own.chance(0.15)) void sleep(own.upTo(20)).then(() => cancelIn(stays, id));
      if (how === 'request') {
        steers.add(id);
        const gone = new AbortController();
        const leavesAfter = own.chance(0.2) ? own.upTo(4) : undefined;
        const events: Envelope[] = [];
        const request = new Request('http://test/', {
          method: 'POST',
          body: JSON.stringify({ name: event.name, payload: event.payload }),
          headers: { 'content-type': 'application/json', chat: contextId },
          signal: gone.signal,
        });
        await api.createStream({ runId: id, contextId, request }, async (stream) => {
          if (leavesAfter === 0) gone.abort();
          for await (const it of stream) {
            events.push(it);
            if (events.length === leavesAfter) return gone.abort();
          }
        });
        const isGone = gone.signal.aborted;
        const own_ = events.filter((it) => isMessage(it) && idOf(it) === id);
        if (isGone) seen.left += 1;
        else expect(events.filter(isRunEndEnvelope), id).toHaveLength(1);
        if (own_[0]) runOf.set(id, own_[0].meta.runId);
        else if (!isGone) without.add(id);
        // The event comes first, after the word that it waits.
        const first = events.find(({ name }) => name !== 'm4trix:run.queued');
        if (first && !isRunEndEnvelope(first)) expect(first, id).toBe(own_[0]);
        return;
      }
      const policy = own.oneOf([
        ...(['steer', 'steer', 'steer', 'steer', 'steer', 'steer'] as const),
        ...(['queue', 'interrupt'] as const),
      ]);
      if (policy === 'steer') steers.add(id);
      let handle: RunHandle;
      try {
        const principal = principalOf(contextId);
        handle = await app.start(event, { contextId, principal, runId: id, whenBusy: policy });
      } catch (error) {
        const isKnown = error instanceof NetworkStoppedError || error instanceof RunIdInUseError;
        expect(isKnown, `${error}`).toBe(true);
        without.add(id);
        return;
      }
      const events: Envelope[] = [];
      for await (const it of handle.events()) events.push(it);
      const outcome: RunOutcome = await handle.outcome();
      expect(events.at(-1)?.name, id).toBe(`m4trix:run.${outcome.status}`);
      const isThere = events.some((it) => isMessage(it) && idOf(it) === id);
      if (isThere) runOf.set(id, handle.runId);
      else {
        expect(outcome.status, id).not.toBe('completed');
        without.add(id);
      }
    };
    const sending = Array.from({ length: MESSAGES }, (_, i) =>
      send(randomFrom(seed * 1_000 + i), `m${i}`),
    );
    await sleep(40);
    await stopped.stop({ drain: random.oneOf([0, 10]) });
    await Promise.all(sending);
    world.calmDown();
    await world.expectNothingLeft();
    expect(inspectEventPlane(stays.plane)).toMatchObject({
      ...{ activeRuns: 0, mailboxes: 0, outboxes: 0, pendingEvents: 0 },
    });
    await stays.stop();

    expectEachHandledOnce(world);
    const messages = stored.filter(isMessage);
    const storedIn = new Map(messages.map((event) => [idOf(event), event.meta.runId]));
    for (const [id, runId] of runOf) {
      // One that the store did not take is told to those who watch its run, which fails with it.
      if (storedIn.has(id)) expect(runId, `the run of ${id}`).toBe(storedIn.get(id));
    }
    for (const id of without) expect(storedIn.has(id), `${id} has no run`).toBe(false);

    // Those that steer, in the order they came, each kind for itself: they have the same readers.
    for (const contextId of CONVERSATIONS) {
      for (const name of ['message', 'note']) {
        const read = messages
          .filter((event) => event.name === name && event.meta.contextId === contextId)
          .map(idOf)
          .filter((id) => steers.has(id));
        const order = world.came.filter((id) => read.includes(id));
        expect(read, `${name} in ${contextId}`).toEqual(order);
      }
    }
    for (const [id, runId] of storedIn) {
      if (runId !== id) seen.steered += 1;
      else if (steers.has(id)) seen.began += 1;
    }
    seen.taken += world.handled.filter(({ isTaken }) => isTaken).length;
    seen.again += world.handled.filter(({ id, runId }) => storedIn.get(id) !== runId).length;
    seen.cancelled += without.size;
    seen.storeErrors += world.storeErrors();
    seen.spent += world.spent.size;
  });
});

describe('a message that comes the moment the run ends', () => {
  const ENDS = ['nothing', 'done', 'complete', 'throw', 'cancel', 'spend', 'spend, done'] as const;
  /** By how much one comes before the other: turns of the event loop, and then microtasks. */
  const TURNS = [0, 1, 2, 3];
  const TICKS = Array.from({ length: 12 }, (_, i) => i);
  const DELAYS = [0, 5];
  const ticks = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) await Promise.resolve();
  };
  const moments = TURNS.flatMap((turns) =>
    TICKS.flatMap((tick) =>
      [true, false].map((isEndFirst) => ({
        isEndFirst,
        what: `${turns} turns and ${tick} ticks ${isEndFirst ? 'after' : 'before'}`,
        pass: async (): Promise<void> => {
          for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
          await ticks(tick);
        },
      })),
    ),
  );

  test.each(ENDS)('is handled once, however that falls (%s)', { timeout: 30_000 }, async (end) => {
    let delay = 0;
    /** When the agent looks into its inbox: before it ends the run, or after that. */
    let takes: 'never' | 'before' | 'after' = 'never';
    let letGo = (): void => {};
    const handled: Array<{ readonly id: string; readonly runId: string; readonly how: string }> =
      [];
    const reader = Agent.of('reader')
      .listensTo([Message])
      .emits([Did, Done])
      .logic(async ({ triggerEvent, inbox, emit, complete, reportUsage }) => {
        const { runId } = triggerEvent.meta;
        const id = idOf(triggerEvent);
        handled.push({ id, runId, how: 'event' });
        if (!id.startsWith('first')) return;
        await new Promise<void>((resolve) => {
          letGo = resolve;
        });
        const take = (): void => {
          for (const event of inbox.take()) handled.push({ id: idOf(event), runId, how: 'taken' });
        };
        if (takes === 'before') take();
        if (end.startsWith('spend')) reportUsage({ inputTokens: maxTokens, outputTokens: 1 });
        emit(Did.make({ did: id }));
        if (end.endsWith('done')) emit(Done.make({}));
        if (end === 'complete') complete();
        if (takes === 'after') take();
        if (end === 'throw') throw new Error('failed on purpose');
      });
    const talk = createTalk({
      hasSpeaker: false,
      agents: [reader],
      beforeAppend: () => ticks(delay),
      setup: { logger: { warn: () => {}, error: () => {} } },
    });
    const app = await talk.network.start({ maxTokens });
    const until = end.endsWith('done') ? Done : undefined;
    const came = { steered: 0, taken: 0, again: 0, began: 0 };
    let count = 0;
    for (delay of DELAYS) {
      for (takes of ['never', 'before', 'after'] as const) {
        for (const { isEndFirst, pass, what: when } of moments) {
          count += 1;
          const [contextId, id] = [`c${count}`, `second ${count}`];
          const what = `delay ${delay}, takes ${takes}, ${when}`;
          talk.stored.length = 0;
          handled.length = 0;
          letGo = () => {};
          const plans = {};
          const first = await app.start(Message.make({ id: `first ${count}`, plans }), {
            ...{ contextId, until },
          });
          await vi.waitFor(() => expect(handled).toHaveLength(1), { interval: 0 });
          let over: Promise<unknown> = Promise.resolve();
          const endIt = (): void => {
            if (end === 'cancel') over = first.cancel();
            else letGo();
          };
          const send = () =>
            app.start(Message.make({ id, plans }), { contextId, whenBusy: 'steer' });
          let sending: ReturnType<typeof send> | undefined;
          if (isEndFirst) endIt();
          else sending = send();
          await pass();
          if (!isEndFirst) endIt();
          const second = await (sending ?? send());
          await second.outcome();
          await first.outcome();
          await over;

          const inStore = talk.stored.filter((event) => isMessage(event) && idOf(event) === id);
          expect(
            inStore.map(({ meta }) => meta.runId),
            what,
          ).toEqual([second.runId]);
          const [here, elsewhere] = [true, false].map((isHere) =>
            handled.filter((it) => it.id === id && (it.runId === second.runId) === isHere),
          );
          const isSteered = second.runId === first.runId;
          // Of a run that is stopped the agents hear nothing more.
          if (!(end === 'cancel' && isSteered)) expect(here, what).toHaveLength(1);
          expect(
            elsewhere?.every(({ how }) => how === 'taken'),
            what,
          ).toBe(true);
          came[isSteered ? 'steered' : 'began'] += 1;
          came.taken += here?.[0]?.how === 'taken' ? 1 : 0;
          came.again += elsewhere?.length ?? 0;
        }
      }
    }
    await talk.expectNothingLeft();
    await app.stop();
    // It has met the end of the run from all sides.
    expect(came.began).toBeGreaterThan(0);
    if (end !== 'cancel') expect(came.taken).toBeGreaterThan(0);
    if (end === 'done' || end === 'complete') expect(came.again).toBeGreaterThan(0);
  });
});
