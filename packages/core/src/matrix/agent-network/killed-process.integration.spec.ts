// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { killScripts, startScript } from '../../script.spec-helper.js';
import { randomFrom } from './random.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { serveStore } from './stores/remote-store.spec-helper.js';

const STEPS = 60;

/** Counts to `STEPS`, one event at a time, and writes each event it reads of its run. */
const counting = (port: number) => `
  import { Schema as S } from 'effect';
  import { Agent, AgentNetwork, AgentNetworkEvent } from './index.js';
  import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';

  const Step = AgentNetworkEvent.of('step', S.Struct({ n: S.Number }));
  const Counted = AgentNetworkEvent.of('counted', S.Struct({ n: S.Number }));
  const store = connectStore(${port});
  const network = AgentNetwork.setup(({ mainChannel, registerAgent, endsOn }) => {
    registerAgent(
      Agent.of('counter').listensTo([Step]).emits([Step, Counted])
        .logic(async ({ triggerEvent: { payload: { n } }, emit }) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          emit(n === ${STEPS} ? Counted.make({ n }) : Step.make({ n: n + 1 }));
        }),
    ).subscribe(mainChannel).publishTo(mainChannel);
    endsOn(Counted);
  }, { store, name: 'counting' });

  const app = await network.start();
  const run = await app.start(Step.make({ n: 0 }), { contextId: 'chat', runId: 'run-1' });
  for await (const { name, payload } of run.events()) console.log(name, payload.n);
  await app.stop();
  store.disconnect();
`;

const KEY = { namespace: 'anonymous', contextId: 'chat' };

describe('a process that is killed in the middle of a run', () => {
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
    return { store, port };
  };
  const linesOf = (output: string): string[] => output.split('\n').filter((line) => line !== '');
  const wholeRun = [
    ...Array.from({ length: STEPS + 1 }, (_, n) => `step ${n}`),
    `counted ${STEPS}`,
    'm4trix:run.completed undefined',
  ];

  it('writes the whole run when nobody kills it', async () => {
    const { store, port } = await share();
    const { exited, output } = await startScript(counting(port));

    expect(await exited).toBe(0);
    expect(linesOf(output())).toEqual(wholeRun);
    const stored = await store.readRun(KEY, 'run-1');
    expect(stored.map(({ name, payload }) => `${name} ${(payload as { n?: number }).n}`)).toEqual(
      wholeRun,
    );
  });

  it.each([
    1, 2, 3, 4, 5, 6,
  ])('leaves the beginning of it, each event once, and at least what it had told its readers (%i)', async (seed) => {
    const { store, port } = await share();
    const { child, exited, output } = await startScript(counting(port));
    const killAfter = 1 + randomFrom(seed).upTo(STEPS - 10);
    await expect
      .poll(() => linesOf(output()).length, { interval: 1, timeout: 10_000 })
      .toBeGreaterThanOrEqual(killAfter);

    child.kill('SIGKILL');
    expect(await exited).toBe(null);

    const told = linesOf(output());
    expect(told).toEqual(wholeRun.slice(0, told.length));
    const stored = (await store.readRun(KEY, 'run-1')).map(
      ({ name, payload }) => `${name} ${(payload as { n?: number }).n}`,
    );
    expect(stored).toEqual(wholeRun.slice(0, stored.length));
    expect(stored.length).toBeGreaterThanOrEqual(told.length);
    expect(stored.length).toBeLessThan(wholeRun.length);
  });
});
