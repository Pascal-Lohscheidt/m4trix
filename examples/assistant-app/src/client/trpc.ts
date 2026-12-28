import { createTRPCClient, httpBatchStreamLink } from '@trpc/client';
import type { AppRouter } from '../server/router.js';

export function createAssistantClient(port: number) {
  return createTRPCClient<AppRouter>({
    links: [httpBatchStreamLink({ url: `http://127.0.0.1:${port}/trpc/` })],
  });
}

export type AssistantClient = ReturnType<typeof createAssistantClient>;

type Turn = Awaited<ReturnType<AssistantClient['chat']['send']['mutate']>>;

/** What `chat.send` yields: one of the events of `src/server/router.ts`. */
export type TurnEvent = Turn extends AsyncIterable<infer Event> ? Event : never;
