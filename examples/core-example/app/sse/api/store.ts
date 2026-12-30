import {
  type AgentNetworkStore,
  createInMemoryNetworkStore,
  createPostgresStore,
} from '@m4trix/core';
import postgres from 'postgres';

/** Where the chats are kept: in Postgres with a `DATABASE_URL`, else in memory. */
export async function openStore(): Promise<AgentNetworkStore> {
  const url = process.env.DATABASE_URL;
  if (!url) return createInMemoryNetworkStore();

  const sql = postgres(url);
  const store = createPostgresStore({
    query: async (text, params) => ({ rows: await sql.unsafe(text, params, { prepare: true }) }),
  });
  // This example has no migrations. An app with some puts `postgresStoreSchema()` into one instead.
  await store.migrate();
  return store;
}
