import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import {
  Done,
  Go,
  timeOf,
  untilAborted,
  untilLogged,
  untilRunEnds,
} from './handover.spec-helper.js';
import { contextId, createDoor, key, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  deployment,
  SECOND,
  startWith,
  storeCall,
  wait,
} from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import type { RunLedger } from './stores/run-ledger.js';

/**
 * A run waits for its turn, gets it, and asks the store for its place, just when its process stops.
 * Only the store knows then whether the run has begun. If it has, it is a run like any other, and is
 * carried on. If not, it is refused like all that wait. A stored message that nobody answers is
 * neither.
 */

useFakeProcesses();

type Policy = 'queue' | 'interrupt' | 'steer';
const policies: Policy[] = ['queue', 'interrupt', 'steer'];
const drains = [undefined, '20 seconds'] as const;
const cases = policies.flatMap((whenBusy) =>
  drains.map((drain) => ({ whenBusy, drain, title: `${whenBusy}, drain: ${drain ?? 'none'}` })),
);

/** Does all the work of a run, which is over with its answer. */
const worker = (by: string, work: (runId: string, signal: AbortSignal) => Promise<unknown>) => [
  Agent.of('worker')
    .listensTo([Go])
    .emits([Done])
    .logic(async ({ emit, signal, triggerEvent }) => {
      await work(triggerEvent.meta.runId, signal);
      emit(Done.make({ by }));
    }),
];

/** Another run gets into the conversation first, and is over after some time. */
async function beFaster({ store }: Deployment): Promise<void> {
  const { runs } = store;
  const own = { key, runId: 'x', slot: 'exclusive', network: 'support', data: {} } as const;
  const { run } = await (runs as RunLedger).open({ ...own, owner: 'x', leaseMs: 30 * SECOND });
  setTimeout(() => void runs?.close(run), 3 * SECOND);
}

type Answer = (
  goOn: () => Promise<unknown>,
  asked: number,
  servers: Deployment,
) => Promise<unknown>;

/**
 * The store of a process, and when that asks it for the place of the run `w`, once `r` is over.
 * `answer` is what becomes of each such call.
 */
function askingFor(servers: Deployment, answer: Answer) {
  const asked = createDoor();
  let calls = 0;
  const store = connectionTo(servers.store, async (name, goOn, args) => {
    const isAsking = name === 'runs.open' && storeCall(name, args).runId === 'w';
    // Before that the answer is that it has to wait.
    if (!isAsking || (await servers.record('r'))?.open) return goOn();
    asked.open();
    return (await answer(goOn, ++calls, servers)) as never;
  });
  return { store, asked: asked.opened };
}

/** The run `w` waits for `r` in a process that stops as soon as `w` asks for its place. */
async function stopAtItsTurn(
  { whenBusy, drain }: { whenBusy: Policy; drain?: '20 seconds' | undefined },
  answer: Answer,
) {
  const servers = deployment();
  const end = createDoor();
  const { store, asked } = askingFor(servers, answer);
  const old = await startWith(
    store,
    worker('old', (runId, signal) =>
      Promise.race([runId === 'r' ? end.opened : wait(SECOND), untilAborted({ signal })]),
    ),
    { endsOn: Done },
  );
  const next = await servers.start(
    worker('new', async () => {}),
    { endsOn: Done },
  );
  await soon(old.app.start(Go.make({}), { contextId, runId: 'r' }));
  await untilLogged(servers, ['go']);
  // The start comes back when it is known what becomes of its event, which may be much later.
  const waiting = old.app.start(Go.make({}), { contextId, runId: 'w', whenBusy });
  const outcome = waiting.then((run) => run.outcome()).catch((error: Error) => error);
  if (whenBusy !== 'interrupt') {
    await wait(SECOND);
    end.open();
  }
  await soon(asked);
  const took = await timeOf(() => old.app.stop(drain && { drain }));
  return { servers, old, next, outcome, took };
}

/** The names of what the conversation has of the run `w`. */
const logOf = async ({ events }: ReturnType<typeof deployment>) =>
  (await events())
    .filter(({ meta }) => meta.runId === 'w')
    .map(({ name }) => name.replace('m4trix:', ''));

const pass = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const never = new Promise<never>(() => {});
const carriedOn = ['go', 'run.recovered', 'done', 'run.completed'];
const byItself = ['go', 'done', 'run.completed'];

