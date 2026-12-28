// @vitest-environment node
import postgres from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import { killScripts, type Script, startScript } from '../../script.spec-helper.js';
import { randomFrom } from './random.spec-helper.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { unique } from './stores/contract-fixtures.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { createPostgresStore } from './stores/postgres-store.js';
import { serveStore } from './stores/remote-store.spec-helper.js';

/**
 * Real processes that are killed in the middle of a run, one after the other: the last one brings it
 * to its end, and the log is the one of a run that nobody has killed.
 */

const STEPS = 40;
const url = process.env.TEST_POSTGRES_URL;

/**
 * Counts to `STEPS`, one event at a time. On its way it pays, asks, and begins runs. `connect`: the
 * code that makes `store`.
 */
const counting = (connect: string, begins: boolean) => `
  import { Schema as S } from 'effect';
  import postgres from 'postgres';
  import { Agent, AgentNetwork, AgentNetworkEvent } from './index.js';
  import { createPostgresStore } from './matrix/agent-network/stores/postgres-store.js';
  import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';

  const N = S.Struct({ n: S.Number });
  const [Step, Counted, Question, Answer, Side, Sided] =
    ['step', 'counted', 'question', 'answer', 'side', 'sided'].map((name) => AgentNetworkEvent.of(name, N));
  const pause = () => new Promise((resolve) => setTimeout(resolve, 2));
  const counter = Agent.of('counter').listensTo([Step]).emits([Step, Counted, Question, Side])
    .logic(async ({ triggerEvent, emit, ask, run, once, principal }) => {
      const { n } = triggerEvent.payload;
      console.log('at', n);
      if (principal?.claims?.plan !== 'gold') throw new Error('no claims');
      await pause();
      if (n % 4 === 0) {
        await once('pay', async ({ idempotencyKey }) => {
          console.log('pay', n, idempotencyKey);
          await pause();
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
  }, { store, name: 'counting', lease: 400, logger: { warn: () => {} } });

  const principal = async (id) => ({ id, claims: { plan: 'gold' } });
  const app = await network.start({ recovery: { poll: 50, maxAttempts: 100, principal } });
  console.log('up');
  if (${begins}) {
    await app.start(Step.make({ n: 0 }), {
      contextId: 'chat', runId: 'run-1', until: Counted, principal: await principal('ada'),
    });
  }
`;

const KEY = { namespace: 'principal:ada', contextId: 'chat' };

type Shared = {
  readonly store: AgentNetworkStore;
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
            const schema = unique('killed').replace(/-/g, '_');
            const sql = postgres(url, { max: 3, onnotice: () => {} });
            const store = createPostgresStore({
              schema,
              query: async (text, params) => ({ rows: await sql.unsafe(text, params as never[]) }),
            });
            await store.setup();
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

describe.each(kinds)('a run whose processes are killed, with a store %s', (_, share) => {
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
    const untilOver = async (): Promise<string[]> => {
      await expect.poll(log, { timeout: 30_000 }).toContain('m4trix:run.completed');
      return log();
    };
    /** What it has paid, by the step, with the keys it used. */
    const payments = (): Map<string, Set<string>> => {
      const paid = new Map<string, Set<string>>();
      const lines = scripts.flatMap(({ output }) => output().split('\n'));
      for (const [what, n = '', key = ''] of lines.map((line) => line.split(' '))) {
        if (what === 'pay') paid.set(n, (paid.get(n) ?? new Set()).add(key));
      }
      return paid;
    };
    /** The one that has the run: nobody else has said a word. */
    const atWork = async (): Promise<Script> => {
      const working = (): Script | undefined =>
        scripts.find(({ child, output }) => !child.killed && output().includes('at '));
      await expect.poll(working, { interval: 1, timeout: 20_000 }).toBeDefined();
      return working() as Script;
    };
    return { start, log, untilOver, payments, scripts, atWork };
  };
  /** Of a run that nobody has killed. */
  const wholeLog = Array.from({ length: STEPS + 1 }, (_, n) => [
    `step ${n}`,
    ...(n % 5 === 1 ? [`question ${n}`, `answer ${n}`] : []),
    ...(n % 7 === 2 ? ['m4trix:child.started', 'm4trix:child.ended'] : []),
  ])
    .flat()
    .concat(`counted ${STEPS}`, 'm4trix:run.completed');

  it('is what this says when nobody kills them', async () => {
    const { start, untilOver, payments } = await open();
    await start(true);
    expect(await untilOver()).toEqual(wholeLog);
    expect(payments().size).toBe(STEPS / 4 + 1);
  }, 60_000);

  it.each([1, 2, 3, 4])('comes to the same end (%i)', async (seed) => {
    const random = randomFrom(seed);
    const { start, log, untilOver, payments, scripts, atWork } = await open();
    await start(true);
    /** Once the answer is there, all that is left is to say so. */
    let isOver = false;
    let kills = 0;
    while (kills < 4 && !isOver) {
      // Another one is there before this one is gone, or comes only then.
      if (random.chance(0.5)) await start();
      const enough = (await log()).length + 1 + random.upTo(12);
      await expect
        .poll(async () => (await log()).length, { interval: 1, timeout: 20_000 })
        .toBeGreaterThanOrEqual(Math.min(enough, wholeLog.length + kills));
      const { child, exited } = await atWork();
      child.kill('SIGKILL');
      await exited;
      isOver = (await log()).includes(`counted ${STEPS}`);
      if (!isOver) kills += 1;
      if (scripts.every((script) => script.child.killed)) await start();
    }
    const stored = await untilOver();
    expect(stored.filter((name) => name !== 'm4trix:run.recovered')).toEqual(wholeLog);
    expect(kills).toBeGreaterThan(0);
    expect(stored.length - wholeLog.length, 'how often it was taken over').toBe(kills);
    // Each step may have been cut off, and then it was paid with the same key again.
    expect(payments().size).toBe(STEPS / 4 + 1);
    for (const [n, keys] of payments()) expect(keys.size, `keys of step ${n}`).toBe(1);
    expect(scripts.map(({ output }) => output()).join()).not.toContain('Error');
  }, 60_000);
});
