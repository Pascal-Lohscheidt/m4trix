import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
import { storeKeyOf } from './history.js';
import { NetworkStoppedError } from './run-errors.js';
import { AgentAbortedError, type ChildEndedPayload, RunLifecycleEvent } from './run-lifecycle.js';
import type { RunHandle } from './run-options.js';
import { MAX_WAITING } from './run-places.js';
import { collect, names, Said, Say, say } from './when-busy.spec-helper.js';

/**
 * The end of a detached run, and its beginning, in the moment that something else ends: the run it is
 * begun in, the one that is to be told, the app. It is told once, or the log says why it is not.
 */

const contextId = 'c';
const cancelled = (reason: string) => ({ status: 'cancelled', payload: { reason } });

type Workshop = Awaited<ReturnType<typeof createWorkshop>>;
const shops: Workshop[] = [];
const open = async (options?: Parameters<typeof createWorkshop>[0]): Promise<Workshop> => {
  const shop = await createWorkshop(options);
  shops.push(shop);
  return shop;
};

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
const closeAll = async (): Promise<void> => {
  for (const shop of shops.splice(0)) {
    await shop.app.stop();
    await shop.expectAllOver();
  }
};
afterEach(async () => {
  await closeAll();
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** Lets so many steps of the event loop pass. */
const steps = async (count: number): Promise<void> => {
  for (let step = 0; step < count; step++) await new Promise((resolve) => setImmediate(resolve));
};

/** The runs that the conversation was told the end of. */
const toldOf = ({ inConversation }: Workshop, id = contextId): string[] =>
  inConversation(id)
    .filter(({ name }) => name === RunLifecycleEvent.childEnded)
    .map(({ payload }) => (payload as ChildEndedPayload).runId);

const waitingIn = ({ network }: Workshop) =>
  network.getRunPlaces().waitingIn(storeKeyOf({ contextId }));

/** Handles `say` until its door is open, and is told of builds. What it got, in that order. */
const createHost = () => {
  const doors = createDoors();
  const heard: string[] = [];
  const host = Agent.of('host')
    .listensTo([Say, ChildRunEnded])
    .emits([Said])
    .logic(async ({ triggerEvent, signal, emit }) => {
      if (triggerEvent.name !== 'say') {
        const { status, result } = triggerEvent.payload;
        heard.push(`${status} ${result ? Built.decode(result).payload.job : ''}`.trim());
        return;
      }
      const { text } = triggerEvent.payload;
      heard.push(`say ${text}`);
      await doors.pass(text, signal);
      if (!signal.aborted) emit(Said.make({ text }));
    });
  return { host, heard, doors };
};

describe('app.stop()', () => {
  test('cancels it like any run, begins none that tells of it, and says that nobody was told', async () => {
    const shop = await open();
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    await shop.doors.reach('a');
    await shop.app.stop();
    expect(await build.outcome()).toMatchObject(cancelled('shutdown'));
    expect(names(shop.inConversation(build.contextId))).toEqual(['build', 'm4trix:run.cancelled']);
    expect(shop.log()).toEqual(['order a', 'child.started', 'ordered a', 'run.completed']);
    expect(shop.warned.mock.calls.map(([message]) => message)).toEqual([
      `[m4trix] no agent was told that the detached run ${build.runId} is over (cancelled): the ` +
        'network has stopped, or the store has failed',
    ]);
    expect(shop.traced.ended).toEqual(shop.traced.begun);
  });

  test('with drain it has its time, and tells who is still at work', async () => {
    const { host, heard, doors } = createHost();
    const shop = await open({ hasSpeaker: false, hasBell: false, agents: [host] });
    await shop.app.start(order('a'), { contextId });
    await shop.app.start(order('b'), { contextId });
    const [a, b] = [await shop.buildOf('a'), await shop.buildOf('b')];
    await shop.app.start(say('hi'), { contextId });
    await doors.reach('hi');
    // One waits before the app is told to stop, the other one comes after that.
    shop.doors.open('a');
    await vi.waitFor(() => expect(waitingIn(shop)).toHaveLength(1));
    const stopped = shop.app.stop({ drain: '1 minute' });
    shop.doors.open('b');
    await b.outcome();
    await steps(5);
    doors.open('hi');
    await stopped;
    expect(heard).toEqual(['say hi', 'completed a', 'completed b']);
    expect(toldOf(shop)).toEqual([a.runId, b.runId]);
    expect(shop.warned).not.toHaveBeenCalled();
  });

  test('with drain, and nobody at work: it ends, and no run begins', async () => {
    const shop = await open();
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    await shop.doors.reach('a');
    const stopped = shop.app.stop({ drain: '1 minute' });
    shop.doors.open('a');
    await stopped;
    expect(await build.outcome()).toMatchObject({ status: 'completed' });
    expect(toldOf(shop)).toEqual([]);
    expect(shop.warned).toHaveBeenCalledTimes(1);
  });

  test('a stopping app begins no detached run, and says so', async () => {
    const errors: unknown[] = [];
    const doors = createDoors();
    const late = Agent.of('late')
      .listensTo([Say])
      .emits([Build])
      .logic(async ({ start }) => {
        await doors.pass('hi');
        await start(build('a'), { detached: true }).catch((error) => errors.push(error));
      });
    const shop = await open({ hasSpeaker: false, agents: [late] });
    await shop.app.start(say('hi'), { contextId });
    await doors.reach('hi');
    const stopped = shop.app.stop({ drain: '1 minute' });
    doors.open('hi');
    await stopped;
    expect(errors).toEqual([expect.any(NetworkStoppedError)]);
    expect(shop.log()).toEqual(['say hi', 'run.completed']);
  });
});

describe('a report that waits', () => {
  test('is not taken away by an interrupt: the run that begins with that gets it', async () => {
    const { host, heard, doors } = createHost();
    const shop = await open({ hasSpeaker: false, hasBell: false, agents: [host] });
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    const first = await shop.app.start(say('1'), { contextId });
    await doors.reach('1');
    shop.doors.open('a');
    await vi.waitFor(() => expect(waitingIn(shop)).toHaveLength(1));
    const queued = await shop.app.start(say('2'), { contextId });

    const next = await shop.app.start(say('3'), { contextId, whenBusy: 'interrupt' });
    expect(await first.outcome()).toMatchObject(cancelled('interrupted'));
    expect(await queued.outcome()).toMatchObject(cancelled('interrupted'));
    await doors.reach('3');
    doors.open('3');
    await next.outcome();
    await shop.expectNothingLeft();
    expect(heard).toEqual(['say 1', 'say 3', 'completed a']);
    expect(toldOf(shop)).toEqual([build.runId]);
    expect(shop.log().slice(-4)).toEqual(['say 3', 'said 3', 'child.ended', 'run.completed']);
  });

  test('begins the next run when the one that goes on has used up its budget', async () => {
    const doors = createDoors();
    const told: string[] = [];
    const taken: number[] = [];
    const host = Agent.of('host')
      .listensTo([Say, ChildRunEnded])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, reportUsage, emit }) => {
        if (triggerEvent.name !== 'say') return void told.push(triggerEvent.meta.runId);
        await doors.pass('spend');
        reportUsage({ inputTokens: 10, outputTokens: 1 });
        taken.push(inbox.take([ChildRunEnded]).length);
        emit(Said.make({ text: 'done' }));
      });
    const start = { maxTokens: 10 };
    const shop = await open({ hasSpeaker: false, hasBell: false, agents: [host], start });
    await (await shop.app.start(order('a'), { contextId })).outcome();
    const { runId } = await shop.buildOf('a');
    const talking = await shop.app.start(say('1'), { contextId, until: Said });
    await doors.reach('spend');
    shop.doors.open('a');
    await vi.waitFor(() => expect(waitingIn(shop)).toHaveLength(1));
    doors.open('spend');

    expect(await talking.outcome()).toMatchObject({ status: 'completed' });
    await vi.waitFor(() => expect(told).toHaveLength(1));
    expect(taken).toEqual([0]);
    expect(told).not.toContain(talking.runId);
    expect(toldOf(shop)).toEqual([runId]);
  });

  test('finds room behind as many as may wait, and takes that from nobody', async () => {
    const { host, heard, doors } = createHost();
    const shop = await open({ hasSpeaker: false, hasBell: false, agents: [host] });
    const jobs = ['a', 'b', 'c'];
    for (const job of jobs) await shop.app.start(order(job), { contextId });
    for (const job of jobs) await shop.buildOf(job);
    await shop.app.start(say('1'), { contextId });
    await doors.reach('1');
    const queued: RunHandle[] = [];
    for (let n = 1; n < MAX_WAITING; n++) {
      queued.push(await shop.app.start(say('x'), { contextId }));
    }
    for (const job of jobs) shop.doors.open(job);
    await vi.waitFor(() => expect(waitingIn(shop)).toHaveLength(MAX_WAITING + 2));
    // There is one place left, reports or not.
    queued.push(await shop.app.start(say('x'), { contextId }));
    await expect(shop.app.start(say('x'), { contextId })).rejects.toThrow('100 runs wait there');
    doors.open('x');
    doors.open('1');
    await Promise.all(queued.map((run) => run.outcome()));
    await shop.expectNothingLeft();
    expect(heard.filter((what) => !what.startsWith('say')).sort()).toEqual([
      'completed a',
      'completed b',
      'completed c',
    ]);
    expect(toldOf(shop)).toHaveLength(3);
  });
});

