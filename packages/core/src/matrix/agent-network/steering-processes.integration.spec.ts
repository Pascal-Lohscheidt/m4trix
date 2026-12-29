import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { eventually } from './fake-clock.spec-helper.js';
import {
  contextId,
  key,
  listen,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from './processes.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import { createTalk, names, Said, Say, say, type TalkOptions } from './when-busy.spec-helper.js';

/**
 * Messages that steer (`whenBusy: 'steer'`) when several processes have one store, and what is in the
 * way of one is over, or is lost. `steer-elsewhere.integration.spec.ts` has those that go into a run
 * of another process.
 */

useFakeProcesses();

type Shared = ReturnType<typeof sharedStore>;
const steer = { contextId, whenBusy: 'steer' } as const;

async function startTalk({ store }: Shared, agents?: TalkOptions['agents']) {
  const talk = createTalk({
    setup: { store, name: 'support' },
    ...(agents && { agents, hasSpeaker: false }),
  });
  const app = await talk.network.start();
  stopAfterwards(app);
  return { ...talk, app };
}

/** What was said in the conversation, each with the run it is in, by the place of that. */
const logOf = async ({ store }: Shared): Promise<string[]> => {
  const { events } = await store.readContext(key);
  const runs = [...new Set(events.map(({ meta }) => meta.runId))];
  return events.map(({ name, payload, meta }) => {
    const { text } = payload as { text?: string };
    return `${runs.indexOf(meta.runId)} ${text === undefined ? name : `${name} ${text}`}`;
  });
};

describe('a message that steers, while a run of another process goes on', () => {
  it('begins a run when that is over before anybody there knows of it', async () => {
    const shared = sharedStore();
    const [one, other] = [await startTalk(shared), await startTalk(shared)];
    await one.app.start(say('1'), { contextId });
    const started = other.app.start(say('2'), steer);
    await vi.waitFor(() => expect(other.network.getRunPlaces().waitingIn(key)).toHaveLength(1));
    expect(await logOf(shared)).toEqual(['0 say 1']);

    one.release('1');
    const run = await soon(started);
    other.release('2');
    expect((await soon(run.outcome())).status).toBe('completed');
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 said 1', '0 m4trix:run.completed'],
      ...['1 say 2', '1 said 2', '1 m4trix:run.completed'],
    ]);
    expect([one.heard, other.heard]).toEqual([['1'], ['2']]);
  });

  it('goes into a run that begins in its own process meanwhile', async () => {
    const shared = sharedStore();
    const [one, other] = [await startTalk(shared), await startTalk(shared)];
    await one.app.start(say('1'), { contextId });
    const steering = other.app.start(say('2'), steer);
    await vi.advanceTimersByTimeAsync(3_000);
    const beside = await soon(other.app.start(say('3'), { contextId, whenBusy: 'parallel' }));
    other.release('3');
    const run = await soon(steering);
    expect(run.runId).toBe(beside.runId);
    other.release('2');
    await soon(run.outcome());
    expect(names(await shared.store.readRun(key, run.runId))).toEqual([
      ...['say', 'said', 'say', 'said', 'm4trix:run.completed'],
    ]);
    one.releaseAll();
    await soon(one.expectNothingLeft());
  });
});

describe('a message that steers, when another process has taken over the run', () => {
  /** A run that this process has lost, and does not know it yet. */
  async function lostRun(shared: Shared, agents?: TalkOptions['agents']) {
    const talk = await startTalk(shared, agents);
    const run = await talk.app.start(say('1'), { contextId });
    const takeOver = async (): Promise<RunRecord> =>
      (await shared.takeOver()).find(({ runId }) => runId === run.runId) as RunRecord;
    return { ...talk, run, takeOver };
  }

  it('waits until that is over, and begins a run', async () => {
    const shared = sharedStore();
    const { app, release, heard, takeOver, network } = await lostRun(shared);
    const steering = app.start(say('2'), steer);
    await vi.waitFor(() => expect(network.getRunPlaces().areSteered()).toBe(true));
    const theirs = await takeOver();
    release('1');
    await vi.advanceTimersByTimeAsync(10_000);
    // What the agent said was refused, so nobody hears it.
    expect(await logOf(shared)).toEqual(['0 say 1']);
    await shared.end(theirs, 'completed', { reason: 'settled' });
    const run = await soon(steering);
    release('2');
    await soon(run.outcome());
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 m4trix:run.completed'],
      ...['1 say 2', '1 said 2', '1 m4trix:run.completed'],
    ]);
    expect(heard).toEqual(['1', '2']);
  });

  it('is back in line when the store refuses to put it into that run', async () => {
    const shared = sharedStore();
    const took: string[] = [];
    let take = (): void => {};
    const taking = new Promise<void>((resolve) => {
      take = resolve;
    });
    const reader = Agent.of('reader')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ triggerEvent, inbox, emit }) => {
        const { text } = triggerEvent.payload;
        if (text === '1') {
          await taking;
          for (const { payload } of inbox.take([Say])) took.push(payload.text);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        emit(Said.make({ text }));
      });
    const { app, takeOver, network } = await lostRun(shared, [reader]);
    const steering = app.start(say('2'), steer);
    await vi.waitFor(() => expect(network.getRunPlaces().areSteered()).toBe(true));
    const theirs = await takeOver();
    take();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(took).toEqual(['2']);
    expect(await logOf(shared)).toEqual(['0 say 1']);
    await shared.end(theirs, 'completed', { reason: 'settled' });
    await soon((await soon(steering)).outcome());
    expect(await logOf(shared)).toEqual([
      ...['0 say 1', '0 m4trix:run.completed'],
      ...['1 say 2', '1 said 2', '1 m4trix:run.completed'],
    ]);
  });

  it('is in it, and who sent it gets what the other process makes of it', async () => {
    const shared = sharedStore();
    const { app, release, run, heard, takeOver, error } = await lostRun(shared);
    const steering = app.start(say('2'), steer);
    const answer = app.run(say('3'), { ...steer, until: Said });
    release('1');
    const handle = await soon(steering);
    expect(handle.runId).toBe(run.runId);
    const heardOf = listen(handle.events());
    // The third waits for the agent to have time.
    release('2');
    await eventually(() => expect(heard).toEqual(['1', '2', '3']));

    const theirs = await takeOver();
    release('3');
    await eventually(() => expect(error).toHaveBeenCalled());
    await shared.goOn(theirs, 'said', { text: 'from there' });
    await shared.end(theirs, 'completed', { reason: 'settled' });
    expect((await soon(handle.outcome())).status).toBe('completed');
    await soon(heardOf.done);
    expect(heardOf.heard.map(({ payload }) => (payload as { text?: string }).text)).toEqual([
      ...['2', '2', '3', 'from there', undefined],
    ]);
    expect(await soon(answer)).toEqual({ text: 'from there' });
  });
});
