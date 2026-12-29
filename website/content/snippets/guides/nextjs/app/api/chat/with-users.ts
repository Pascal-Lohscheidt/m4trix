import { chatEndpoint, createPostgresStore, LoopAgent } from '@m4trix/core';
import { sql } from '@/lib/db'; // your Postgres, here with postgres.js
import { userOf } from '@/lib/session'; // your sign-in
import { support } from '@/lib/support';

const store = createPostgresStore({
  query: async (text, params) => ({ rows: await sql.unsafe(text, params) }),
});
const network = LoopAgent.network(support, { store, name: 'support' });

async function start() {
  await store.setup(); // creates the tables when they are missing
  return network.start();
}

export const { GET, POST, DELETE } = chatEndpoint(start, {
  auth: async ({ request }) => {
    const user = await userOf(request);
    return user ? { allowed: true, principal: { id: user.id } } : { allowed: false };
  },
});
