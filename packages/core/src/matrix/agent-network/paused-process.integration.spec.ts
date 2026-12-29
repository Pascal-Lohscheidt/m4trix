// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { killScripts, startScript } from '../../script.spec-helper.js';
import type { AfterCrash } from '../after-crash.js';
import { storesOfProcesses } from './stores/processes.spec-helper.js';

/**
 * Real processes that stand still for longer than their lease, as on a machine that was asleep, and
 * go on when another process has their run. Nothing tells them: so what must not happen twice waits
 * until the store says that the run is still theirs.
 */

const LEASE = 500;

/** Pays with `ctx.once`, a while after it has begun. Whoever `begins` starts the run. */
const paying = (connect: string, { begins = false, afterCrash = 'rerun' as AfterCrash } = {}) => `
  import { Schema as S } from 'effect';
  import { Agent, AgentNetwork, AgentNetworkEvent } from './index.js';
  ${connect}

  const [Order, Paid] = ['order', 'paid'].map((name) => AgentNetworkEvent.of(name, S.Struct({})));
  const cashier = Agent.of('cashier').listensTo([Order]).emits([Paid]).afterCrash('${afterCrash}')
    .logic(async ({ once, emit }) => {
      console.log('begins');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await once('charge', ({ idempotencyKey }) => {
        console.log('pays', idempotencyKey);
      });
      emit(Paid.make({}));
    });
  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    registerAgent(cashier).subscribe(mainChannel).publishTo(mainChannel);
  }, { store, name: 'shop', lease: ${LEASE}, logger: { warn: () => {}, error: console.log } });
  const app = await network.start({ recovery: { poll: 50 } });
  console.log('up');
  if (${begins}) {
    const run = await app.start(Order.make({}), { contextId: 'chat', runId: 'run-1' });
    const { status } = await run.outcome();
    console.log('over', status);
  }
`;

const KEY = { namespace: 'anonymous', contextId: 'chat' };

describe.each(storesOfProcesses)('a process that stood still, with a store %s', (_, share) => {
  const closing: Array<() => Promise<void>> = [];
  afterEach(async () => {
    killScripts();
    for (const close of closing.splice(0)) await close();
  });

  it.each([
    ['rerun', 'completed', 1],
    ['fail', 'failed', 0],
  ] as const)(
    'pays nothing for a run that another one has by now (.afterCrash(%j))',
    async (afterCrash, status, payments) => {
      const { store, connect, close } = await share();
      closing.push(close);
      const paused = await startScript(paying(connect, { begins: true, afterCrash }));
      await expect.poll(paused.output, { timeout: 10_000, interval: 1 }).toMatch(/begins/);
      paused.child.kill('SIGSTOP');
      const other = await startScript(paying(connect, { afterCrash }));
      const names = async (): Promise<string[]> =>
        (await store.readRun(KEY, 'run-1')).map(({ name }) => name);
      await expect.poll(names, { timeout: 20_000 }).toContain(`m4trix:run.${status}`);
      const log = await names();

      paused.child.kill('SIGCONT');
      // It hears of the end that the other one has brought about.
      await expect.poll(paused.output, { timeout: 10_000 }).toContain(`over ${status}`);
      expect(paused.output()).toContain('lost run run-1');
      expect(paused.output()).not.toContain('pays');
      expect(other.output().split('pays')).toHaveLength(payments + 1);
      expect(await names()).toEqual(log);
    },
    40_000,
  );

  it('pays when nobody has taken the run', async () => {
    const { store, connect, close } = await share();
    closing.push(close);
    const paused = await startScript(paying(connect, { begins: true }));
    await expect.poll(paused.output, { timeout: 10_000, interval: 1 }).toMatch(/begins/);
    paused.child.kill('SIGSTOP');
    await new Promise((resolve) => setTimeout(resolve, 2 * LEASE));
    paused.child.kill('SIGCONT');
    await expect.poll(paused.output, { timeout: 10_000 }).toContain('over completed');
    expect(paused.output().split('pays')).toHaveLength(2);
    expect((await store.readRun(KEY, 'run-1')).map(({ name }) => name)).toEqual([
      'order',
      'paid',
      'm4trix:run.completed',
    ]);
  }, 30_000);
});