describe('a run that gets its turn while its process stops', () => {
  it.each(cases)('goes on when the store has begun it ($title)', async (how) => {
    const { servers, outcome } = await stopAtItsTurn(how, async (goOn) => {
      const answer = await goOn();
      await pass(SECOND);
      return answer;
    });
    await untilRunEnds(servers, 'w');
    expect(await logOf(servers)).toEqual(how.drain ? byItself : carriedOn);
    expect(await outcome).toMatchObject(
      how.drain ? { status: 'completed' } : { name: 'NetworkStoppedError', goesOnElsewhere: true },
    );
  });

  it.each(cases)('is refused when the store says that it has to wait on ($title)', async (how) => {
    const { servers, outcome, took } = await stopAtItsTurn(how, async (goOn, _, servers) => {
      await beFaster(servers);
      await pass(SECOND);
      return goOn();
    });
    expect(await soon(outcome)).toEqual({ status: 'cancelled', payload: { reason: 'shutdown' } });
    // Not at the end of the time to drain.
    expect(took).toBeLessThan(2 * SECOND);
    await wait(30 * SECOND);
    expect(await logOf(servers)).toEqual([]);
    expect(await servers.record('w')).toBeUndefined();
  });

  it.each(cases)('goes on when the answer of the store is lost ($title)', async (how) => {
    const { servers } = await stopAtItsTurn(how, async (goOn, asked) => {
      const answer = await goOn();
      await pass(SECOND);
      if (asked === 1) throw new Error('connection lost');
      return answer;
    });
    await untilRunEnds(servers, 'w');
    expect(await logOf(servers)).toEqual(how.drain ? byItself : carriedOn);
  });

  it.each(cases)('is asked for again when the store has not heard of it ($title)', async (how) => {
    const { servers } = await stopAtItsTurn(how, async (goOn, asked) => {
      await pass(SECOND);
      if (asked === 1) throw new Error('connection lost');
      return goOn();
    });
    await untilRunEnds(servers, 'w');
    expect(await logOf(servers)).toEqual(how.drain ? byItself : carriedOn);
  });

  it.each(cases)('goes on when the store begins it, and never says so ($title)', async (how) => {
    const { servers, took } = await stopAtItsTurn(how, async (goOn) => {
      await goOn();
      return never;
    });
    expect(took).toBeLessThanOrEqual((how.drain ? 30 : 10) * SECOND);
    await untilRunEnds(servers, 'w');
    expect(await logOf(servers)).toEqual(carriedOn);
  });

  it.each(cases)('goes on when the store begins it much later ($title)', async (how) => {
    const { servers, old } = await stopAtItsTurn(how, async (goOn) => {
      await pass(40 * SECOND);
      return goOn();
    });
    await wait(60 * SECOND);
    expect(await logOf(servers)).toEqual(carriedOn);
    expect(old.error).not.toHaveBeenCalled();
  });

  it.each(
    policies,
  )('goes on when the store begins it long after it was refused (%s)', async (whenBusy) => {
    const how = { whenBusy, drain: '20 seconds' } as const;
    const { servers, outcome } = await stopAtItsTurn(how, async (goOn, asked, servers) => {
      // The answer to this one comes after the one to the next.
      if (asked === 1) await pass(15 * SECOND);
      else await beFaster(servers);
      return goOn();
    });
    expect(await soon(outcome)).toEqual({ status: 'cancelled', payload: { reason: 'shutdown' } });
    await wait(60 * SECOND);
    // Whoever has sent it may send it again: the store knows that this is the same one.
    expect(await logOf(servers)).toEqual(carriedOn);
  });

  it.each(cases)('leaves nothing when the store never hears of it ($title)', async (how) => {
    const { servers, outcome } = await stopAtItsTurn(how, () => never);
    expect(await soon(outcome)).toMatchObject({ name: 'NetworkStoppedError' });
    await wait(60 * SECOND);
    expect(await logOf(servers)).toEqual([]);
  });
});

