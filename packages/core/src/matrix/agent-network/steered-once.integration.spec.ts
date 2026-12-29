import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ContextFold } from '../context/context-fold.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { eventually } from './fake-clock.spec-helper.js';
import {
  contextId,
  createDoor,
  key,
  listen,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from './processes.spec-helper.js';
import { RunIdInUseError } from './run-errors.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import {
  breakableConnection,
  type Conduct,
  connectionTo,
} from './stores/connection.spec-helper.js';
import { createTalk, Said, Say, say, type TalkOptions } from './when-busy.spec-helper.js';

/**
 * A message that steers (`whenBusy: 'steer'`) is sent twice: the run that has taken the first one is
 * the run of the second one, too, and no agent gets it again.
 */

useFakeProcesses();

type Shared = ReturnType<typeof sharedStore>;
const steer = { contextId, whenBusy: 'steer' } as const;
const once = { ...steer, idempotencyKey: 'k' };

const Ping = AgentNetworkEvent.of('ping', S.Struct({}), { transient: true });

async function startTalk({ store }: Shared, options?: Pick<TalkOptions, 'agents'>) {
  const talk = createTalk({ ...options, setup: { store, name: 'support' } });
  const app = await talk.network.start({ recovery: false });
  stopAfterwards(app);
  return { ...talk, app };
}

const inShort = (events: ReadonlyArray<Pick<StoredEvent, 'name' | 'payload'>>): string[] =>
  events.map(({ name, payload }) => {
    const { text } = payload as { text?: string };
    return text === undefined ? name.replace('m4trix:', '') : `${name} ${text}`;
  });
const logOf = async ({ store }: Shared): Promise<string[]> =>
  inShort((await store.readContext(key)).events);

/** A run that has taken the message `2`, which was sent with the key `k` and answered. */
async function taken(shared: Shared, options: object = once) {
  const talk = await startTalk(shared);
  const run = await talk.app.start(say('1'), { contextId });
  const steering = talk.app.start(say('2'), options);
  await vi.waitFor(() => expect(talk.network.getRunPlaces().areSteered()).toBe(true));
  // So that it does not end with the answer to that.
  const next = talk.app.start(say('3'), steer);
  talk.release('1');
  const first = await soon(steering);
  expect(first).toMatchObject({ runId: run.runId, duplicate: false });
  talk.release('2');
  await eventually(() => expect(talk.heard).toEqual(['1', '2', '3']));
  await soon(next);
  const end = async () => {
    talk.release('3');
    await soon(run.outcome());
  };
  return { ...talk, run, first, end };
}

const upToThree = ['say 1', 'said 1', 'say 2', 'said 2', 'say 3'];
const fromTwoOn = ['say 2', 'said 2', 'say 3', 'said 3', 'run.completed'];
const whole = [...upToThree, 'said 3', 'run.completed'];

