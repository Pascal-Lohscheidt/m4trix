import { Schema as S } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent, type EventMeta } from './agent-network-event.js';
import type { FollowOptions } from './conversation-events.js';
import type { Envelope } from './envelope.js';
import { sseEventId } from './event-position.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { type ChildStartedPayload, isRunEndEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import type { RunHandle } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import type { BusyPolicy } from './when-busy.js';

/**
 * Runs begin, overlap or wait for each other, and end in one conversation, on two apps of a network,
 * and begin child runs in it and in conversations of their own, while readers follow it: some all the time, some that come
 * and go and come back after any event, some slowly. The store has an event for a while before it
 * says so, answers late, and fails now and then; another process writes to it, too. Whatever
 * happens, each reader gets what the store has after its position, in that order, once, and the
 * events of each run in the order in which they were published, tokens included.
 */

type Plan = {
  readonly steps: ReadonlyArray<'token' | 'note' | 'pause' | 'child' | 'child here'>;
  readonly child: Plan | undefined;
  readonly end: 'answer' | 'throw' | 'complete' | 'nothing';
};
const Work = AgentNetworkEvent.of('work', S.Struct({ n: S.Number, plan: S.Unknown }));
const Token = AgentNetworkEvent.of('token', S.Struct({ n: S.Number }), { transient: true });
const Note = AgentNetworkEvent.of('note', S.Struct({ n: S.Number }));
const Done = AgentNetworkEvent.of('done', S.Struct({ n: S.Number }));

const chat = 'a/chat';
const key = { namespace: 'anonymous', contextId: chat };
const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

const drawPlan = (random: Random, level = 0): Plan => ({
  steps: Array.from({ length: random.upTo(6) }, () =>
    random.oneOf([
      'token',
      'token',
      'note',
      'note',
      'pause',
      ...(level < 2 ? (['child', 'child here'] as const) : []),
    ]),
  ),
  child: level < 2 ? drawPlan(random, level + 1) : undefined,
  end: random.oneOf(['answer', 'answer', 'answer', 'throw', 'complete', 'nothing']),
});

/** A store that is slow and fails, but never as often in a row as makes a reader give up. */
function createStore(random: Random) {
  const inner = createInMemoryNetworkStore();
  let failures = 0;
  const late = async <A>(read: () => Promise<A>): Promise<A> => {
    if (random.chance(0.4)) await sleep(random.upTo(4));
    if (failures < 3 && random.chance(0.02)) {
      failures++;
      throw new Error('the store is away');
    }
    failures = 0;
    const result = await read();
    if (random.chance(0.4)) await sleep(random.upTo(4));
    return result;
  };
  const store: AgentNetworkStore = {
    ...onEachWrite(inner, async (_event, goOn) => {
      if (random.chance(0.4)) await sleep(random.upTo(4));
      await goOn();
      // It is there for everybody by now.
      if (random.chance(0.4)) await sleep(random.upTo(4));
    }),
    readContext: (where, options) => late(() => inner.readContext(where, options)),
    readRun: (where, runId) => late(() => inner.readRun(where, runId)),
  };
  return { store, inner };
}

const createNetwork = (store: AgentNetworkStore, whenBusy: BusyPolicy) =>
  AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('worker')
          .listensTo([Work])
          .emits([Work, Token, Note, Done])
          .logic(async ({ triggerEvent, emit, run, start, complete }) => {
            const plan = triggerEvent.payload.plan as Plan;
            let n = 1;
            for (const [index, step] of plan.steps.entries()) {
              if (step === 'token') emit(Token.make({ n: n++ }));
              if (step === 'note') void emit(Note.make({ n: n++ }));
              if (step === 'pause') await sleep(2);
              if (!step.startsWith('child')) continue;
              const where = step === 'child here' ? { contextId: chat } : {};
              const work = Work.make({ n: 0, plan: plan.child });
              if (index % 2 === 0) await start(work, where);
              else await run(work, { ...where, until: Done }).catch(() => {});
            }
            if (plan.end === 'answer') emit(Done.make({ n: n++ }));
            if (plan.end === 'throw') throw new Error('planned');
            if (plan.end === 'complete') complete();
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    },
    { store, whenBusy, logger: { warn: () => {}, error: () => {} } },
  );

/** What a reader got between coming and going. */
type Visit = {
  readonly after: string | undefined;
  /** How many events the conversation had when it came. */
  readonly had: number;
  readonly children: boolean;
  readonly events: Envelope[];
  /** It stayed to the end. */
  isLast: boolean;
  /** It was there from before the first run on, and never left. */
  readonly isSteady: boolean;
};

