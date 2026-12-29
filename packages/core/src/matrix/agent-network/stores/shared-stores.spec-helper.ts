import { PGlite } from '@electric-sql/pglite';
import postgres from 'postgres';
import type { AgentNetworkStore } from './agent-network-store.js';
import { unique } from './contract-fixtures.js';
import { createInMemoryNetworkStore } from './inmemory-network-store.js';
import { createPostgresStore } from './postgres-store.js';

/** A store, what has to be done before it is used, and what closes what it is made of. */
type SharedStore = {
  readonly store: AgentNetworkStore;
  readonly setUp?: () => Promise<void>;
  readonly close?: () => unknown;
};

const url = process.env.TEST_POSTGRES_URL;

/**
 * Each store that several processes can have, for `describe.each`: made when that is asked for. With
 * `TEST_POSTGRES_URL` one on that server too, in a schema of its own, which is dropped at the end.
 */
export const sharedStores: ReadonlyArray<readonly [string, () => SharedStore]> = [
  ['in memory', () => ({ store: createInMemoryNetworkStore({ durable: true }) })],
  [
    'PGlite',
    () => {
      const db = new PGlite();
      const store = createPostgresStore({ query: (text, params) => db.query(text, params) });
      return { store, setUp: () => store.migrate(), close: () => db.close() };
    },
  ],
  ...(url
    ? [
        [
          'TEST_POSTGRES_URL',
          () => {
            const schema = unique('shared').replace(/-/g, '_');
            const sql = postgres(url, { max: 10, onnotice: () => {} });
            const store = createPostgresStore({
              schema,
              query: async (text, params) => ({ rows: await sql.unsafe(text, params as never[]) }),
            });
            const close = async (): Promise<void> => {
              await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
              await sql.end();
            };
            return { store, setUp: () => store.migrate(), close };
          },
        ] as const,
      ]
    : []),
];