describe.each([
  ['the store of one process', false],
  ['a store that others have as well', true],
])('a message that steered is sent again (%s)', (_, durable) => {
  it.each([
    ['goes on', true],
    ['is over', false],
  ])('and is in the run that took it, while that %s', async (_, goesOn) => {
    const shared = sharedStore({ durable });
    const { app, run, end, heard } = await taken(shared);
    if (!goesOn) await end();
    const second = await soon(app.start(say('2'), once));
    expect(second).toMatchObject({ runId: run.runId, contextId, duplicate: true });
    const events = listen(second.events());
    if (goesOn) await end();
    await soon(events.done);
    expect(inShort(events.heard)).toEqual(fromTwoOn);
    expect(await soon(second.outcome())).toEqual(await soon(run.outcome()));
    expect(heard).toEqual(['1', '2', '3']);
    expect(await logOf(shared)).toEqual(whole);
  });

  it('while the first one still waits, and is in the run that takes that', async () => {
    const shared = sharedStore({ durable });
    const { app, network, release, heard } = await startTalk(shared);
    const run = await app.start(say('1'), { contextId });
    const both = [app.start(say('2'), once), app.start(say('2'), once)];
    await vi.waitFor(() => expect(network.getRunPlaces().areSteered()).toBe(true));
    release('1');
    const handles = await soon(Promise.all(both));
    release('2');
    for (const handle of handles) await soon(handle.outcome());
    expect(handles.map(({ runId, duplicate }) => [runId, duplicate])).toEqual([
      [run.runId, false],
      [run.runId, true],
    ]);
    expect(heard).toEqual(['1', '2']);
  });

  it('and has the same answer, for which it does not wait until the run is over', async () => {
    const shared = sharedStore({ durable });
    const { app, end, heard } = await taken(shared);
    expect(await soon(app.run(say('2'), { ...once, until: Said }))).toEqual({ text: '2' });
    await end();
    expect(await soon(app.run(say('2'), { ...once, until: Said }))).toEqual({ text: '2' });
    expect(heard).toEqual(['1', '2', '3']);
  });

  it('with an id of its own, which no other run gets', async () => {
    const shared = sharedStore({ durable });
    const own = { ...once, runId: 'r2' };
    const { app, run, end, heard } = await taken(shared, own);
    expect(await soon(app.start(say('2'), own))).toMatchObject({ runId: run.runId });
    const { idempotencyKey: _, ...withoutKey } = own;
    await expect(soon(app.start(say('2'), withoutKey))).rejects.toThrow(RunIdInUseError);
    await end();
    expect(await soon(app.start(say('2'), own))).toMatchObject({ runId: run.runId });
    await expect(soon(app.start(say('2'), withoutKey))).rejects.toThrow(RunIdInUseError);
    expect(heard).toEqual(['1', '2', '3']);
  });
});

describe('a message that steered is sent again to another process', () => {
  it.each([
    ['goes on', true],
    ['is over', false],
  ])('and is in the run that took it, while that %s', async (_, goesOn) => {
    const shared = sharedStore();
    const { run, end } = await taken(shared);
    if (!goesOn) await end();
    const other = await startTalk(shared);
    const second = await soon(other.app.start(say('2'), once));
    expect(second).toMatchObject({ runId: run.runId, contextId, duplicate: true });
    const events = listen(second.events());
    expect(await soon(other.app.run(say('2'), { ...once, until: Said }))).toEqual({ text: '2' });
    if (goesOn) await end();
    await soon(events.done);
    expect(inShort(events.heard)).toEqual(fromTwoOn);
    expect(await soon(second.outcome())).toEqual(await soon(run.outcome()));
    expect(other.heard).toEqual([]);
    expect(await logOf(shared)).toEqual(whole);
  });

  it('with an id that nobody gets there either', async () => {
    const shared = sharedStore();
    const own = { ...steer, runId: 'r2' };
    const { end } = await taken(shared, own);
    const other = await startTalk(shared);
    await expect(soon(other.app.start(say('2'), own))).rejects.toThrow(RunIdInUseError);
    await end();
    await expect(soon(other.app.start(say('2'), own))).rejects.toThrow(RunIdInUseError);
    expect(await logOf(shared)).toEqual(whole);
  });

  it('where it waits as well, until one of them is taken', async () => {
    const shared = sharedStore();
    const [one, other] = [await startTalk(shared), await startTalk(shared)];
    const run = await one.app.start(say('1'), { contextId });
    const first = one.app.start(say('2'), once);
    const second = other.app.start(say('2'), once);
    const answer = other.app.run(say('2'), { ...once, until: Said });
    await vi.advanceTimersByTimeAsync(5_000);
    one.release('1');
    expect(await soon(first)).toMatchObject({ runId: run.runId, duplicate: false });
    const handle = await soon(second);
    expect(handle).toMatchObject({ runId: run.runId, duplicate: true });
    const events = listen(handle.events());
    one.release('2');
    expect(await soon(answer)).toEqual({ text: '2' });
    await soon(events.done);
    expect(inShort(events.heard)).toEqual(['say 2', 'said 2', 'run.completed']);
    expect([one.heard, other.heard]).toEqual([['1', '2'], []]);
    expect(await logOf(shared)).toEqual(['say 1', 'said 1', 'say 2', 'said 2', 'run.completed']);
  });

  it('and is taken there first: then no run takes the other one', async () => {
    const shared = sharedStore();
    const [one, other] = [await startTalk(shared), await startTalk(shared)];
    const run = await one.app.start(say('1'), { contextId });
    const steering = one.app.start(say('2'), once);
    await vi.waitFor(() => expect(one.network.getRunPlaces().areSteered()).toBe(true));
    const beside = await soon(other.app.start(say('4'), { contextId, whenBusy: 'parallel' }));
    other.release('4');
    const theirs = other.app.start(say('2'), once);
    expect(await soon(theirs)).toMatchObject({ runId: beside.runId, duplicate: false });

    one.release('1');
    const first = await soon(steering);
    expect(first).toMatchObject({ runId: beside.runId, duplicate: true });
    // What was not taken harms nobody.
    expect((await soon(run.outcome())).status).toBe('completed');
    other.release('2');
    expect((await soon(first.outcome())).status).toBe('completed');
    expect([one.heard, other.heard]).toEqual([['1'], ['4', '2']]);
    expect((await logOf(shared)).filter((event) => event === 'say 2')).toHaveLength(1);
    expect(one.error).not.toHaveBeenCalled();
    await soon(one.expectNothingLeft());
  });
});

