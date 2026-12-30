import type { DurableObjectNamespace } from 'cloudflare:workers';
import type { ChatEndpointOptions } from '@m4trix/core';

declare const support: LoopAgent;
declare const auth: ChatEndpointOptions['auth'];
type Env = { readonly CHATS: DurableObjectNamespace; readonly DATABASE_URL: string };

// #region chat
import { DurableObject } from 'cloudflare:workers';
import { chatEndpoint, createPostgresStore, LoopAgent } from '@m4trix/core';
import postgres from 'postgres';

/** One object for each chat: all its requests come here, and its runs go on between them. */
export class Chat extends DurableObject<Env> {
  chat = chatEndpoint(() => start(this.env), { auth });

  fetch(request: Request) {
    return this.chat.fetch(request);
  }
}

/** Called in the object, as a connection only works where it was opened. */
function start(env: Env) {
  const sql = postgres(env.DATABASE_URL, {
    max: 5,
    // In seconds: give up what gets no answer, and look for the database again soon.
    connect_timeout: 3,
    query_timeout: 5,
    backoff: 1,
  });
  const store = createPostgresStore({
    query: async (text, params) => ({ rows: await sql.unsafe(text, params, { prepare: true }) }),
  });
  return LoopAgent.network(support, { store, name: 'support' }).start();
}

export default {
  fetch(request: Request, env: Env) {
    const id = new URL(request.url).searchParams.get('chat');
    if (!id) return new Response('Which chat?', { status: 400 });
    return env.CHATS.getByName(id).fetch(request);
  },
};
// #endregion chat
