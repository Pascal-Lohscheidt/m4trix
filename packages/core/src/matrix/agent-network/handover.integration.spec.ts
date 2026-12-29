import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import {
  atWork,
  Draft,
  Go,
  staff,
  timeOf,
  untilAborted,
  untilRunEnds,
  Word,
  type Work,
  wholeLog,
} from './handover.spec-helper.js';
import { contextId, createDoor, soon, useFakeProcesses } from './processes.spec-helper.js';
import { type Deployment, deployment, SECOND, wait } from './recovery.spec-helper.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * `app.stop()` leaves the runs that go on to the next process, when others share the store and carry
 * on the runs of each other: a deploy ends no run.
 */

useFakeProcesses();

describe('a run that goes on when its app stops', () => {
  it('goes on in the next process, at once', async () => {
    const { servers, old, next } = await atWork(untilAborted);
    expect(await timeOf(() => old.app.stop())).toBeLessThan(SECOND);
    // It looks for such runs every two seconds.
    expect(await timeOf(() => untilRunEnds(servers))).toBeLessThan(3 * SECOND);

    expect(await servers.log()).toEqual(wholeLog);
    expect(await servers.events()).toMatchObject([
      {},
      { payload: { by: 'old' } },
      { payload: { attempt: 2 } },
      { payload: { by: 'new' } },
      { payload: { reason: 'settled' } },
    ]);
    expect(await servers.record('r')).toMatchObject({ epoch: 2, crashes: 0 });
    for (const { error, warn } of [old, next]) {
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it('has time to end by itself when there is a drain', async () => {
    const { servers, old, run } = await atWork(() => wait(3 * SECOND));
    const took = await timeOf(() => old.app.stop({ drain: '10 seconds' }));
    expect(took).toBeLessThan(4 * SECOND);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect(await servers.log()).toEqual(['go', 'draft', 'done', 'run.completed']);
    expect(await servers.record('r')).toMatchObject({ epoch: 1 });
  });

  it('goes on elsewhere when the time to drain is up', async () => {
    const { servers, old } = await atWork(untilAborted);
    const took = await timeOf(() => old.app.stop({ drain: '10 seconds' }));
    expect(took).toBeGreaterThanOrEqual(10 * SECOND);
    expect(took).toBeLessThan(11 * SECOND);
    await untilRunEnds(servers);
    expect(await servers.log()).toEqual(wholeLog);
  });

  it('keeps all that was emitted before, and nothing that comes after', async () => {
    const [reached, slow] = [createDoor(), createDoor()];
    const store = createInMemoryNetworkStore({ durable: true });
    const servers = deployment(
      onEachWrite(store, async ({ name, meta }, goOn) => {
        if (name === 'word' && meta.agentId === 'editor') {
          reached.open();
          await slow.opened;
        }
        return goOn();
      }),
    );
    const speak: Work = async ({ emit, signal, attempt }) => {
      for (const text of ['one', 'two', 'three']) emit(Word.make({ text }));
      if (attempt > 1) return;
      await untilAborted({ signal }).catch(() => {});
      emit(Word.make({ text: 'late' }));
      throw signal.reason;
    };
    const old = await servers.start(staff('old', speak));
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await servers.start(staff('new', speak));
    await soon(reached.opened);
    const stopped = old.app.stop();
    await wait(SECOND);
    // Nobody else has it, as this process is not through with it.
    expect(await servers.record('r')).toMatchObject({ epoch: 1, abandoned: false });
    slow.open();
    await soon(stopped);
    expect(await servers.log()).toEqual(['go', 'draft', 'word', 'word', 'word']);
    await untilRunEnds(servers);
    const words = (await servers.events()).filter(({ name }) => name === 'word');
    expect(words.map(({ payload }) => payload)).toEqual([
      ...[{ text: 'one' }, { text: 'two' }, { text: 'three' }],
    ]);
    expect(await servers.record('r')).toMatchObject({ epoch: 2 });
  });

  it('is not taken by others while an agent still leaves', async () => {
    let isGone = false;
    const { servers, old } = await atWork(
      async (context) => {
        await untilAborted(context).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 4 * SECOND));
        isGone = true;
      },
      // Shorter than what the agent needs.
      { lease: SECOND },
    );
    const stopped = old.app.stop();
    await wait(3 * SECOND);
    expect(isGone).toBe(false);
    expect(await servers.record('r')).toMatchObject({ epoch: 1, crashes: 0 });
    await soon(stopped);
    expect(isGone).toBe(true);
    await untilRunEnds(servers);
    expect(await servers.record('r')).toMatchObject({ epoch: 2, crashes: 0 });
    expect(await servers.log()).toEqual(wholeLog);
  });
});

describe('what an agent has begun with ctx.once', () => {
  it('may come to its end, and is not done again', async () => {
    const paid: string[] = [];
    const wentOn: string[] = [];
    const paying = createDoor();
    const pay =
      (by: string): Work =>
      async ({ once }) => {
        const receipt = await once('pay', async () => {
          paying.open();
          await new Promise((resolve) => setTimeout(resolve, 2 * SECOND));
          paid.push(by);
          return `paid by ${by}`;
        });
        wentOn.push(`${by}: ${receipt}`);
        await once('thank', async () => void paid.push(`thanks by ${by}`));
      };
    const servers = deployment();
    const old = await servers.start(staff('old', pay('old')));
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(paying.opened);
    await soon(old.app.stop());
    expect(paid).toEqual(['old']);

    await servers.start(staff('new', pay('new')));
    await untilRunEnds(servers);
    expect(paid).toEqual(['old', 'thanks by new']);
    // Here it went no further: what comes next is for the other one.
    expect(wentOn).toEqual(['new: paid by old']);
    expect(old.error).not.toHaveBeenCalled();
  });

  it('is waited for when its agent did not', async () => {
    const paid: string[] = [];
    const paying = createDoor();
    const clerk = (by: string) =>
      Agent.of('clerk')
        .listensTo([Draft])
        .logic(({ once }) => {
          void once('pay', async () => {
            paying.open();
            await new Promise((resolve) => setTimeout(resolve, 2 * SECOND));
            paid.push(by);
            return by;
          });
        });
    const servers = deployment();
    const old = await servers.start([...staff('old', untilAborted), clerk('old')]);
    await old.app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(paying.opened);
    await soon(old.app.stop());
    expect(paid).toEqual(['old']);
    await servers.start([...staff('new'), clerk('new')]);
    await untilRunEnds(servers);
    expect(paid).toEqual(['old']);
  });

  it('is done again when it does not come to its end in time', async () => {
    const paid: string[] = [];
    const pay =
      (by: string): Work =>
      ({ once }) =>
        once('pay', async () => {
          await new Promise((resolve) => setTimeout(resolve, 60 * SECOND));
          paid.push(by);
        });
    const { servers, old } = await atWork(pay('old'));
    expect(await timeOf(() => old.app.stop())).toBeLessThan(6 * SECOND);
    await untilRunEnds(servers);
    // Whoever does it hears of its `idempotencyKey` for that.
    expect(paid).toEqual([]);
    expect(await servers.log()).toEqual(wholeLog);
  });

  /** Tries a step whenever it is told to, itself and in a tool, and says what came of that. */
  const trying = async (servers: Deployment) => {
    const [atWork, goOn] = [createDoor(), createDoor()];
    const taken: string[] = [];
    const errors: unknown[] = [];
    const reasons: unknown[] = [];
    const tell = (error: unknown): void => void errors.push(error);
    const pay = Tool.of({ name: 'pay', description: 'Pays' }).define(({ once }) =>
      once('pay', () => void taken.push('tool')),
    );
    const payer = Agent.of('payer')
      .listensTo([Go])
      .tools([pay])
      .logic(async ({ once, signal, tools }) => {
        signal.addEventListener('abort', () => reasons.push(signal.reason));
        atWork.open();
        await goOn.opened;
        await once('pay', () => void taken.push('agent')).catch(tell);
        await tools.get(pay).execute().catch(tell);
      });
    const { app, error } = await servers.start([payer]);
    await app.start(Go.make({}), { contextId, runId: 'r' });
    await soon(atWork.opened);
    return { app, error, taken, errors, reasons, goOn };
  };

  it('is all that it does: no step begins after the stop, in the agent or in a tool', async () => {
    const { app, error, taken, errors, reasons, goOn } = await trying(deployment());
    const stopped = app.stop();
    await wait(SECOND);
    goOn.open();
    await soon(stopped);
    await wait(10 * SECOND);
    expect(taken).toEqual([]);
    // It is not over, and nobody has cancelled it.
    expect(reasons).toEqual([
      expect.objectContaining({ name: 'NetworkStoppedError', goesOnElsewhere: true }),
    ]);
    expect(errors[0]).toBe(reasons[0]);
    expect(errors[1]).toBe(reasons[0]);
    expect(error).not.toHaveBeenCalled();
  });

  it('is not hurried while the app drains: new steps begin as always', async () => {
    const servers = deployment();
    const { app, taken, errors, goOn } = await trying(servers);
    const stopped = app.stop({ drain: '10 seconds' });
    await wait(5 * SECOND);
    goOn.open();
    await soon(stopped);
    expect(taken).toEqual(['agent', 'tool']);
    expect(errors).toEqual([]);
    expect(await servers.log()).toEqual(['go', 'run.completed']);
  });
});
