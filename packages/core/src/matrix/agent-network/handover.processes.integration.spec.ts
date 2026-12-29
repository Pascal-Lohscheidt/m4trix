// @vitest-environment node
import postgres from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import { killScripts, type Script, startScript } from '../../script.spec-helper.js';
import { type Random, randomFrom } from './random.spec-helper.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { unique } from './stores/contract-fixtures.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { createPostgresStore } from './stores/postgres-store.js';
import { serveStore } from './stores/remote-store.spec-helper.js';

/**
 * Real processes that get a `SIGTERM` in the middle of a run, one after the other, as a platform
 * sends it: each stops its app and exits, and the next one goes on with the run at once.
 */

const STEPS = 30;
/** Whoever waits until a lease is over comes too late for these specs. */
const LEASE = 60_000;
const url = process.env.TEST_POSTGRES_URL;

/** Counts to `STEPS`, one event at a time, and pays, asks and begins runs on its way. */
const counting = (connect: string, begins: boolean) => `
  import { Schema as S } from 'effect';
  import postgres from 'postgres';
  import { Agent, AgentNetwork, AgentNetworkEvent } from './index.js';
  import { createPostgresStore } from './matrix/agent-network/stores/postgres-store.js';
  import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';

  const N = S.Struct({ n: S.Number });
  const [Step, Counted, Question, Answer, Side, Sided] =
    ['step', 'counted', 'question', 'answer', 'side', 'sided'].map((name) => AgentNetworkEvent.of(name, N));
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  const counter = Agent.of('counter').listensTo([Step]).emits([Step, Counted, Question, Side])
    .logic(async ({ triggerEvent, emit, ask, run, once }) => {
      const { n } = triggerEvent.payload;
      await pause();
      if (n % 3 === 0) {
        await once('pay', async () => {
          await pause();
          console.log('paid', n);
        });
      }
      const answer = n % 5 === 1 ? await ask(Question.make({ n }), Answer) : { n };
      const options = { until: Sided, contextId: 'side-' + n };
      const sided = n % 7 === 2 ? await run(Side.make(answer), options) : answer;
      emit(n === ${STEPS} ? Counted.make(sided) : Step.make({ n: sided.n + 1 }));
    });
  const replying = (name, from, to) => Agent.of(name).listensTo([from]).emits([to])
    .logic(async ({ triggerEvent, emit }) => {
      await pause();
      emit(to.make(triggerEvent.payload));
    });
  ${connect}
  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of [counter, replying('helper', Question, Answer), replying('aside', Side, Sided)])
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
  }, { store, name: 'counting', lease: ${LEASE} });

  const app = await network.start({ recovery: { poll: 50 } });
  process.on('SIGTERM', async () => {
    await app.stop();
    console.log('stopped');
    process.exit(0);
  });
  console.log('up');
  if (${begins}) {
    await app.start(Step.make({ n: 0 }), { contextId: 'chat', runId: 'run-1', until: Counted });
  }
`;

const KEY = { namespace: 'anonymous', contextId: 'chat' };

type Shared = {
  readonly store: AgentNetworkStore;
  /** The code that makes `store`. */
  readonly connect: string;
  readonly close: () => Promise<void>;
};
const kinds: ReadonlyArray<readonly [string, () => Promise<Shared>]> = [
  [
    'in the memory of another process',
    async () => {
      const store = createInMemoryNetworkStore({ durable: true });
      if (!store.runs) throw new Error('the in-memory store has a ledger');
      const { port, close } = await serveStore({ ...store, runs: store.runs });
      return { store, connect: `const store = connectStore(${port});`, close };
    },
  ],
  ...(url
    ? [
        [
          'on Postgres',
          async (): Promise<Shared> => {
            const schema = unique('deployed').replace(/-/g, '_');
            const sql = postgres(url, { max: 3, onnotice: () => {} });
            const store = createPostgresStore({
              schema,
              query: async (text, params) => ({ rows: await sql.unsafe(text, params as never[]) }),
            });
            await store.migrate();
            const connect = `
              const sql = postgres(${JSON.stringify(url)}, { max: 5, onnotice: () => {} });
              const store = createPostgresStore({
                schema: '${schema}',
                query: async (text, params) => ({ rows: await sql.unsafe(text, params) }),
              });
            `;
            const close = async (): Promise<void> => {
              await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
              await sql.end();
            };
            return { store, connect, close };
          },
        ] as const,
      ]
    : []),
];

