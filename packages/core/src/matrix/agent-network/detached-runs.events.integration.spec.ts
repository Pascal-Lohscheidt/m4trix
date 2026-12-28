import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ChildRunEnded } from './child-run-ended.js';
import {
  Build,
  Built,
  build,
  createDoors,
  createWorkshop,
  order,
} from './detached-runs.spec-helper.js';
import type { Envelope } from './envelope.js';
import { storeKeyOf } from './history.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import { type ChildEndedPayload, isRunEndEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import { Said, Say, say } from './when-busy.spec-helper.js';

/** The events of detached runs, for who follows the conversation they belong to (`app.events`). */

const contextId = 'c';
const { queued, childStarted, childEnded, completed, cancelled } = RunLifecycleEvent;

type Workshop = Awaited<ReturnType<typeof createWorkshop>>;
const shops: Workshop[] = [];
const open = async (options?: Parameters<typeof createWorkshop>[0]): Promise<Workshop> => {
  const shop = await createWorkshop(options);
  shops.push(shop);
  return shop;
};
afterEach(async () => {
  for (const shop of shops.splice(0)) {
    await shop.app.stop();
    await shop.expectAllOver();
  }
});

/** Reads events until the app stops, or `stop` is called. */
function read(events: AsyncIterable<Envelope>) {
  const seen: Envelope[] = [];
  const iterator = events[Symbol.asyncIterator]();
  const done = (async () => {
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      seen.push(next.value);
    }
  })();
  return { seen, done, stop: async () => void (await iterator.return?.()) };
}

const idsOf = (events: ReadonlyArray<Envelope>) => events.map(({ meta }) => meta.eventId);
/** The names of events, with a mark for those of a run below the conversation. */
const labels = (events: ReadonlyArray<Envelope>): string[] =>
  events.map(({ name, meta, payload }) => {
    const { job, text } = payload as { readonly job?: string; readonly text?: string };
    const what = [name.replace('m4trix:', ''), text ?? job].filter(Boolean).join(' ');
    return meta.contextId === contextId ? what : `in it: ${what}`;
  });

/** Which events they are, so that a difference can be read. */
const named = (events: ReadonlyArray<Envelope>): string[] =>
  labels(events).map((label, index) => `${label} ${events[index]?.meta.eventId}`);

const whole = [
  'order a',
  'child.started',
  'ordered a',
  'run.completed',
  'in it: build a',
  'in it: built a',
  'in it: run.completed',
  'child.ended',
  'rang completed a',
  'run.completed',
];
const isOfBuild = (label: string): boolean => /^in it|^child/.test(label);

