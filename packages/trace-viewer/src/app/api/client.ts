import { createTRPCProxyClient, httpBatchLink } from '@trpc/client';
import type { AppRouter } from '../../server/router';

const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1';

export const client = createTRPCProxyClient<AppRouter>({
  links: [
    httpBatchLink({
      url: `${origin}/trpc`,
    }),
  ],
});