type Event = { readonly name: string; readonly meta: EventMeta };
const isIn = ({ meta }: Event): boolean => meta.contextId === chat;
/** Stored in the end. Of a run that is cancelled while it waits, nothing is. */
const isDurable = ({ name }: Event): boolean =>
  name !== Token.name && name !== RunLifecycleEvent.queued;
const idOf = ({ meta }: Event): string => meta.eventId as string;

/** One schedule; resolves with what every reader got, and what the store has in the end. */
async function play(seed: number) {
  const random = randomFrom(seed);
  const { store, inner } = createStore(random);
  const whenBusy = random.oneOf<BusyPolicy>(['parallel', 'queue', 'steer']);
  const network = createNetwork(store, whenBusy);
  // For runs that wait for an answer which never comes.
  const idleTimeout = '50 millis';
  const apps = (await Promise.all([
    network.start({ idleTimeout }),
    network.start({ idleTimeout }),
  ])) as [RunningNetwork, RunningNetwork];
  const stored = async () => (await inner.readContext(key)).events;
  const hasOutsiders = random.chance(0.4);
  const visits: Visit[] = [];
  const handles: RunHandle[] = [];
  let isOver = false;
  /** The id of the last event, once everything has happened. */
  let last: string | undefined;

  const visit = async (
    { after, children }: { readonly after?: EventMeta; readonly children: boolean },
    { isSteady, pause, stay }: { isSteady: boolean; pause: number; stay?: number },
  ): Promise<Visit> => {
    const had = (await stored()).length;
    const mine: Visit = {
      ...{ after: after?.eventId, had, children, isSteady },
      events: [],
      isLast: false,
    };
    visits.push(mine);
    // An SSE id says the same as a meta.
    const by: FollowOptions['after'] = after && random.chance(0.5) ? sseEventId(after) : after;
    const events = random.oneOf(apps).events({ contextId: chat }, { after: by, children });
    const iterator = events[Symbol.asyncIterator]();
    let isGone = false;
    const leaving =
      stay !== undefined &&
      sleep(stay).then(async () => {
        isGone = true;
        // Also while it waits.
        if (random.chance(0.5)) await iterator.return?.();
      });
    while (!isGone) {
      const next = await iterator.next();
      if (next.done) break;
      mine.events.push(next.value);
      mine.isLast = idOf(next.value) === last;
      if (mine.isLast) break;
      if (pause > 0) await sleep(random.upTo(pause));
    }
    await iterator.return?.();
    if (!mine.isLast) await leaving;
    return mine;
  };

  const read = async (index: number): Promise<void> => {
    if (index < 2) {
      await visit({ children: index === 1 }, { isSteady: true, pause: 0 });
      return;
    }
    const children = random.chance(0.5);
    const pause = random.oneOf([0, 0, 3]);
    await sleep(random.upTo(30));
    /** Its position: the last event of the conversation it had. */
    let after: EventMeta | undefined;
    for (;;) {
      if (!after && random.chance(0.6)) {
        const events = await stored();
        after = events[random.upTo(events.length)]?.meta;
      }
      const isStaying = isOver;
      const stay = isStaying ? undefined : 1 + random.upTo(40);
      const { events, isLast } = await visit({ after, children }, { isSteady: false, pause, stay });
      if (isLast || isStaying) return;
      const inStore = new Set((await stored()).map(idOf));
      const had = events.filter((event) => isIn(event) && inStore.has(idOf(event)));
      after = had[had.length - 1]?.meta ?? after;
      await sleep(random.upTo(10));
    }
  };
  const readers = Promise.all(Array.from({ length: 6 }, (_, index) => read(index)));

  const start = async (plan: Plan): Promise<RunHandle> => {
    const run = await random.oneOf(apps).start(Work.make({ n: 0, plan }), { contextId: chat });
    handles.push(run);
    return run;
  };
  const runs = Array.from({ length: 2 + random.upTo(4) }, async () => {
    await sleep(random.upTo(60));
    const run = await start(drawPlan(random));
    if (random.chance(0.1)) await run.cancel();
    await run.outcome();
  });
  const outsiders = Array.from({ length: hasOutsiders ? 5 : 0 }, async (_, index) => {
    await sleep(random.upTo(60));
    const id = `outside-${index}`;
    const meta = { runId: id, contextId: chat, eventId: id };
    await inner.append(key, { name: 'note', meta, payload: { n: 1 } });
  });
  await Promise.all([...runs, ...outsiders]);
  isOver = true;
  // One more, which tells the readers also of what others wrote last.
  await (await start({ steps: [], child: undefined, end: 'nothing' })).outcome();
  const all = await stored();
  last = idOf(all[all.length - 1] as StoredEvent);
  return { network, apps, visits, handles, stored: all, inner, hasOutsiders, readers, whenBusy };
}

