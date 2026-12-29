import { describe, expect, it } from 'vitest';
import { Go, staff, untilAborted, untilRunEnds, Word, type Work } from './handover.spec-helper.js';
import { storeKeyOf } from './history.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  deployment,
  SECOND,
  startWith,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { isFencedError, type RunRecord } from './stores/run-ledger.js';

/**
 * A run has one owner at a time, and the store compares each write with it. The next process gets the
 * run with `release`: so all that this one has to say comes before that, and what does not make it is
 * refused once the next one has the run.
 */

useFakeProcesses();

/** What changes a run. `heartbeat` says nothing of it, and `release` gives it up. */
const WRITES = ['append', 'appendAll', 'runs.open', 'runs.note', 'runs.close'];

/** An editor who does something once, says so, and does not leave by itself. */
const noting: Work = async ({ once, emit, signal, attempt }) => {
  await once('told', async () => attempt);
  emit(Word.make({ text: `try ${attempt}` }));
  if (attempt === 1) await new Promise((resolve) => signal.addEventListener('abort', resolve));
};

/**
 * The run `r` is with a process whose calls of the store are listed with how they went. Those for
 * which `isHeldBack` holds do not get there until `letGo`.
 */
async function listed(work: Work, isHeldBack: (name: string) => boolean = () => false) {
  const servers = deployment(createInMemoryNetworkStore({ durable: true }));
  const { opened, open: letGo } = createDoor();
  const calls: Array<{ name: string; how: string }> = [];
  const store = connectionTo(servers.store, async (name, goOn) => {
    const call = { name, how: 'on its way' };
    calls.push(call);
    if (isHeldBack(name)) await opened;
    return goOn().then(
      (answer) => {
        call.how = 'done';
        return answer;
      },
      (error) => {
        call.how = isFencedError(error) ? 'refused' : String(error);
        throw error;
      },
    );
  });
  const old = await startWith(store, staff('old', work));
  await soon(old.app.start(Go.make({}), { contextId, runId: 'r' }));
  return { servers, calls, letGo, old };
}

describe('what a process that hands a run over writes into it', () => {
  it('is in the store before the next one can have it, and nothing comes after that', async () => {
    const begun: number[] = [];
    // What the agent does once takes a second longer than its process has the run.
    const finishing: Work = async (context) => {
      await context.once('told', async () => {
        begun.push(context.attempt);
        await untilAborted(context).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, SECOND));
      });
    };
    const { servers, calls, old } = await listed(finishing);
    await waitUntil(async () => expect(await servers.log()).toEqual(['go', 'draft']));
    const { owner } = (await servers.record('r')) as RunRecord;
    await servers.start(staff('new', finishing));
    await soon(old.app.stop());
    await untilRunEnds(servers);
    await wait(10 * SECOND);
    expect(begun).toEqual([1]);
    const names = calls.map(({ name }) => name);
    const givenUpAt = names.indexOf('runs.releaseRun');
    expect(givenUpAt).toBeGreaterThan(0);
    expect(names.slice(givenUpAt).filter((name) => WRITES.includes(name))).toEqual([]);
    expect(calls.filter(({ how }) => how !== 'done')).toEqual([]);
    const { owner: next, epoch } = (await servers.record('r')) as RunRecord;
    expect(next).not.toEqual(owner);
    expect(epoch).toBe(2);
  });

  /** The process stops while a call `held` is on its way, which gets there after `then`. */
  const tooLate = async (held: string, then: (servers: Deployment) => Promise<unknown>) => {
    let isSlow = false;
    const { servers, calls, letGo, old } = await listed(noting, (name) => isSlow && name === held);
    await waitUntil(async () => expect(await servers.log()).toEqual(['go', 'draft']));
    isSlow = true;
    const before = calls.length;
    await waitUntil(() => expect(calls.slice(before).map(({ name }) => name)).toContain(held));
    await soon(old.app.stop());
    await then(servers);
    letGo();
    await wait(SECOND);
    const late = calls.filter(({ name, how }) => name === held && how !== 'done');
    expect(late.map(({ how }) => how)).toEqual(['refused']);
    expect(old.error).not.toHaveBeenCalled();
    return servers;
  };

  it.each(['append', 'runs.note'])('is refused when it gets there later: %s', async (held) => {
    const servers = await tooLate(held, async (servers) => {
      await servers.start(staff('new', noting));
      await untilRunEnds(servers);
    });
    const goesOn = ['run.recovered', 'word', 'done', 'run.completed'];
    expect(await servers.log()).toEqual(['go', 'draft', ...goesOn]);
    expect(await servers.record('r')).toMatchObject({ epoch: 2, crashes: 0, open: false });
  });

  it.each([
    'append',
    'runs.note',
  ])('is refused by a new run with its id, too, whose epoch is the same: %s', async (held) => {
    const servers = await tooLate(held, async ({ store, start }) => {
      await store.deleteContext?.(storeKeyOf({ contextId }));
      const { app } = await start(staff('new', untilAborted));
      await soon(app.start(Go.make({}), { contextId, runId: 'r' }));
    });
    expect(await servers.log()).toEqual(['go', 'draft']);
    expect(await servers.record('r')).toMatchObject({ epoch: 1, open: true });
  });
});