/** Of a run that no deploy has disturbed. */
const wholeLog = Array.from({ length: STEPS + 1 }, (_, n) => [
  `step ${n}`,
  ...(n % 5 === 1 ? [`question ${n}`, `answer ${n}`] : []),
  ...(n % 7 === 2 ? ['m4trix:child.started', 'm4trix:child.ended'] : []),
])
  .flat()
  .concat(`counted ${STEPS}`, 'm4trix:run.completed');
const payments = Array.from({ length: STEPS / 3 + 1 }, (_, n) => `paid ${n * 3}`);

describe.each(kinds)('a run whose processes are replaced, with a store %s', (_, share) => {
  const closing: Array<() => Promise<void>> = [];
  afterEach(async () => {
    killScripts();
    for (const close of closing.splice(0)) await close();
  });

  const open = async () => {
    const { store, connect, close } = await share();
    closing.push(close);
    const scripts: Script[] = [];
    const start = async (begins = false): Promise<Script> => {
      const script = await startScript(counting(connect, begins));
      scripts.push(script);
      await expect.poll(script.output, { timeout: 10_000 }).toContain('up');
      return script;
    };
    const log = async (): Promise<string[]> =>
      (await store.readRun(KEY, 'run-1')).map(({ name, payload }) =>
        [name, (payload as { n?: number }).n].join(' ').trim(),
      );
    const untilLonger = async (by: number): Promise<void> => {
      const enough = Math.min((await log()).length + by, wholeLog.length);
      await expect
        .poll(async () => (await log()).length, { interval: 1, timeout: 20_000 })
        .toBeGreaterThanOrEqual(enough);
    };
    const untilOver = async (): Promise<string[]> => {
      await expect.poll(log, { timeout: 30_000 }).toContain('m4trix:run.completed');
      return log();
    };
    const output = (): string => scripts.map((script) => script.output()).join('\n');
    const paid = (): string[] => output().match(/paid \d+/g) ?? [];
    const record = () => store.runs?.get(KEY, 'run-1');
    return { start, log, untilLonger, untilOver, output, paid, record };
  };

  /** Replaces the one process there is, again and again, and says how often. */
  const deploy = async (
    { start, log, untilLonger }: Awaited<ReturnType<typeof open>>,
    random: Random,
    terminate: (script: Script) => void,
  ): Promise<number> => {
    let current = await start(true);
    for (let deploys = 0; ; deploys++) {
      await untilLonger(1 + random.upTo(15));
      if (deploys === 4 || (await log()).includes(`counted ${STEPS}`)) return deploys;
      const next = await start();
      terminate(current);
      expect(await current.exited).toBe(0);
      expect(current.output()).toContain('stopped');
      current = next;
    }
  };

  it.each([1, 2, 3])('comes to the same end, and does nothing twice (%i)', async (seed) => {
    const all = await open();
    const deploys = await deploy(all, randomFrom(seed), ({ child }) => child.kill('SIGTERM'));
    const stored = await all.untilOver();
    expect(stored.filter((name) => name !== 'm4trix:run.recovered')).toEqual(wholeLog);
    expect(deploys).toBeGreaterThan(0);
    // One that was through with the run before it got the signal gave nothing away.
    expect(stored.length - wholeLog.length).toBeLessThanOrEqual(deploys);
    expect(await all.record()).toMatchObject({ crashes: 0 });
    expect(all.paid()).toEqual(payments);
    expect(all.output()).not.toContain('rror');
  }, 60_000);

  it('does so when the signal comes twice', async () => {
    const all = await open();
    await deploy(all, randomFrom(4), ({ child }) => {
      child.kill('SIGTERM');
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGTERM'), 5);
    });
    const stored = await all.untilOver();
    expect(stored.filter((name) => name !== 'm4trix:run.recovered')).toEqual(wholeLog);
    expect(all.paid()).toEqual(payments);
    expect(all.output()).not.toContain('rror');
  }, 60_000);
});
