import postgres from 'postgres';
import type { AgentNetworkStore } from './agent-network-store.js';
import { unique } from './contract-fixtures.js';
import { createInMemoryNetworkStore } from './inmemory-network-store.js';
import { createPostgresStore } from './postgres-store.js';
import { serveStore } from './remote-store.spec-helper.js';

const url = process.env.TEST_POSTGRES_URL;

/** A store that a spec shares with processes that it starts (see `startScript`). */
type SharedByProcesses = {
  readonly store: AgentNetworkStore;
  /** The code that makes `store` in such a process, with its imports. */
  readonly connect: string;
  readonly close: () => Promise<void>;
};
/** Each of them, for `describe.each`: on Postgres only with `TEST_POSTGRES_URL`. */
export const storesOfProcesses: ReadonlyArray<readonly [string, () => Promise<SharedByProcesses>]> =
  [
    [
      'in the memory of another process',
      async () => {
        const store = createInMemoryNetworkStore({ durable: true });
        if (!store.runs) throw new Error('the in-memory store has a ledger');
        const { port, close } = await serveStore({ ...store, runs: store.runs });
        const connect = `
        import { connectStore } from './matrix/agent-network/stores/remote-store.spec-helper.js';
        const store = connectStore(${port});
      `;
        return { store, connect, close };
      },
    ],
    ...(url
      ? [
          [
            'on Postgres',
            async (): Promise<SharedByProcesses> => {
              const schema = unique('killed').replace(/-/g, '_');
              const sql = postgres(url, { max: 3, onnotice: () => {} });
              const store = createPostgresStore({
                schema,
                query: async (text, params) => ({
                  rows: await sql.unsafe(text, params as never[]),
                }),
              });
              await store.migrate();
              const connect = `
              import postgres from 'postgres';
              import { createPostgresStore } from './matrix/agent-network/stores/postgres-store.js';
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