describe('a message that steers a run of another process, when its own one stops at its turn', () => {
  const ways = drains.map((drain) => ({ drain, title: `drain: ${drain ?? 'none'}` }));

  /** `r` goes on in the process `first`, which has `w` from `old` as well. */
  const stopSender = async ({ drain }: (typeof ways)[number], answer: Answer) => {
    const servers = deployment();
    const end = createDoor();
    const { store, asked } = askingFor(servers, answer);
    const working = (runId: string) => (runId === 'r' ? end.opened : wait(SECOND));
    const first = await servers.start(worker('first', working), { endsOn: Done });
    await soon(first.app.start(Go.make({}), { contextId, runId: 'r' }));
    await untilLogged(servers, ['go']);
    const old = await startWith(store, worker('old', working), { endsOn: Done });
    const outcome = old.app
      .start(Go.make({}), { contextId, runId: 'w', whenBusy: 'steer' })
      .then((run) => run.outcome())
      .catch((error: Error) => error);
    await wait(5 * SECOND);
    end.open();
    await soon(asked);
    await soon(old.app.stop(drain && { drain }));
    return { servers, first, old, outcome };
  };

  /** What the conversation has after the run `r`, whichever run that is in. */
  const restOf = async ({ log }: Deployment) => {
    const all = await log();
    expect(all.slice(0, 3)).toEqual(byItself);
    return all.slice(3).filter((name) => name !== 'run.recovered');
  };

  it.each(ways)('is answered once when the store has begun it ($title)', async (how) => {
    const { servers, outcome } = await stopSender(how, async (goOn) => {
      const answer = await goOn();
      await pass(SECOND);
      return answer;
    });
    await wait(30 * SECOND);
    expect(await restOf(servers)).toEqual(byItself);
    if (how.drain) expect(await outcome).toMatchObject({ status: 'completed' });
    else expect(await soon(outcome)).toMatchObject({ name: 'NetworkStoppedError' });
  });

  it.each(ways)('is answered once when the store never says so ($title)', async (how) => {
    const { servers, outcome } = await stopSender(how, async (goOn) => {
      await goOn();
      return never;
    });
    await wait(60 * SECOND);
    expect(await restOf(servers)).toEqual(byItself);
    expect(await soon(outcome)).toMatchObject({ name: 'NetworkStoppedError' });
  });

  it.each(ways)('is answered once when the store begins it much later ($title)', async (how) => {
    const { servers } = await stopSender(how, async (goOn) => {
      await pass(40 * SECOND);
      return goOn();
    });
    await wait(60 * SECOND);
    expect(await restOf(servers)).toEqual(byItself);
  });

  it.each(ways)('is answered once when the store never hears of it ($title)', async (how) => {
    const { servers } = await stopSender(how, () => never);
    await wait(60 * SECOND);
    expect(await restOf(servers)).toEqual(byItself);
  });

  it.each(ways)('goes on where it was sent when it has to wait on ($title)', async (how) => {
    const { servers, outcome } = await stopSender(how, async (goOn, _, servers) => {
      await beFaster(servers);
      await pass(SECOND);
      return goOn();
    });
    expect(await soon(outcome)).toMatchObject({ name: 'NetworkStoppedError' });
    await wait(60 * SECOND);
    expect(await restOf(servers)).toEqual(byItself);
  });
});

describe('others that wait when their process stops', () => {
  it('are refused while the one at its turn goes on, also without recovery', async () => {
    const servers = deployment();
    const end = createDoor();
    const { store, asked } = askingFor(servers, async (goOn) => {
      await pass(SECOND);
      return goOn();
    });
    const { app } = await startWith(
      store,
      worker('old', (runId) => (runId === 'r' ? end.opened : wait(5 * SECOND))),
      { endsOn: Done, start: { recovery: false } },
    );
    await soon(app.start(Go.make({}), { contextId, runId: 'r' }));
    const [first, second] = [
      await soon(app.start(Go.make({}), { contextId, runId: 'w', whenBusy: 'queue' })),
      await soon(app.start(Go.make({}), { contextId, runId: 'v', whenBusy: 'queue' })),
    ];
    end.open();
    await soon(asked);
    const stopped = app.stop({ drain: '20 seconds' });
    expect(await timeOf(() => second.outcome())).toBeLessThan(SECOND);
    expect(await second.outcome()).toMatchObject({ status: 'cancelled' });
    expect(await soon(first.outcome())).toMatchObject({ status: 'completed' });
    await soon(stopped);
    expect(await logOf(servers)).toEqual(byItself);
    expect(await servers.record('v')).toBeUndefined();
  });

  it('begin within the time to drain when an agent that goes on has begun them', async () => {
    const servers = deployment();
    const end = createDoor();
    const { app } = await servers.start(
      [
        Agent.of('worker')
          .listensTo([Go])
          .emits([Go, Done])
          .logic(async ({ emit, run, triggerEvent }) => {
            if (triggerEvent.meta.runId === 'busy') await end.opened;
            if (triggerEvent.meta.runId === 'r') {
              const options = { contextId: 'other', until: Done, whenBusy: 'queue' } as const;
              await run(Go.make({}), options);
            }
            emit(Done.make({ by: 'old' }));
          }),
      ],
      { endsOn: Done },
    );
    await soon(app.start(Go.make({}), { contextId: 'other', runId: 'busy' }));
    const run = await soon(app.start(Go.make({}), { contextId, runId: 'r' }));
    await wait(SECOND);
    const stopped = app.stop({ drain: '20 seconds' });
    await wait(SECOND);
    end.open();
    await soon(stopped);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect(await servers.log('other')).toEqual([...byItself, ...byItself]);
  });
});