describe('who follows the conversation', () => {
  test('with children: true has all of a detached run, between its beginning and its report', async () => {
    const shop = await open();
    const { app } = shop;
    const having = read(app.events({ contextId }, { children: true }));
    const without = read(app.events({ contextId }));
    await app.start(order('a'), { contextId });
    await vi.waitFor(() => expect(labels(having.seen)).toContain('in it: build a'));
    shop.doors.open('a');
    await vi.waitFor(() => expect(having.seen).toHaveLength(whole.length));
    // The run it was begun in and the build go on at the same time: only the order of each is fixed.
    expect(labels(having.seen).sort()).toEqual([...whole].sort());
    expect(labels(having.seen).filter(isOfBuild)).toEqual(whole.filter(isOfBuild));
    await vi.waitFor(() =>
      expect(labels(without.seen)).toEqual(whole.filter((label) => !label.startsWith('in it'))),
    );

    // From any event on, the rest of it, once and in order.
    const inConversation = having.seen.filter(({ meta }) => meta.contextId === contextId);
    for (const { meta, name } of inConversation) {
      const late = read(app.events({ contextId }, { children: true, after: meta }));
      const log = idsOf(shop.inConversation(contextId));
      const rest = log.slice(log.indexOf(meta.eventId) + 1);
      const isTold = rest.some((id) => id?.startsWith('ended:'));
      const inIt = isTold ? shop.stored.filter(({ meta }) => meta.contextId !== contextId) : [];
      await vi.waitFor(() => expect(late.seen, name).toHaveLength(rest.length + inIt.length));
      const got = idsOf(late.seen);
      expect(got.filter((id) => rest.includes(id))).toEqual(rest);
      expect(got.filter((id) => !rest.includes(id))).toEqual(idsOf(inIt));
      if (isTold) {
        expect(got.indexOf(inIt.at(-1)?.meta.eventId)).toBeLessThan(
          got.findIndex((id) => id?.startsWith('ended:')),
        );
      }
      await late.stop();
    }
  });

  test('one that comes while it goes on, and nothing else does, has it as well', async () => {
    const shop = await open();
    const { app } = shop;
    const run = await app.start(order('a'), { contextId });
    await run.outcome();
    await shop.doors.reach('a');
    const last = shop.inConversation(contextId).at(-1) as Envelope;
    // After what it had: all of it, as nobody knows how much of it was seen. From now on: the rest.
    const after = read(app.events({ contextId }, { children: true, after: last.meta }));
    const fromNow = read(app.events({ contextId }, { children: true }));
    await vi.waitFor(() => expect(labels(after.seen)).toEqual(['in it: build a']));
    shop.doors.open('a');
    const rest = whole.slice(5);
    await vi.waitFor(() => expect(labels(after.seen)).toEqual(['in it: build a', ...rest]));
    await vi.waitFor(() => expect(labels(fromNow.seen)).toEqual(rest));
  });

  test.each([
    { what: 'has to wait', isTold: true },
    { what: 'never comes', isTold: false },
  ])('nothing comes twice when the report $what', async ({ isTold }) => {
    const doors = createDoors();
    const host = Agent.of('host')
      .listensTo([Say, ChildRunEnded])
      .logic(async ({ triggerEvent, signal }) => {
        if (triggerEvent.name === 'say') await doors.pass(triggerEvent.payload.text, signal);
      });
    const agents = isTold ? [host] : [];
    const shop = await open({ hasBell: false, hasSpeaker: false, agents });
    const { app } = shop;
    const reading = read(app.events({ contextId }, { children: true }));
    await app.start(order('a'), { contextId });
    const { runId } = await shop.buildOf('a');
    if (isTold) {
      await app.start(say('long'), { contextId });
      await doors.reach('long');
    }
    shop.doors.open('a');
    const isEnd = ({ name, meta }: Envelope) => name === completed && meta.runId === runId;
    await vi.waitFor(() => expect(reading.seen.some(isEnd)).toBe(true));
    if (isTold) {
      const waiting = () => shop.network.getRunPlaces().waitingIn(storeKeyOf({ contextId }));
      await vi.waitFor(() => expect(waiting()).toHaveLength(1));
      doors.open('long');
      await vi.waitFor(() => expect(labels(reading.seen)).toContain('child.ended'));
    }
    await app.start(order('b'), { contextId });
    shop.doors.open('b');
    await vi.waitFor(() => expect(labels(reading.seen)).toContain('in it: built b'));
    const ids = idsOf(reading.seen);
    expect(new Set(ids).size).toBe(ids.length);
    expect(labels(reading.seen).filter((label) => label === 'in it: built a')).toHaveLength(1);
    // Nobody is told that it waits: there is nobody who has sent it.
    expect(labels(reading.seen)).not.toContain('run.queued');
  });

  test('one begun in a child run is there too, also when that is over', async () => {
    const chief = Agent.of('chief')
      .listensTo([Say])
      .emits([Build, Said, Say])
      .logic(async ({ triggerEvent, start, run, emit }) => {
        const { text } = triggerEvent.payload;
        if (text === 'outer') return void (await run(say('inner'), { until: Said }));
        await start(build('a'), { until: Built, detached: true });
        emit(Said.make({ text }));
      });
    const shop = await open({ hasBell: false, hasSpeaker: false, agents: [chief] });
    const { app } = shop;
    const reading = read(app.events({ contextId }, { children: true }));
    const run = await app.start(say('outer'), { contextId });
    await run.outcome();
    await shop.doors.reach('a');
    const late = read(app.events({ contextId }, { children: true }));
    shop.doors.open('a');
    const isOver = (seen: ReadonlyArray<Envelope>) =>
      expect(labels(seen).slice(-2)).toEqual(['in it: built a', 'in it: run.completed']);
    await vi.waitFor(() => isOver(reading.seen));
    await vi.waitFor(() => isOver(late.seen));
    expect(labels(reading.seen).filter((label) => label === 'in it: build a')).toHaveLength(1);
    const ids = idsOf(reading.seen);
    expect(new Set(ids).size).toBe(ids.length);
    // The run it was begun in says so before the first event of it.
    const started = reading.seen.findIndex(
      ({ name, payload }) =>
        name === childStarted && (payload as { readonly detached?: true }).detached === true,
    );
    expect(started).toBeGreaterThanOrEqual(0);
    expect(started).toBeLessThan(labels(reading.seen).indexOf('in it: build a'));
  });
});

