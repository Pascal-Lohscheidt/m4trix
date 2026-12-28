import type { Server } from 'node:http';
import { createHTTPServer } from '@trpc/server/adapters/standalone';
import { logInfo } from '../logging.js';
import type { AssistantApp } from '../network/network.js';
import { appRouter } from './router.js';

export function startServer(app: AssistantApp, port: number): Server {
  const host = '127.0.0.1';
  const server = createHTTPServer({
    router: appRouter,
    createContext: () => ({ app }),
    basePath: '/trpc/',
  });
  return server.listen(port, host, () => {
    logInfo(`Assistant server listening on http://${host}:${port}`);
  });
}