/** The numbers of the events of each run, in the order they came. */
function numbersByRun(events: ReadonlyArray<Envelope>): Map<string, number[]> {
  const numbers = new Map<string, number[]>();
  for (const { name, meta, payload } of events) {
    if (name.startsWith('m4trix:')) continue;
    const ofRun = numbers.get(meta.runId) ?? [];
    numbers.set(meta.runId, ofRun);
    ofRun.push((payload as { n: number }).n);
  }
  return numbers;
}

async function check(seed: number): Promise<void> {
  const played = await play(seed);
  const { network, apps, visits, handles, stored, inner, hasOutsiders, readers, whenBusy } = played;
  const ids = stored.map(idOf);
  const begun = new Set(stored.map(({ meta }) => meta.runId));
  // Who has had everything by now waits for more: that ends with the apps.
  await Promise.all(apps.map((app) => app.stop()));
  await readers;

  for (const { after, had, children, events, isLast, isSteady } of visits) {
    const own = events
      .filter((event) => isIn(event) && isDurable(event) && begun.has(event.meta.runId))
      .map(idOf);
    // Exactly what the store has after the position, as far as it stayed.
    let from = after === undefined ? had : ids.indexOf(after) + 1;
    const [first] = own;
    if (after === undefined && first !== undefined) {
      from = ids.indexOf(first);
      // "Now" is no later than the call, but for what others wrote while the store was asked.
      if (!hasOutsiders) expect(from).toBeLessThanOrEqual(had);
    }
    const stayed = isLast || isSteady;
    expect(own).toEqual(ids.slice(from, stayed ? undefined : from + own.length));

    const all = events.map(idOf);
    expect(new Set(all).size).toBe(all.length);
    // What steers begins its numbers anew in the run that takes it.
    for (const numbers of whenBusy === 'steer' ? [] : numbersByRun(events).values()) {
      expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    }
    if (!children) {
      expect(events.every(isIn)).toBe(true);
      continue;
    }
    // A child run that began meanwhile comes whole, between its beginning and its end.
    for (const [at, { name, payload }] of events.entries()) {
      if (name !== RunLifecycleEvent.childStarted) continue;
      const { runId, contextId } = payload as ChildStartedPayload;
      if (contextId === chat) continue;
      const end = events.findIndex(
        (event) =>
          event.name === RunLifecycleEvent.childEnded &&
          (event.payload as ChildStartedPayload).runId === runId,
      );
      const places = events.flatMap(({ meta }, place) => (meta.runId === runId ? [place] : []));
      expect(places.every((place) => place > at && (end < 0 || place < end))).toBe(true);
      if (end < 0) continue;
      const ofRun = places.map((place) => events[place] as Envelope).filter(isDurable);
      const inStore = await inner.readRun({ namespace: 'anonymous', contextId }, runId);
      expect(ofRun.map(idOf)).toEqual(inStore.map(idOf));
    }
    if (!isSteady || whenBusy === 'steer') continue;
    // Who was always there has every token, too: as many as the handle of each run.
    const seen = numbersByRun(events);
    for (const handle of handles) {
      const expected: Envelope[] = [];
      for await (const event of handle.events({ children: true })) expected.push(event);
      for (const [runId, numbers] of numbersByRun(expected)) {
        expect(seen.get(runId)).toEqual(numbers);
      }
      expect(isRunEndEnvelope(expected[expected.length - 1] as Envelope)).toBe(true);
    }
  }
  // Nobody is left.
  const registry = network.getRunRegistry();
  await vi.waitFor(() => expect(registry.watchers()).toBe(0));
  expect(registry.size()).toBe(0);
}

const SEEDS = 60;
const AT_ONCE = 10;

describe('any schedule', () => {
  test.each(
    Array.from({ length: SEEDS / AT_ONCE }, (_, index) => index * AT_ONCE + 1),
  )('from seed %i on: each reader has what the store has after its position, once', async (first) => {
    await Promise.all(
      Array.from({ length: AT_ONCE }, async (_, index) => {
        try {
          await check(first + index);
        } catch (error) {
          throw Object.assign(new Error(`seed ${first + index}: ${error}`), { cause: error });
        }
      }),
    );
  }, 30_000);
});
