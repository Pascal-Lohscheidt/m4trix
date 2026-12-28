// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { killScripts, startScript } from '../../script.spec-helper.js';
import { isRunEndEnvelope } from './run-lifecycle.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { serveStore } from './stores/remote-store.spec-helper.js';

/**
 * Processes of the operating system that have one store: the few cases in which it matters most that
 * they behave like one. What can happen between them besides is in `owned-runs.random…`.
 */

const LEASE = 1_000;

/** A process with a worker, that says `step` as often as it is told to; `then` is what it does. */
const working = (port: number, then: string) => `
  import { Schema as S } from 'effect';
  import { Agent, AgentNetwork, AgentNetworkEvent } from './index.js';
  import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';

  const Work = AgentNetworkEvent.of('work', S.Struct({ steps: S.Number }));
  const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
  const store = connectStore(${port});
  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    registerAgent(
      Agent.of('worker').listensTo([Work]).emits([Step])
        .logic(async ({ triggerEvent: { payload: { steps } }, emit }) => {
          for (let n = 1; n <= steps; n++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            emit(Step.make({ n }));
          }
        }),
    ).subscribe(mainChannel).publishTo(mainChannel);
  }, { store, name: 'work', lease: ${LEASE} });
  const app = await network.start({ recovery: false });
  const work = (steps, options) =>
    app.start(Work.make({ steps }), { contextId: 'chat', ...options });
  const endOf = async (run) => {
    const { status, payload } = await run.outcome();
    return [status, payload.error?.kind].filter(Boolean).join(' ');
  };
  ${then}
  await app.stop();
  store.disconnect();
`;

const key = { namespace: 'anonymous', contextId: 'chat' };

describe('processes that have one store', () => {
  const closing: Array<() => Promise<void>> = [];
  afterEach(async () => {
    killScripts();
    for (const close of closing.splice(0)) await close();
  });

  const share = async () => {
    const store = createInMemoryNetworkStore({ durable: true });
    if (!store.runs) throw new Error('the in-memory store has a ledger');
    const { port, close } = await serveStore({ ...store, runs: store.runs });
    closing.push(close);
    const log = async () => (await store.readContext(key)).events;
    return {
      log,
      start: (then: string) => startScript(working(port, then)),
      /** Waits until the log has as many events. */
      until: (count: number) =>
        vi.waitFor(async () => expect((await log()).length).toBeGreaterThan(count), 10_000),
    };
  };
  const linesOf = (output: string): string[] => output.split('\n').filter((line) => line !== '');
  /** The runs of the log in the order they began. Each is there as a whole, with its end. */
  const runsIn = (log: readonly StoredEvent[]) => {
    const runs: Array<{ readonly id: string; readonly steps: number; readonly end: string }> = [];
    for (let i = 0; i < log.length; ) {
      const id = log[i]?.meta.runId as string;
      const length = log.slice(i).findIndex(isRunEndEnvelope) + 1;
      expect(length, `an end of ${id}`).toBeGreaterThan(0);
      const own = log.slice(i, i + length);
      expect(new Set(own.map(({ meta }) => meta.runId))).toEqual(new Set([id]));
      expect(runs.map((run) => run.id)).not.toContain(id);
      const { name, payload } = own.at(-1) as StoredEvent;
      const { kind } = (payload as { error?: { kind: string } }).error ?? {};
      runs.push({
        id,
        steps: own.filter((event) => event.name === 'step').length,
        end: [name.replace('m4trix:run.', ''), kind].filter(Boolean).join(' '),
      });
      i += length;
    }
    return runs;
  };

  it('take turns in a conversation', async () => {
    const { log, start } = await share();
    const four = `
      const runs = await Promise.all([1, 2, 3, 4].map(() => work(5)));
      for (const run of runs) console.log(run.runId, await endOf(run));
    `;
    const scripts = await Promise.all([start(four), start(four)]);
    expect(await Promise.all(scripts.map(({ exited }) => exited))).toEqual([0, 0]);

    const runs = runsIn(await log());
    expect(runs).toHaveLength(8);
    for (const { steps, end } of runs)
      expect({ steps, end }).toEqual({ steps: 5, end: 'completed' });
    const told = scripts.flatMap(({ output }) => linesOf(output()));
    expect(told.sort()).toEqual(runs.map(({ id }) => `${id} completed`).sort());
  });

  it('begin one run for one idempotencyKey', async () => {
    const { log, start } = await share();
    const once = `
      const run = await work(5, { idempotencyKey: 'order 7' });
      console.log(run.runId, run.duplicate, await endOf(run));
    `;
    const scripts = await Promise.all([start(once), start(once), start(once)]);
    expect(await Promise.all(scripts.map(({ exited }) => exited))).toEqual([0, 0, 0]);

    const runs = runsIn(await log());
    expect(runs).toEqual([{ id: expect.any(String), steps: 5, end: 'completed' }]);
    const told = scripts.flatMap(({ output }) => linesOf(output()));
    const [run] = runs;
    expect(told.sort()).toEqual([
      `${run?.id} false completed`,
      `${run?.id} true completed`,
      `${run?.id} true completed`,
    ]);
  });

  it('go on in a conversation whose process was killed', async () => {
    const { log, start, until } = await share();
    const killed = await start('await endOf(await work(100_000));');
    await until(10);
    killed.child.kill('SIGKILL');
    expect(await killed.exited).toBe(null);

    const next = await start('console.log(await endOf(await work(3)));');
    expect(await next.exited).toBe(0);
    expect(linesOf(next.output()).at(-1)).toBe('completed');
    const runs = runsIn(await log());
    expect(runs.map(({ end }) => end)).toEqual(['failed abandoned', 'completed']);
    expect(runs[0]?.steps).toBeGreaterThanOrEqual(9);
  });

  it('write nothing any more in a run that they lost while they stood still', async () => {
    const { log, start, until } = await share();
    const still = await start(`
      console.log(await endOf(await work(300)));
      console.log(await endOf(await work(3)));
    `);
    await until(10);
    still.child.kill('SIGSTOP');

    const next = await start('console.log(await endOf(await work(3)));');
    expect(await next.exited).toBe(0);
    const before = runsIn(await log());
    expect(before.map(({ end }) => end)).toEqual(['failed abandoned', 'completed']);

    still.child.kill('SIGCONT');
    expect(await still.exited).toBe(0);
    const runs = runsIn(await log());
    expect(runs.slice(0, 2)).toEqual(before);
    expect(runs[2]).toMatchObject({ steps: 3, end: 'completed' });
    expect(runs).toHaveLength(3);
    // It knows what has become of its first one.
    const said = linesOf(still.output());
    expect(said.filter((line) => line.includes('lost run'))).toHaveLength(1);
    expect(said.filter((line) => !line.startsWith('[m4trix]'))).toEqual([
      ...['failed abandoned', 'completed'],
    ]);
  });
});