describe('an agent that takes a message from its inbox which another process has taken', () => {
  const Texts = ContextFold.of('texts', { scope: 'run' })
    .initial((): readonly string[] => [])
    .on(Say, (texts, { payload }) => [...texts, payload.text]);

  /** It listens until the test says so, takes what has come, and reads what its run was told. */
  async function startListening(shared: Shared) {
    const listening = createDoor();
    const took: string[] = [];
    let read: readonly string[] = [];
    const listener = Agent.of('listener')
      .listensTo([Say])
      .emits([Said])
      .folds([Texts])
      .logic(async ({ inbox, folds, emit }) => {
        await listening.opened;
        took.push(...inbox.take().map(({ payload }) => payload.text));
        read = await folds.texts();
        emit(Said.make({ text: 'all' }));
      });
    const talk = createTalk({
      ...{ hasSpeaker: false, agents: [listener] },
      setup: { store: shared.store, name: 'support' },
    });
    const app = await talk.network.start({ recovery: false });
    stopAfterwards(app);
    return { ...talk, app, listen: listening.open, took, read: () => read };
  }

  it('goes on without it', async () => {
    const shared = sharedStore();
    const [one, other] = [await startListening(shared), await startTalk(shared)];
    const run = await one.app.start(say('1'), { contextId });
    const steering = one.app.start(say('2'), once);
    await vi.waitFor(() => expect(one.network.getRunPlaces().areSteered()).toBe(true));
    const beside = await soon(other.app.start(say('4'), { contextId, whenBusy: 'parallel' }));
    other.releaseAll();
    expect(await soon(other.app.start(say('2'), once))).toMatchObject({ duplicate: false });
    await soon(beside.outcome());

    one.listen();
    expect(await soon(steering)).toMatchObject({ runId: beside.runId, duplicate: true });
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    expect(one.took).toEqual(['2']);
    expect(one.read()).toEqual(['1']);
    expect(one.error).not.toHaveBeenCalled();
    expect((await logOf(shared)).filter((event) => event === 'say 2')).toHaveLength(1);
    await soon(one.expectNothingLeft());
  });
});

it('an event that is never stored is not handled twice either', async () => {
  const shared = sharedStore();
  let pings = 0;
  const pinged = Agent.of('pinged')
    .listensTo([Ping])
    .emits([Said])
    .logic(async ({ emit }) => emit(Said.make({ text: `ping ${++pings}` })));
  const { app, heard, release } = await startTalk(shared, { agents: [pinged] });
  const run = await app.start(say('1'), { contextId });
  await vi.waitFor(() => expect(heard).toEqual(['1']));
  const first = await soon(app.start(Ping.make({}), once));
  await eventually(async () => expect(await logOf(shared)).toContain('said ping 1'));
  const other = await startTalk(shared, { agents: [pinged] });
  for (const process of [app, other.app]) {
    const second = await soon(process.start(Ping.make({}), once));
    expect(second).toMatchObject({ runId: run.runId, duplicate: true });
  }
  expect(first).toMatchObject({ runId: run.runId, duplicate: false });
  release('1');
  await soon(run.outcome());
  expect(await logOf(shared)).toEqual(['say 1', 'said ping 1', 'said 1', 'run.completed']);
});

