import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { OnceFn } from '../once.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { contextId, soon, Token, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployment,
  type DieAt,
  deployment,
  SECOND,
  startWith,
  untilOver,
  wait,
  waitUntil,
} from './recovery.spec-helper.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';

/** A payment is made once, whenever the process dies that makes it. */

useFakeProcesses();

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Paid = AgentNetworkEvent.of('paid', S.Struct({ receipt: S.String }));

/** A payment service that knows its idempotency keys, and one that does not. */
function bank() {
  const receipts = new Map<string, string>();
  const calls: string[] = [];
  return {
    calls,
    receipts,
    pay: async (idempotencyKey: string): Promise<string> => {
      calls.push(idempotencyKey);
      const receipt = receipts.get(idempotencyKey) ?? `receipt ${receipts.size + 1}`;
      receipts.set(idempotencyKey, receipt);
      return receipt;
    },
  };
}
type Bank = ReturnType<typeof bank>;

const payer = ({ pay }: Bank, pause: () => Promise<void> | void = () => {}) =>
  Agent.of('payer')
    .listensTo([Go])
    .emits([Paid])
    .logic(async ({ once, emit }) => {
      const receipt = await once('charge', ({ idempotencyKey }) => pay(idempotencyKey));
      await pause();
      emit(Paid.make({ receipt }));
    });
const never = (): Promise<void> => new Promise(() => {});
const paid = async (servers: Deployment): Promise<unknown[]> =>
  (await servers.events()).filter(({ name }) => name === 'paid').map(({ payload }) => payload);

describe('ctx.once when the process dies', () => {
  it('gives the stored result, and its function does not run again', async () => {
    const servers = deployment();
    const own = bank();
    const isThere = vi.fn(never);
    const first = await servers.start([payer(own, isThere)]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(isThere).toHaveBeenCalled());
    first.kill();
    await servers.start([payer(own)]);
    await untilOver(servers, 'r');
    expect(own.calls).toHaveLength(1);
    expect(await paid(servers)).toEqual([{ receipt: 'receipt 1' }]);
  });

  it.each([
    'before',
    'after',
  ] as const)('runs its function again with the same key only %s its result is stored', async (when) => {
    const servers = deployment();
    const own = bank();
    const dieAt: DieAt = ({ name, args }) =>
      name === 'runs.note' && String(args[1]).startsWith('["once"') ? when : undefined;
    const first = await servers.start([payer(own)], { dieAt });
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await first.dead();
    await servers.start([payer(own)]);
    await untilOver(servers, 'r');
    expect(own.calls).toHaveLength(when === 'before' ? 2 : 1);
    expect(new Set(own.calls).size).toBe(1);
    expect(await paid(servers)).toEqual([{ receipt: 'receipt 1' }]);
  });

  it('is found again by an agent that continues, and by a tool', async () => {
    const servers = deployment();
    const did: string[] = [];
    const agents = (pause: () => Promise<void> | void) => {
      const step = (once: OnceFn, what: string) => once('step', () => void did.push(what));
      const tool = Tool.of({ name: 'pay', description: 'Pays' }).define(async ({ once }) => {
        await step(once, 'tool');
      });
      return [
        Agent.of('payer')
          .listensTo([Go])
          .afterCrash('continue')
          .tools([tool])
          .logic(async ({ once, tools }) => {
            await step(once, 'agent');
            // Without an id of its own, its calls are known by their order.
            await tools.get(tool).execute();
            await tools.get(tool).execute();
            await pause();
          }),
      ];
    };
    const isThere = vi.fn(never);
    const first = await servers.start(agents(isThere));
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(isThere).toHaveBeenCalled());
    first.kill();
    await servers.start(agents(() => {}));
    await untilOver(servers, 'r');
    expect(did).toEqual(['agent', 'tool', 'tool']);
  });

  it('makes a random value the same one every time', async () => {
    const servers = deployment();
    const agent = (pause: () => Promise<void> | void) =>
      Agent.of('payer')
        .listensTo([Go])
        .emits([Paid])
        .logic(async ({ once, emit }) => {
          emit(Paid.make({ receipt: await once('id', () => crypto.randomUUID()) }));
          await pause();
        });
    const first = await servers.start([agent(never)]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(async () => expect(await paid(servers)).toHaveLength(1));
    first.kill();
    const next = await servers.start([agent(() => {})]);
    await untilOver(servers, 'r');
    expect(await paid(servers)).toHaveLength(1);
    expect(next.warn).not.toHaveBeenCalled();
  });
});