describe('at random', () => {
  const SEEDS = Number(process.env.SEEDS ?? 40);
  const pause = (random: Random): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, random.upTo(4)));
  const about = (event: { readonly payload: unknown }): string =>
    (event.payload as ChildEndedPayload).runId;

  test.each(
    Array.from({ length: SEEDS }, (_, index) => index + 1),
  )('seed %i: each reader has each event once, and each run whole', async (seed) => {
    const random = randomFrom(seed);
    const doors = createDoors();
    const told: string[] = [];
    const host = Agent.of('host')
      .listensTo([Say, ChildRunEnded])
      .emits([Said])
      .logic(async ({ triggerEvent, signal, emit, inbox }) => {
        if (triggerEvent.name !== 'say') return void told.push(about(triggerEvent));
        const { text } = triggerEvent.payload;
        await doors.pass(text, signal);
        if (text.endsWith('takes')) told.push(...inbox.take([ChildRunEnded]).map(about));
        if (!signal.aborted) emit(Said.make({ text }));
      });
    const shop = await open({ hasBell: false, hasSpeaker: false, agents: [host] });
    const { app } = shop;
    const steady = read(app.events({ contextId }, { children: true }));
    const visits: Array<{ after: Envelope; seen: Envelope[]; children: boolean }> = [];
    const jobs = Array.from({ length: 1 + random.upTo(4) }, (_, index) => `job-${index}`);

    const orderOne = async (job: string): Promise<void> => {
      await pause(random);
      const whenBusy = random.oneOf(['queue', 'interrupt'] as const);
      await (await app.start(order(job), { contextId, whenBusy })).outcome();
      if (random.chance(0.5)) await pause(random);
      shop.doors.open(job);
    };
    const sayOne = async (text: string): Promise<void> => {
      await pause(random);
      const whenBusy = random.oneOf(['queue', 'steer', 'interrupt'] as const);
      const run = await app.start(say(text), { contextId, whenBusy });
      await pause(random);
      doors.open(text);
      await run.outcome();
    };
    const visit = async (): Promise<void> => {
      await pause(random);
      await pause(random);
      const children = random.chance(0.7);
      const known = shop.inConversation(contextId);
      const after = known[random.upTo(Math.max(0, known.length - 1))];
      if (!after) return;
      const { seen } = read(app.events({ contextId }, { children, after: after.meta }));
      visits.push({ after, seen, children });
    };
    const texts = [0, 1, 2].map((index) => `${index}${random.chance(0.5) ? ' takes' : ''}`);
    await Promise.all([...jobs.map(orderOne), ...texts.map(sayOne), ...texts.map(() => visit())]);
    await Promise.all([...shop.builds.values()].map((run) => run.outcome()));
    await shop.expectNothingLeft();

    const log = shop.inConversation(contextId);
    const builds = [...shop.builds.values()].map(({ runId }) => runId);
    const reports = log.filter(({ name }) => name === childEnded);
    expect(reports.map(about).sort()).toEqual([...builds].sort());
    // An agent is told of each once. Only of a run that is stopped the agents hear nothing more.
    expect(new Set(told).size).toBe(told.length);
    const isStopped = ({ meta: { runId } }: Envelope): boolean =>
      log.some(({ name, meta }) => name === cancelled && meta.runId === runId);
    const untold = reports.filter((report) => !told.includes(about(report)));
    expect(untold.filter((report) => !isStopped(report))).toEqual([]);

    const begun = new Set(shop.stored.map(({ meta }) => meta.runId));
    /** A run that waits says so, and that it was cancelled then. Nothing of it is stored. */
    const isOnlyForWhoIsThere = ({ name, meta }: Envelope): boolean =>
      name === queued || (name === cancelled && !begun.has(meta.runId));
    /** `seen` has the events `rest` of the conversation in order, and the runs `inIt` whole. */
    const check = async (
      seen: ReadonlyArray<Envelope>,
      rest: ReadonlyArray<Envelope>,
      inIt: ReadonlySet<string>,
    ): Promise<void> => {
      const restIds = idsOf(rest);
      const expected = [...rest, ...shop.stored.filter(({ meta }) => inIt.has(meta.runId))];
      const got = () => seen.filter((event) => !isOnlyForWhoIsThere(event));
      await vi.waitFor(() => expect(named(got()).sort()).toEqual(named(expected).sort()));
      const events = got();
      expect(idsOf(events).filter((id) => restIds.includes(id))).toEqual(restIds);
      for (const runId of inIt) {
        const own = events.filter(({ meta }) => meta.runId === runId);
        expect(isRunEndEnvelope(own.at(-1) as Envelope)).toBe(true);
        const from = events.indexOf(own[0] as Envelope);
        const to = events.indexOf(own.at(-1) as Envelope);
        const says = (name: string): number =>
          events.findIndex((event) => event.name === name && about(event) === runId);
        if (says(childStarted) >= 0) expect(says(childStarted)).toBeLessThan(from);
        if (says(childEnded) >= 0) expect(says(childEnded)).toBeGreaterThan(to);
      }
    };
    await check(steady.seen, log, new Set(builds));
    for (const { after, seen, children } of visits) {
      const rest = log.slice(idsOf(log).indexOf(after.meta.eventId) + 1);
      const inIt = rest.filter(({ name }) => name === childEnded).map(about);
      await check(seen, rest, new Set(children ? inIt : []));
    }
  });
});
