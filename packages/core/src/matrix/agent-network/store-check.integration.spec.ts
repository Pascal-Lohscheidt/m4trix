// @vitest-environment node
/** `network.start()` asks a store whether it works at all, before anybody waits for an answer. */
import { PGlite } from '@electric-sql/pglite';
import { Effect, Schema as S } from 'effect';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { postgresStoreSchema } from './stores/postgres-schema.js';
import { createPostgresStore } from './stores/postgres-store.js';

const Asked = AgentNetworkEvent.of('asked', S.Struct({ text: S.String }));
const Answered = AgentNetworkEvent.of('answered', S.Struct({ text: S.String }));

const networkOn = (store: AgentNetworkStore, options: AgentNetworkSetupOptions = {}) =>
  AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      const answerer = Agent.of('answerer')
        .listensTo([Asked])
        .emits([Answered])
        .logic(async ({ triggerEvent, emit }) => emit(Answered.make(triggerEvent.payload)));
      registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
    },
    { store, name: 'office', ...options },
  );
const answerFrom = async (store: AgentNetworkStore, options?: AgentNetworkSetupOptions) => {
  const app = await networkOn(store, options).start();
  try {
    return await app.run(Asked.make({ text: 'Hi' }), { until: Answered });
  } finally {
    await app.stop();
  }
};
const broken = new Error('The tables are missing');

describe('a store with `check`', () => {
  const checking = (check: () => Promise<void>) => {
    const store = createInMemoryNetworkStore();
    return { ...store, check: vi.fn(check), append: vi.fn(store.append) };
  };

  test('is asked once per start, before anything else', async () => {
    const store = checking(async () => {});
    const answer = answerFrom(store);
    expect(store.check).toHaveBeenCalledTimes(1);
    expect(store.append).not.toHaveBeenCalled();
    expect(await answer).toEqual({ text: 'Hi' });
    expect(store.check).toHaveBeenCalledTimes(1);
  });

  test('that does not work lets no network start', async () => {
    const network = networkOn(checking(() => Promise.reject(broken)));
    await expect(network.start()).rejects.toBe(broken);
    const scoped = Effect.runPromise(Effect.scoped(network.startScoped()));
    await expect(scoped).rejects.toBe(broken);
    // It throws instead of returning a promise.
    const throwing = checking(() => {
      throw broken;
    });
    await expect(networkOn(throwing).start()).rejects.toBe(broken);
  });

  test('that does not answer stops nobody: it may do so when a run needs it', async () => {
    const store = checking(() => new Promise(() => {}));
    expect(await answerFrom(store, { storeTimeout: '50 millis' })).toEqual({ text: 'Hi' });
  });
});

describe('the Postgres store', () => {
  const db = new PGlite();
  afterAll(() => db.close());
  const storeIn = (schema: string) =>
    createPostgresStore({ query: (text, params) => db.query(text, params), schema });

  test('without its tables lets no network start, and creates none', async () => {
    await expect(answerFrom(storeIn('none'))).rejects.toThrow(
      "Run a migration with the SQL of `postgresStoreSchema('none')`",
    );
    const { rows } = await db.query("SELECT to_regnamespace('none') AS found");
    expect(rows).toEqual([{ found: null }]);
  }, 60_000);

  test('works with a migration of the app, and with `migrate`', async () => {
    await db.exec(postgresStoreSchema('own'));
    expect(await answerFrom(storeIn('own'))).toEqual({ text: 'Hi' });

    const store = storeIn('at_runtime');
    await store.migrate();
    expect(await answerFrom(store)).toEqual({ text: 'Hi' });
  }, 60_000);
});
