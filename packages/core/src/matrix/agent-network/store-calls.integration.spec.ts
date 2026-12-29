// @vitest-environment node
import { Schema as S } from 'effect';
import postgres from 'postgres';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { createWorkshop, order } from './detached-runs.spec-helper.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { unique } from './stores/contract-fixtures.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { createPostgresStore } from './stores/postgres-store.js';
import { createTalk, say } from './when-busy.spec-helper.js';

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
  const app = await network.start({ recovery: false });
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

    test('with five statements, one more in a new conversation, and one for the start', async () => {
      let statements = 0;
      const store = createPostgresStore({
        schema,
        query: async (text, params) => {
          statements++;
          return { rows: await sql.unsafe(text, params as never[]) };
        },
      });
      await store.migrate();
      const contextId = unique('chat');
      for (const expected of [7, 6]) {
        statements = 0;
        expect(await callsOfOneRun(store, contextId)).toEqual(['check', ...withRuns]);
        expect(statements).toBe(expected);
      }
      // An agent for each event: that the first two are done is a statement each.
      statements = 0;
      expect(await callsOfThreeAgents(store)).toHaveLength(7);
      expect(statements).toBe(9);
    });
  });
});

/** Three events, and an agent for each of them. */
async function callsOfThreeAgents(inner: AgentNetworkStore): Promise<string[]> {
  const { store, calls } = counted(inner);
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      const agents = [
        Agent.of('a')
          .listensTo([Go])
          .emits([Step])
          .logic(async ({ emit }) => emit(Step.make({}))),
        Agent.of('b')
          .listensTo([Step])
          .emits([Done])
          .logic(async ({ emit }) => emit(Done.make({}))),
        Agent.of('c')
          .listensTo([Done])
          .logic(async () => {}),
      ];
      for (const agent of agents) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    },
    { store, name: 'counted' },
  );
  const app = await network.start({ recovery: false });
  const run = await app.start(Go.make({}), { contextId: unique('chat') });
  expect((await run.outcome()).status).toBe('completed');
  await app.stop();
  return calls;
}

test('that an agent is done is a call, but for the last one of a run', async () => {
  const events = ['runs.open', 'append', 'append', 'runs.close'];
  expect(await callsOfThreeAgents(createInMemoryNetworkStore())).toEqual(events);
  const shared = await callsOfThreeAgents(createInMemoryNetworkStore({ durable: true }));
  expect(shared.sort()).toEqual([...events, 'runs.note', 'runs.note'].sort());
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
  const app = await network.start({ recovery: false });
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

test.each([
  ['is an event like any other', {}, ['append']],
  [
    'has a record of its own when it may be sent again',
    { idempotencyKey: 'k' },
    ['runs.find', 'runs.open', 'runs.close'],
  ],
])('a message that steers %s', async (_, options, calls) => {
  const counting = counted(createInMemoryNetworkStore({ durable: true }));
  const talk = createTalk({ setup: { store: counting.store, name: 'counted' } });
  const app = await talk.network.start({ recovery: false });
  const contextId = unique('chat');
  const run = await app.start(say('1'), { contextId });
  await vi.waitFor(() => expect(talk.heard).toEqual(['1']));
  counting.calls.length = 0;
  const steered = app.start(say('2'), { contextId, whenBusy: 'steer', ...options });
  talk.releaseAll();
  expect((await steered).runId).toBe(run.runId);
  await run.outcome();
  await app.stop();
  // What both of them answer, that the first one is done, and the end.
  const own = ['append', 'runs.note', 'append', 'runs.close'];
  expect(counting.calls.sort()).toEqual([...calls, ...own].sort());
});

test('who tells of the end of a detached run looks first whether its conversation is still there', async () => {
  const { store, calls } = counted(createInMemoryNetworkStore({ durable: true }));
  const shop = await createWorkshop({
    setup: { store, name: 'counted' },
    start: { recovery: false },
  });
  const run = await shop.app.start(order('a'), { contextId: 'c' });
  await run.outcome();
  const child = await shop.buildOf('a');
  calls.length = 0;
  shop.doors.open('a');
  await child.outcome();
  await vi.waitFor(() => expect(calls.filter((name) => name === 'runs.close')).toHaveLength(3));
  await shop.app.stop();
  // What says that its end is to be told is there before that is stored, until it is told.
  const [built, told] = [
    ['append', 'runs.open', 'runs.close'],
    // With the first one of its run the report is told.
    ['runs.open', 'runs.close', 'append', 'runs.close'],
  ];
  expect(calls).toEqual([...built, 'runs.get', ...told]);
});