describe('the store fails', () => {
  test('while the report goes into a run: that fails, and the next one begins with it', async () => {
    let failing = 0;
    const { host, heard, doors } = createHost();
    const shop = await open({
      hasSpeaker: false,
      hasBell: false,
      agents: [host],
      beforeAppend: ({ name }) => {
        if (name === RunLifecycleEvent.childEnded && failing-- > 0) throw new Error('disk full');
      },
    });
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    const talk = await shop.app.start(say('1'), { contextId });
    await doors.reach('1');
    failing = 3;
    shop.doors.open('a');
    await vi.waitFor(() => expect(waitingIn(shop)).toHaveLength(1));
    doors.open('1');
    expect(await talk.outcome()).toMatchObject({ payload: { error: { kind: 'store-error' } } });
    await vi.waitFor(() => expect(heard).toEqual(['say 1', 'completed a']));
    await shop.expectNothingLeft();
    expect(toldOf(shop)).toEqual([build.runId]);
    expect(shop.log().slice(-3)).toEqual(['run.failed', 'child.ended', 'run.completed']);
  });

  test('as a run begins with it: nobody is told, and the log says so', async () => {
    const shop = await open({
      beforeAppend: ({ name }) => {
        if (name === RunLifecycleEvent.childEnded) throw new Error('disk full');
      },
    });
    shop.doors.open('a');
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    await vi.waitFor(() => expect(shop.warned).toHaveBeenCalledTimes(1));
    expect(shop.warned.mock.calls[0]?.[0]).toContain(`the detached run ${build.runId} is over`);
    expect(shop.failed.mock.calls[0]?.[0]).toContain('failed (store-error)');
    expect(await build.outcome()).toMatchObject({ status: 'completed' });
  });

  test('to answer: a run that is to go on is in the hands of who began it', async () => {
    // The store hangs on the first event of the build while the run ends that it is begun in.
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shop = await open({
      beforeAppend: ({ name }) => (name === 'build' ? held : undefined),
      how: { runId: 'chosen' },
    });
    const run = await shop.app.start(order('a'), { contextId });
    await vi.waitFor(() =>
      expect(shop.network.getRunRegistry().find('chosen', undefined)).toBeDefined(),
    );
    const stopping = run.cancel();
    await steps(3);
    release();
    await stopping;
    const build = await shop.buildOf('a');
    expect(build.runId).toBe('chosen');
    shop.doors.open('a');
    expect(await build.outcome()).toMatchObject({ status: 'completed' });
    await vi.waitFor(() => expect(shop.log()).toContain('rang completed a'));
    // The run it was begun in says that it was, before it is over.
    const [first, second, ...others] = shop.log();
    expect([first, second]).toEqual(['order a', 'child.started']);
    // The agent knows that it goes on, and has said so.
    expect(others.slice(0, 2)).toEqual(['ordered a', 'run.cancelled']);
  });
});