describe('what the store has of a message that steered', () => {
  /** `2` is on its way into the run of `1`, when `conduct` has a say in what the store does. */
  async function onItsWay(shared: Shared, conduct: Conduct) {
    const store = connectionTo(shared.store, conduct);
    const talk = await startTalk({ ...shared, store });
    const run = await talk.app.start(say('1'), { contextId });
    const steering = talk.app.start(say('2'), { ...once, runId: 'r2' });
    await vi.waitFor(() => expect(talk.network.getRunPlaces().areSteered()).toBe(true));
    await vi.advanceTimersByTimeAsync(100);
    talk.release('1');
    return { ...talk, run, steering };
  }

  it('is a record that is closed at once, and says which run it is in', async () => {
    const shared = sharedStore();
    const { run } = await taken(shared, { ...once, runId: 'r2' });
    expect(await shared.runs.get(key, 'r2')).toMatchObject({
      open: false,
      parentRunId: run.runId,
      data: { takenBy: run.runId },
    });
  });

  it('is tried again when it cannot be closed, which nobody waits for', async () => {
    const shared = sharedStore();
    let failures = 0;
    const { run, steering, release, heard } = await onItsWay(shared, async (call, goOn) => {
      if (call === 'runs.close' && failures++ < 2) throw new Error('no connection');
      return goOn();
    });
    expect((await soon(steering)).runId).toBe(run.runId);
    await vi.waitFor(() => expect(heard).toEqual(['1', '2']));
    expect(await shared.runs.get(key, 'r2')).toMatchObject({ open: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await shared.runs.get(key, 'r2')).toMatchObject({ open: false });
    release('2');
    expect((await soon(run.outcome())).status).toBe('completed');
  });

  it('says nothing of a run that ended, when the process is gone before it is closed', async () => {
    const shared = sharedStore();
    const { cut, store } = breakableConnection(shared.store);
    const { run } = await onItsWay({ ...shared, store }, (call, goOn) => {
      if (call === 'runs.close') cut();
      return goOn();
    });
    await eventually(async () => expect(await logOf(shared)).toHaveLength(3));
    await vi.advanceTimersByTimeAsync(40_000);
    const other = await startTalk(shared);
    const next = await soon(other.app.start(say('3'), { contextId }));
    expect(await soon(other.app.start(say('2'), once))).toMatchObject({ runId: run.runId });
    other.release('3');
    await soon(next.outcome());
    expect(await logOf(shared)).toEqual([
      ...['say 1', 'said 1', 'say 2', 'run.failed'],
      ...['say 3', 'said 3', 'run.completed'],
    ]);
    expect(other.warn).toHaveBeenCalledTimes(1);
    expect(await shared.runs.get(key, 'r2')).toMatchObject({ open: false });
  });

  /** The store has it, but the answers to the first `calls` that say so take `millis`. */
  async function toldLate(calls: number, millis: number | undefined) {
    const shared = sharedStore();
    let slow = 0;
    const talk = await onItsWay(shared, async (call, goOn) => {
      // It takes the message after its own first answer.
      if (call === 'append') slow = calls;
      const answer = await goOn();
      if (call === 'runs.open' && slow-- > 0) {
        await new Promise((resolve) => {
          if (millis !== undefined) setTimeout(resolve, millis);
        });
      }
      return answer;
    });
    return { ...talk, shared };
  }

  it.each([
    ['once', 1],
    ['twice', 2],
  ])('is in the run although the store was too slow to say so %s', async (_, calls) => {
    const { shared, run, steering, heard, release } = await toldLate(calls, 11_000);
    expect((await soon(steering)).runId).toBe(run.runId);
    await eventually(() => expect(heard).toEqual(['1', '2']));
    release('2');
    expect((await soon(run.outcome())).status).toBe('completed');
    expect(await logOf(shared)).toEqual(['say 1', 'said 1', 'say 2', 'said 2', 'run.completed']);
  });

  it.each([
    ['late', 25_000],
    ['never', undefined],
  ])('is not handled twice when the store has it, and says so %s', async (_, millis) => {
    const { shared, run, steering, heard, network } = await toldLate(3, millis);
    // That run fails, as for any event that the store did not take in time.
    expect(await soon(run.outcome())).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'store-error' } },
    });
    const handle = await soon(steering);
    expect(handle).toMatchObject({ runId: run.runId, duplicate: false });
    expect((await soon(handle.outcome())).status).toBe('failed');
    expect(heard).toEqual(['1']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await logOf(shared)).toEqual(['say 1', 'said 1', 'say 2', 'run.failed']);
    expect(await network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
  });

  it('is in no second run, which it was to steer before the store has said that it is in one', async () => {
    const shared = sharedStore();
    const beats = vi.spyOn(shared.runs, 'heartbeat');
    let isSilent = true;
    const asked = createDoor();
    const store = connectionTo(shared.store, async (call, goOn, [run]) => {
      const isOfIt = (run as { readonly runId?: string }).runId === 'r2';
      if (!isOfIt || !isSilent || call === 'runs.find') return goOn();
      if (call === 'runs.open') await goOn();
      asked.open();
      throw new Error('the connection broke');
    });
    const { app, network, release, heard } = await startTalk({ ...shared, store });
    const run = await app.start(say('1'), { contextId });
    const steering = app.start(say('2'), { ...once, runId: 'r2' });
    await vi.waitFor(() => expect(network.getRunPlaces().areSteered()).toBe(true));
    release('1');
    await asked.opened;
    const other = app.start(say('3'), { contextId, whenBusy: 'parallel' });
    expect((await soon(run.outcome())).status).toBe('failed');
    await soon(other);
    expect(await shared.runs.get(key, 'r2')).toMatchObject({ open: true });

    isSilent = false;
    release('3');
    const handle = await soon(steering);
    expect((await soon(handle.outcome())).status).toBe('failed');
    expect(handle).toMatchObject({ runId: run.runId, duplicate: false });
    expect(heard).toEqual(['1', '3']);
    expect(await logOf(shared)).toEqual([
      ...['say 1', 'said 1', 'say 2', 'say 3', 'run.failed'],
      ...['said 3', 'run.completed'],
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    beats.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(beats).not.toHaveBeenCalled();
  });

  it.each([
    ['says so much later', 100_000, false],
    ['says so much later, and cannot close it until then', 100_000, true],
    ['has no answer that arrives', undefined, false],
  ])('is of no run of its own when the store %s', async (_, millis, staysOpen) => {
    const shared = sharedStore();
    let calls = 0;
    const until = Date.now() + 130_000;
    const talk = await onItsWay(shared, async (call, goOn, [of]) => {
      const isOfIt = (of as { readonly runId?: string }).runId === 'r2';
      if (staysOpen && isOfIt && call === 'runs.close' && Date.now() < until) {
        throw new Error('no connection');
      }
      // Three times for the run that was to take it, and three times for its own.
      if (call === 'append') calls = 6;
      const answer = await goOn();
      if (call !== 'runs.open' || calls-- <= 0) return answer;
      if (millis === undefined) throw new Error('the connection broke');
      await new Promise((resolve) => setTimeout(resolve, millis));
      return answer;
    });
    expect((await soon(talk.run.outcome())).status).toBe('failed');
    const handle = await soon(talk.steering);
    // Nobody knows better here.
    expect(await soon(handle.outcome())).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'store-error' } },
    });
    await vi.advanceTimersByTimeAsync(200_000);
    expect(talk.heard).toEqual(['1']);
    expect(await logOf(shared)).toEqual(['say 1', 'said 1', 'say 2', 'run.failed']);
    expect(await shared.runs.get(key, 'r2')).toMatchObject({ open: false });
    expect(await talk.network.getRunPlaces().inspect()).toEqual({ open: 0, inLine: 0 });
  });
});
