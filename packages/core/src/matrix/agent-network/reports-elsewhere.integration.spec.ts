import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { Principal } from '../principal.js';
import { ChildRunEnded } from './child-run-ended.js';
import {
  Built,
  build,
  createDoors,
  createWorkshop,
  Ordered,
  order,
  Rang,
} from './detached-runs.spec-helper.js';
import { storeKeyOf } from './history.js';
import {
  key,
  MINUTE,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from './processes.spec-helper.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { breakableConnection, connectionTo } from './stores/connection.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import { Said, Say, say } from './when-busy.spec-helper.js';

/**
 * The end of a detached run, told in one process while a run of another process goes on in the
 * conversation in which it was begun.
 */

useFakeProcesses();

const { contextId } = key;

/** A process in which one agent hears of messages and of builds, one after the other. */
async function open(store: AgentNetworkStore, options: NonNullable<WorkshopOptions> = {}) {
  const calls = createDoors();
  const desk = Agent.of('desk')
    .listensTo([Say, ChildRunEnded])
    .emits([Said, Rang])
    .logic(async ({ triggerEvent, emit, signal }) => {
      if (triggerEvent.name === 'say') {
        const { text } = triggerEvent.payload;
        await calls.pass(text, signal);
        if (!signal.aborted) emit(Said.make({ text }));
        return;
      }
      const { status, result, event } = triggerEvent.payload;
      const about = result ? Built.decode(result).payload.job : event;
      emit(Rang.make({ text: `${status} ${about}` }));
    });
  const shop = await createWorkshop({
    ...{ hasSpeaker: false, hasBell: false, agents: [desk] },
    setup: { store, name: 'support' },
    how: { contextId: 'yard' },
    ...options,
  });
  stopAfterwards(shop.app);
  return { ...shop, calls };
}
type WorkshopOptions = Parameters<typeof createWorkshop>[0];
type Shop = Awaited<ReturnType<typeof open>>;

/** What is in the conversation: each event with what it says. */
const logOf = async (store: AgentNetworkStore, place = key): Promise<string[]> =>
  (await store.readContext(place)).events.map(({ name, payload }) => {
    const { text, job, status } = payload as { text?: string; job?: string; status?: string };
    return [name.replace('m4trix:', ''), text ?? job ?? status].filter(Boolean).join(' ');
  });

const waitingIn = ({ network }: Shop, place = key): number =>
  network.getRunPlaces().waitingIn(place).length;
const until = (check: () => void | Promise<void>): Promise<void> =>
  soon(vi.waitFor(check, { interval: 1 }));

type Options = {
  readonly principal?: Principal;
  /** What the store of `builder` does. */
  readonly wrap?: (store: AgentNetworkStore) => AgentNetworkStore;
  /** Whether the runs of a process that is gone are carried on. */
  readonly recovery?: boolean;
};

/**
 * `builder` has begun a build in the conversation, and a run of `one` goes on there. Now the build is
 * over, and the agent that would hear of it is at work.
 */
async function endedBuild(
  job = 'a',
  { principal, wrap = (it) => it, recovery = true }: Options = {},
) {
  const by = { contextId, ...(principal && { principal }) };
  const start = { recovery: recovery && {} };
  const place = storeKeyOf({ contextId, principalId: principal?.id });
  const shared = sharedStore();
  const lineOfOne = breakableConnection(shared.store);
  const line = breakableConnection(shared.store);
  const one = await open(lineOfOne.store, { start });
  const builder = await open(wrap(line.store), { start });
  const ordered = await builder.app.start(order(job), by);
  await soon(ordered.outcome());
  await builder.buildOf(job);
  const run = await one.app.start(say('1'), by);
  builder.doors.open(job);
  await until(() => expect(waitingIn(one, place)).toBe(1));
  const before = [`order ${job}`, 'child.started', `ordered ${job}`, 'run.completed', 'say 1'];
  expect(await logOf(shared.store, place)).toEqual(before);
  /** What was logged after that. */
  const since = async (): Promise<string[]> =>
    (await logOf(shared.store, place)).slice(before.length);
  const expectNoWarning = (): void =>
    expect([one.warned, builder.warned].map(({ mock }) => mock.calls)).toEqual([[], []]);
  return { shared, one, builder, run, line, lineOfOne, since, expectNoWarning };
}

describe('the end of a detached run', () => {
  it('is told in the run that goes on there, with its answer', async () => {
    const { one, builder, run, since, expectNoWarning } = await endedBuild();
    one.calls.open('1');
    expect((await soon(run.outcome())).status).toBe('completed');
    // The agent reads the answer: that is how it knows what was built.
    expect(await since()).toEqual([
      ...['said 1', 'child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    await soon(one.expectNothingLeft());
    await soon(builder.expectAllOver());
    expectNoWarning();
  });

  it('is told when it has failed, too', async () => {
    const { one, run, since } = await endedBuild('bad');
    one.calls.open('1');
    await soon(run.outcome());
    expect(await since()).toEqual([
      ...['said 1', 'child.ended failed', 'rang failed build', 'run.completed'],
    ]);
  });

  it('is told to nobody but the principal that both runs are for', async () => {
    const { shared, one, run, since } = await endedBuild('a', { principal: { id: 'ada' } });
    one.calls.open('1');
    await soon(run.outcome());
    expect(await since()).toEqual([
      ...['said 1', 'child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    expect(await logOf(shared.store)).toEqual([]);
  });

  it('is told in a run of its own by the other process when its own is gone', async () => {
    const { one, run, line, since, expectNoWarning } = await endedBuild();
    line.cut();
    await soon(run.cancel());
    await until(async () => expect(await since()).toHaveLength(4));
    expect(await since()).toEqual([
      ...['run.cancelled', 'child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    await soon(one.expectNothingLeft());
    expectNoWarning();
  });

  it('is told once by the other process, which has it from its own and has found it, too', async () => {
    const { one, run, line, since, expectNoWarning } = await endedBuild();
    line.cut();
    // It is for whoever finds what is still to be told.
    await soon(vi.waitFor(() => expect(waitingIn(one)).toBe(2), { timeout: MINUTE }));
    one.calls.open('1');
    await soon(run.outcome());
    expect(await since()).toEqual([
      ...['said 1', 'child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    await soon(one.expectNothingLeft());
    expectNoWarning();
  });

  it('is left to the other process when its own is stopped', async () => {
    const { one, builder, run, since, expectNoWarning } = await endedBuild();
    await soon(builder.app.stop());
    one.calls.open('1');
    await soon(run.outcome());
    expect((await since()).slice(1)).toEqual([
      ...['child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    expectNoWarning();
  });

  it('is told by its own process when that has left it to the other one, which is gone', async () => {
    let isRefused = false;
    const refuse = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, (call, goOn) =>
        isRefused && call === 'runs.open' ? Promise.reject(new Error('no')) : goOn(),
      );
    const { builder, lineOfOne, since } = await endedBuild('a', { wrap: refuse });
    isRefused = true;
    await until(() => expect(waitingIn(builder)).toBe(0));
    isRefused = false;
    expect(await since()).toEqual([]);

    // Nobody has the run any more. Who carries it on has what it was sent.
    lineOfOne.cut();
    await soon(vi.waitFor(() => expect(waitingIn(builder)).toBe(1), { timeout: MINUTE }));
    builder.calls.open('1');
    await until(async () => expect(await since()).toHaveLength(5));
    await soon(builder.expectAllOver());
    lineOfOne.mend();
    expect(await since()).toEqual([
      ...['run.recovered', 'said 1'],
      ...['child.ended completed', 'rang completed a', 'run.completed'],
    ]);
  });

  it('is told by its own process when that has left it to the other one, which is stopped', async () => {
    let isRefused = false;
    const refuse = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, (call, goOn) =>
        isRefused && call === 'runs.open' ? Promise.reject(new Error('no')) : goOn(),
      );
    const { one, builder, since, expectNoWarning } = await endedBuild('a', {
      wrap: refuse,
      recovery: false,
    });
    isRefused = true;
    await until(() => expect(waitingIn(builder)).toBe(0));
    isRefused = false;
    await soon(one.app.stop());
    await soon(vi.waitFor(async () => expect(await since()).toHaveLength(4), { timeout: MINUTE }));
    expect(await since()).toEqual([
      ...['run.cancelled', 'child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    await soon(builder.expectAllOver());
    expectNoWarning();
  });

  it('is told in the run that goes on there when that of the other process is handed over', async () => {
    const { one, builder, since, expectNoWarning } = await endedBuild();
    await soon(one.app.stop());
    builder.calls.open('1');
    await until(async () => expect(await since()).toHaveLength(5));
    expect(await since()).toEqual([
      ...['run.recovered', 'said 1'],
      ...['child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    await soon(builder.expectAllOver());
    expectNoWarning();
  });

  it('is told where the run was when the other process is stopped, and leaves none', async () => {
    const { one, builder, since, expectNoWarning } = await endedBuild('a', { recovery: false });
    await soon(one.app.stop());
    await until(async () => expect(await since()).toHaveLength(4));
    expect(await since()).toEqual([
      ...['run.cancelled', 'child.ended completed', 'rang completed a', 'run.completed'],
    ]);
    expect(builder.calls.reached).toEqual([]);
    await soon(builder.expectAllOver());
    expectNoWarning();
  });

  it('is told once by a process that has lost the run, and has it back to end it', async () => {
    let isSilent = true;
    /** The store does not hear that the build is over, and nothing else of its process either. */
    const silence = (store: AgentNetworkStore): AgentNetworkStore =>
      connectionTo(store, (call, goOn, [it]) => {
        const isOfBuild = (it as Partial<RunRecord>).key?.contextId === 'yard';
        const isKept = call === 'runs.heartbeat' || (call === 'runs.close' && isOfBuild);
        return isSilent && isKept ? Promise.reject(new Error('down')) : goOn();
      });
    const { shared, builder, run, since } = await endedBuild('a', {
      wrap: silence,
      recovery: false,
    });
    // Another process takes the build over, and is gone before it has ended it.
    await vi.advanceTimersByTimeAsync(MINUTE);
    const claim = { owner: 'somebody else', leaseMs: 1, network: 'support', limit: 10 };
    // With what says that its end is still to be told.
    const claimed = await shared.runs.claim(claim);
    expect(claimed.map(({ key }) => key.contextId)).toEqual(['yard', 'yard']);
    isSilent = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    // This one finds it in its way, and ends it: that is what it has said of it before.
    builder.doors.open('b');
    const next = await soon(builder.app.start(build('b'), { contextId: 'yard' }));
    await soon(next.outcome());
    await until(() => expect(waitingIn(builder)).toBe(2));

    await soon(run.cancel());
    await soon(builder.expectAllOver());
    expect(await since()).toEqual([
      ...['run.cancelled', 'child.ended completed', 'rang completed a', 'run.completed'],
    ]);
  });

  it('is not told in a conversation that is deleted', async () => {
    const { shared, one, builder, expectNoWarning } = await endedBuild();
    await soon(builder.app.deleteConversation({ contextId }));
    one.calls.open('1');
    await soon(one.expectNothingLeft());
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await logOf(shared.store)).toEqual([]);
    expectNoWarning();
  });
});

describe('the run that the end of a detached run begins', () => {
  /** Its runs wait for events from outside, as another one has `endsOn`. */
  const options: WorkshopOptions = {
    ...{ endsOn: [Ordered], start: { idleTimeout: '1 minute' } },
    ...{ agents: [], hasSpeaker: true },
  };

  /** The build is over after the run it was begun in, and the agent that hears of it is at work. */
  async function begunByReport() {
    const shared = sharedStore();
    const calls = createDoors();
    const slow = Agent.of('slow')
      .listensTo([ChildRunEnded])
      .logic(({ signal }) => calls.pass('slow', signal));
    const builder = await open(shared.store, { ...options, agents: [slow] });
    const one = await open(shared.store, options);
    builder.releaseAll();
    const ordered = await builder.app.start(order('a'), { contextId });
    await soon(ordered.outcome());
    await builder.buildOf('a');
    builder.doors.open('a');
    await until(() => expect(calls.reached).toEqual(['slow']));
    const since = async (): Promise<string[]> => (await logOf(shared.store)).slice(4);
    return { builder, one, calls, since };
  }

  it('is complete once nothing is left to do in it', async () => {
    const { builder, calls, since } = await begunByReport();
    calls.open('slow');
    await soon(builder.expectAllOver());
    expect(await since()).toEqual(['child.ended completed', 'run.completed']);
  });

  it('is like any other once a message of another process has come into it', async () => {
    const { builder, one, calls, since } = await begunByReport();
    const steering = one.app.start(say('hi'), { contextId, whenBusy: 'steer' });
    await until(() => expect(waitingIn(builder)).toBe(1));
    calls.open('slow');
    const run = await soon(steering);
    // As it would be for a run that began with that.
    expect(await soon(run.outcome())).toMatchObject({
      ...{ status: 'failed', payload: { error: { kind: 'idle-timeout' } } },
    });
    expect(await since()).toEqual(['child.ended completed', 'say hi', 'said hi', 'run.failed']);
  });
});
