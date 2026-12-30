import { chatEndpoint, createPostgresStore, LoopAgent } from '@m4trix/core';
import { sql } from '@/lib/db'; // your Postgres, here with postgres.js
import { userOf } from '@/lib/session'; // your sign-in
import { support } from '@/lib/support';

const store = createPostgresStore({
  query: async (text, params) => ({ rows: await sql.unsafe(text, params, { prepare: true }) }),
});
const network = LoopAgent.network(support, { store, name: 'support' });

export const { GET, POST, DELETE } = chatEndpoint(() => network.start(), {
  auth: async ({ request }) => {
    const user = await userOf(request);
    return user ? { allowed: true, principal: { id: user.id } } : { allowed: false };
  },
});