describe('with many timings', () => {
  const TIMINGS = 30;

  test('the run ends while it is being begun: it goes on and `start` gives it, or there is none', async () => {
    const seen = new Set<string>();
    for (let timing = 0; timing < TIMINGS; timing++) {
      const results: Array<RunHandle | unknown> = [];
      const doors = createDoors();
      const begins = Agent.of('begins')
        .listensTo([Say])
        .emits([Build])
        .logic(async ({ start }) => {
          await doors.pass('hi');
          await steps(timing % 5);
          results.push(await start(build('a'), { detached: true }).catch((error) => error));
        });
      const shop = await open({ hasSpeaker: false, agents: [begins] });
      const run = await shop.app.start(say('hi'), { contextId });
      await doors.reach('hi');
      doors.open('hi');
      await steps(Math.floor(timing / 5));
      await run.cancel();
      await vi.waitFor(() => expect(results).toHaveLength(1));
      const [result] = results;
      const begun = shop.stored.filter(({ name }) => name === 'build');
      const started = shop.log().filter((name) => name === 'child.started');
      if (result instanceof Error) {
        expect(result).toBeInstanceOf(AgentAbortedError);
        expect([begun.length, started.length]).toEqual([0, 0]);
        seen.add('refused');
      } else {
        const handle = result as RunHandle;
        expect(started).toHaveLength(1);
        shop.doors.open('a');
        expect(await handle.outcome()).toMatchObject({ status: 'completed' });
        await vi.waitFor(() => expect(toldOf(shop)).toEqual([handle.runId]));
        seen.add('begun');
      }
      await closeAll();
    }
    expect([...seen].sort()).toEqual(['begun', 'refused']);
  });

  test('the app stops while it is being begun: it is over then, or there is none', async () => {
    const seen = new Set<string>();
    for (let timing = 0; timing < TIMINGS; timing++) {
      const results: Array<RunHandle | Error> = [];
      const doors = createDoors();
      const begins = Agent.of('begins')
        .listensTo([Say])
        .emits([Build])
        .logic(async ({ start }) => {
          await doors.pass('hi');
          await steps(timing % 5);
          results.push(await start(build('a'), { detached: true }).catch((error) => error));
        });
      const shop = await open({ hasSpeaker: false, agents: [begins] });
      await shop.app.start(say('hi'), { contextId });
      await doors.reach('hi');
      doors.open('hi');
      await steps(Math.floor(timing / 5));
      await shop.app.stop();
      const [result] = results;
      const begun = shop.stored.filter(({ name }) => name === 'build');
      if (result && !(result instanceof Error)) {
        const { status } = await result.outcome();
        expect(status).toMatch(/completed|cancelled/);
        seen.add('begun');
      } else {
        expect(begun).toEqual([]);
        seen.add('refused');
      }
      await closeAll();
    }
    expect([...seen].sort()).toEqual(['begun', 'refused']);
  });

  test('it ends in the moment the run ends that is to be told: it is told once', async () => {
    const ways = new Set<string>();
    for (let timing = 0; timing < 2 * TIMINGS; timing++) {
      const { host, heard, doors } = createHost();
      const shop = await open({ hasSpeaker: false, hasBell: false, agents: [host] });
      await shop.app.start(order('a'), { contextId });
      const build = await shop.buildOf('a');
      await shop.doors.reach('a');
      const talk = await shop.app.start(say('hi'), { contextId });
      await doors.reach('hi');
      const [early, late] = [timing % 8, Math.floor(timing / 8)];
      await Promise.all([
        steps(early).then(() => shop.doors.open('a')),
        // How it ends makes a difference: a cancelled run takes nothing any more.
        steps(late).then(async () => (timing % 2 ? void (await talk.cancel()) : doors.open('hi'))),
      ]);
      await vi.waitFor(() => expect(heard).toContain('completed a'), { interval: 1 });
      await shop.expectNothingLeft();
      expect(heard).toEqual(['say hi', 'completed a']);
      expect(toldOf(shop)).toEqual([build.runId]);
      const [report] = shop.stored.filter(({ name }) => name === RunLifecycleEvent.childEnded);
      ways.add(report?.meta.runId === talk.runId ? 'steers' : 'begins');
      await closeAll();
    }
    expect([...ways].sort()).toEqual(['begins', 'steers']);
  }, 30_000);

  test('ten end at once, into a run that goes on and into none', async () => {
    const jobs = Array.from({ length: 10 }, (_, index) => `job-${index}`);
    for (const isBusy of [true, false]) {
      const { host, heard, doors } = createHost();
      const shop = await open({ hasSpeaker: false, hasBell: false, agents: [host] });
      for (const job of jobs) await shop.app.start(order(job), { contextId });
      const builds = await Promise.all(jobs.map(shop.buildOf));
      if (isBusy) {
        await shop.app.start(say('hi'), { contextId });
        await doors.reach('hi');
      }
      for (const job of jobs) shop.doors.open(job);
      await Promise.all(builds.map((run) => run.outcome()));
      doors.open('hi');
      await vi.waitFor(() => expect(heard).toHaveLength(isBusy ? 11 : 10));
      await shop.expectNothingLeft();
      expect(heard.filter((what) => what !== 'say hi').sort()).toEqual(
        jobs.map((job) => `completed ${job}`),
      );
      expect(toldOf(shop).sort()).toEqual(builds.map(({ runId }) => runId).sort());
    }
  });
});

test('what a run says of a detached one comes before its own first event, and once', async () => {
  const shop = await open();
  const seen: string[] = [];
  const reading = (async () => {
    for await (const { name } of shop.app.events({ contextId }, { children: true }))
      seen.push(name);
  })();
  await steps(1);
  shop.doors.open('a');
  const run = await shop.app.start(order('a'), { contextId });
  await vi.waitFor(() => expect(seen).toContain('rang'));
  await shop.app.stop();
  await reading;
  expect(seen.indexOf('m4trix:child.started')).toBeLessThan(seen.indexOf('build'));
  expect(seen.indexOf('built')).toBeLessThan(seen.indexOf('m4trix:child.ended'));
  expect(names(await collect(run.events()))).toContain('m4trix:child.started');
});