describe('a result that cannot be stored', () => {
  it('ends the run as failed, and nothing goes on without it', async () => {
    const { store, record } = deployment();
    const own = bank();
    const goOn = vi.fn();
    let isDown = false;
    const broken = connectionTo(store, async (name, call) => {
      if (isDown && name === 'runs.note') throw new Error('the disk is full');
      return call();
    });
    const { app } = await startWith(broken, [payer(own, goOn)]);
    isDown = true;
    const run = await app.start(Go.make({}), { contextId, runId: 'r' });
    const outcome = await soon(run.outcome());
    await wait(SECOND);
    expect(outcome).toMatchObject({
      status: 'failed',
      payload: {
        error: {
          kind: 'store-error',
          message:
            'Could not write the result of ctx.once("charge") of agent "payer" to the network store',
        },
      },
    });
    expect(goOn).not.toHaveBeenCalled();
    expect(await record('r')).toMatchObject({ open: false });
  });

  it('is of no use to a process that has lost the run', async () => {
    const servers = deployment();
    const [mine, theirs] = [bank(), bank()];
    const goOn = vi.fn();
    let pay = (_receipt: string): void => {};
    const slow: Bank = {
      ...mine,
      pay: (key) => {
        void mine.pay(key);
        return new Promise((resolve) => {
          pay = resolve;
        });
      },
    };
    const first = await servers.start([payer(slow, goOn)]);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(mine.calls).toHaveLength(1));
    first.kill();
    await servers.start([payer(theirs)]);
    await untilOver(servers, 'r');
    // The first one was only asleep.
    first.resume();
    pay('too late');
    await wait(SECOND);
    expect(goOn).not.toHaveBeenCalled();
    expect(theirs.calls).toEqual(mine.calls);
    expect(await paid(servers)).toEqual([{ receipt: 'receipt 1' }]);
  });
});

describe('ctx.once in a run that is over', () => {
  /** An agent that hears of the end, and then takes a step. */
  const tidy = (did: string[]) =>
    Agent.of('payer')
      .listensTo([Go])
      .emits([Paid])
      .logic(async ({ once, signal, emit }) => {
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
        const receipt = await once('refund', () => {
          did.push('refund');
          return 'refunded';
        });
        did.push('done');
        emit(Paid.make({ receipt }));
      });

  it('still runs its function for the last words of an agent', async () => {
    const servers = deployment();
    const did: string[] = [];
    const { app } = await servers.start([tidy(did)]);
    const run = await app.start(Go.make({}), { contextId, runId: 'r' });
    await wait(SECOND);
    await soon(app.cancel('r'));
    await soon(run.outcome());
    expect(did).toEqual(['refund', 'done']);
    expect(await servers.log()).toEqual(['go', 'paid', 'run.cancelled']);
  });

  it('does not begin a step when it has ended in another way', async () => {
    const servers = deployment();
    const did: string[] = [];
    const ender = Agent.of('ender')
      .listensTo([Go])
      .logic(async ({ complete }) => {
        await wait(SECOND);
        complete();
      });
    const { app } = await servers.start([tidy(did), ender]);
    const run = await app.start(Go.make({}), { contextId, runId: 'r' });
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    await wait(SECOND);
    expect(did).toEqual([]);
  });
});

describe('what ctx.once costs', () => {
  const notesOf = async (servers: Deployment): Promise<readonly unknown[]> => {
    const { runs } = servers.store;
    return runs?.notes((await servers.record('r')) as RunRecord) as Promise<readonly unknown[]>;
  };

  it('is one call to a shared store', async () => {
    const servers = deployment();
    const isThere = vi.fn(never);
    const { app } = await servers.start([payer(bank(), isThere)]);
    await app.start(Go.make({}), { contextId, runId: 'r' });
    await waitUntil(() => expect(isThere).toHaveBeenCalled());
    expect(await notesOf(servers)).toEqual([
      {
        id: expect.stringMatching(/^\["once","payer","[^"]+","[0-9a-f]{64}"\]$/),
        value: { key: 'charge', value: 'receipt 1' },
      },
    ]);
  });

  it('is nothing for an event that no other process ever gets', async () => {
    const servers = deployment();
    const isThere = vi.fn(never);
    const { pay } = bank();
    const agent = Agent.of('payer')
      .listensTo([Token])
      .logic(async ({ once }) => {
        await once('charge', ({ idempotencyKey }) => pay(idempotencyKey));
        await isThere();
      });
    const { app } = await servers.start([agent]);
    await app.start(Token.make({ n: 1 }), { contextId, runId: 'r' });
    await waitUntil(() => expect(isThere).toHaveBeenCalled());
    expect(await notesOf(servers)).toEqual([]);
  });
});
