// @vitest-environment node
import { Schema as S } from 'effect';
import postgres from 'postgres';
import { afterAll, describe, expect, test } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { unique } from './stores/contract-fixtures.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { createPostgresStore } from './stores/postgres-store.js';

/** What a run costs: how often its store is asked for something. */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Step = AgentNetworkEvent.of('step', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({}));

/** `store`, and the names of the calls it got. */
function counted(store: AgentNetworkStore): { store: AgentNetworkStore; calls: string[] } {
  const calls: string[] = [];
  const noted = <T extends object>(what: T, prefix: string): T =>
    new Proxy(what, {
      get: (target, name) => {
        const value = Reflect.get(target, name);
        if (name === 'runs' && value) return noted(value, 'runs.');
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls.push(`${prefix}${String(name)}`);
          return value.apply(target, args);
        };
      },
    });
  return { store: noted(store, ''), calls };
}

/** Three events of the network, and the end of the run. */
async function callsOfOneRun(
  inner: AgentNetworkStore,
  contextId = unique('chat'),
): Promise<string[]> {
  const { store, calls } = counted(inner);
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('a')
          .listensTo([Go])
          .emits([Step, Done])
          .logic(async ({ emit }) => {
            emit(Step.make({}));
            emit(Done.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    },
    { store, name: 'counted' },
  );
  const app = await network.start();
  const run = await app.start(Go.make({}), { contextId });
  expect((await run.outcome()).status).toBe('completed');
  await app.stop();
  return calls;
}

describe('a run with three events asks its store four times', () => {
  const withRuns = ['runs.open', 'append', 'append', 'runs.close'];
  const { runs: _none, ...eventsOnly } = createInMemoryNetworkStore();

  test.each([
    ['in memory', createInMemoryNetworkStore(), withRuns],
    [
      'in memory, shared by several processes',
      createInMemoryNetworkStore({ durable: true }),
      withRuns,
    ],
    ['that has no record of runs', eventsOnly, ['append', 'append', 'append', 'append']],
  ])('one %s', async (_, store, calls) => {
    expect(await callsOfOneRun(store)).toEqual(calls);
  });

  const url = process.env.TEST_POSTGRES_URL;
  describe.runIf(url)('Postgres', () => {
    const sql = postgres(url ?? '', { max: 2, onnotice: () => {} });
    const schema = unique('calls').replace(/-/g, '_');
    afterAll(async () => {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.end();
    });

    test('with five statements, and one more in a new conversation', async () => {
      let statements = 0;
      const store = createPostgresStore({
        schema,
        query: async (text, params) => {
          statements++;
          return { rows: await sql.unsafe(text, params as never[]) };
        },
      });
      await store.setup();
      const contextId = unique('chat');
      for (const expected of [6, 5]) {
        statements = 0;
        expect(await callsOfOneRun(store, contextId)).toEqual(withRuns);
        expect(statements).toBe(expected);
      }
    });
  });
});

test('a run that waits for another one of its process asks the store only when its turn comes', async () => {
  const { store, calls } = counted(createInMemoryNetworkStore({ durable: true }));
  let letGo = (): void => {};
  const opened = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('a')
          .listensTo([Go])
          .logic(() => opened),
      ).subscribe(mainChannel);
    },
    { store, name: 'counted' },
  );
  const app = await network.start();
  const contextId = unique('chat');
  const runs = [
    await app.start(Go.make({}), { contextId }),
    await app.start(Go.make({}), { contextId }),
    await app.start(Go.make({}), { contextId }),
  ];
  expect(calls).toEqual(['runs.open']);
  letGo();
  await Promise.all(runs.map((run) => run.outcome()));
  await app.stop();
  expect(calls).toEqual(runs.flatMap(() => ['runs.open', 'runs.close']));
});
