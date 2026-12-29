import { describe, expect, it, vi } from 'vitest';
import { eventually } from '../agent-network/fake-clock.spec-helper.js';
import {
  Answer,
  contextId,
  createDoor,
  Go,
  type Logic,
  open,
  Step,
  sharedStore,
  soon,
  startProcess,
  useFakeProcesses,
} from '../agent-network/processes.spec-helper.js';
import { connectionTo } from '../agent-network/stores/connection.spec-helper.js';
import type { Page } from './page.spec-helper.js';
import type { AcceptedRun } from './types.js';

/** A request that is sent again gets to another process than the first one did. */

useFakeProcesses();

const again = { 'idempotency-key': 'k' };
const allOf = ['go', 'step', 'answer', 'm4trix:run.completed'];

/** Two processes, and what their agents were given to do. */
async function two() {
  const shared = sharedStore();
  const door = createDoor();
  const begun: string[] = [];
  const logic: Logic = async ({ emit }) => {
    begun.push('');
    emit(Step.make({ n: begun.length }));
    await door.opened;
    emit(Answer.make({ at: new Date(0) }));
  };
  const [here, there] = [await startProcess(shared, logic), await startProcess(shared, logic)];
  return { shared, here, there, begun, answer: door.open };
}

const withoutWait = (page: Page) => page.names().filter((name) => name !== 'm4trix:run.queued');

describe('a request that is sent again to another process', () => {
  it('gets the stream of the run as that goes on, with the same ids', async () => {
    const { here, there, begun, answer } = await two();
    const first = open(here.app, again);
    await vi.waitFor(() => expect(first.names()).toEqual(['go', 'step']));
    const second = open(there.app, again);
    await eventually(() => expect(second.names()).toEqual(['go', 'step']));
    answer();
    await soon(Promise.all([first.done, second.done]));
    expect(second.names()).toEqual(allOf);
    expect(second.events()).toEqual(first.events());
    expect(second.frames.map(({ id }) => id)).toEqual(first.frames.map(({ id }) => id));
    expect(begun).toHaveLength(1);
  });

  it('gets that of the run that is over, and the same 202', async () => {
    const { here, there, begun, answer } = await two();
    answer();
    const json = { ...again, accept: 'application/json' };
    const accepted = (await soon(open(here.app, json).done)) as AcceptedRun;
    const first = open(here.app, { 'last-event-id': accepted.lastEventId });
    await soon(first.done);
    expect(first.names()).toEqual(allOf.slice(1));
    const second = open(there.app, again);
    await soon(second.done);
    expect(second.names()).toEqual(allOf);
    expect(await soon(open(there.app, json).done)).toEqual(accepted);
    expect(begun).toHaveLength(1);
  });

  it.each([
    ['ids of their own', undefined],
    ['the id of the client', 'r1'],
  ])('two that wait get one run as soon as one begins (%s)', async (_, run) => {
    const { shared, here, there, begun, answer } = await two();
    const busy = await here.app.start(Go.make({}), { contextId });
    const first = open(here.app, again, run);
    await eventually(() => expect(first.names()).toEqual(['m4trix:run.queued']));
    const second = open(there.app, again, run);
    const third = open(there.app, again, run);
    const gone = open(there.app, again, run);
    for (const page of [second, third, gone]) {
      await eventually(() => expect(page.names()).toEqual(['m4trix:run.queued']));
    }
    const position = gone.lastEventId();
    gone.leave();

    answer();
    await soon(busy.outcome());
    await soon(Promise.all([first.done, second.done, third.done]));
    const back = open(there.app, { 'last-event-id': position });
    await soon(back.done);
    for (const page of [first, second, third, back]) expect(withoutWait(page)).toEqual(allOf);
    // Whoever comes back after that is in the run that it is now.
    const idsOf = (page: Page) => page.frames.slice(-allOf.length).map(({ id }) => id);
    expect(idsOf(first)[0]).toEqual(expect.any(String));
    for (const page of [second, third, back]) expect(idsOf(page)).toEqual(idsOf(first));
    const late = open(there.app, { 'last-event-id': idsOf(second)[1] as string });
    await soon(late.done);
    expect(late.names()).toEqual(allOf.slice(2));
    expect(await shared.stored()).toEqual([...allOf, ...allOf]);
    expect(begun).toHaveLength(2);
    expect(there.error).not.toHaveBeenCalled();
  });

  it('has no key in common with a start of the app, on whichever server', async () => {
    const { here, there, begun, answer } = await two();
    answer();
    const start = { contextId, idempotencyKey: again['idempotency-key'] };
    const started = await here.app.start(Go.make({}), start);
    await soon(started.outcome());
    const sent = open(there.app, again);
    await soon(sent.done);
    expect(sent.events()[0]?.meta.runId).not.toBe(started.runId);
    expect(begun).toHaveLength(2);

    const sentAgain = open(here.app, again);
    await soon(sentAgain.done);
    expect(sentAgain.events()).toEqual(sent.events());
    const startedAgain = await soon(there.app.start(Go.make({}), start));
    expect([startedAgain.duplicate, startedAgain.runId]).toEqual([true, started.runId]);
    expect(begun).toHaveLength(2);
  });

  it('a position is not one of a run that only asks whether it may have the same id', async () => {
    const { shared, here, begun, answer } = await two();
    const first = open(here.app, again, 'r1');
    await vi.waitFor(() => expect(first.names()).toEqual(['go', 'step']));
    const door = createDoor();
    const store = connectionTo(shared.store, async (call, goOn) => {
      if (call === 'runs.open') await door.opened;
      return goOn();
    });
    const there = await startProcess({ ...shared, store }, async () => {});
    const second = open(there.app, again, 'r1');
    await vi.advanceTimersByTimeAsync(100);
    const back = open(there.app, { 'last-event-id': first.lastEventId() });
    await vi.advanceTimersByTimeAsync(100);
    door.open();
    answer();
    // As if nobody asked: it goes on with the run where that is.
    await soon(Promise.all([back.done, second.done]));
    expect(back.names()).toEqual(allOf.slice(allOf.indexOf('step') + 1));
    expect(second.names()).toEqual(allOf);
    expect(begun).toHaveLength(1);
  });

  it('a position of a run that waits in one process is not known in another', async () => {
    const { here, there, answer } = await two();
    await here.app.start(Go.make({}), { contextId });
    const first = open(here.app, again);
    await eventually(() => expect(first.names()).toEqual(['m4trix:run.queued']));
    const elsewhere = open(there.app, { 'last-event-id': first.lastEventId() });
    expect(await soon(elsewhere.done)).toEqual({ error: 'run_not_found' });
    expect(elsewhere.status()).toBe(404);
    answer();
    await soon(first.done);
  });
});
