import type { Server } from 'node:http';
import type { RunningNetwork } from '@m4trix/core';

declare const http: Server;
declare const app: RunningNetwork;

// #region stop
// `http` is what `server.listen()` returns, and `app` what `network.start()` does.
process.once('SIGTERM', async () => {
  http.close(); // takes no new connections
  await app.stop({ drain: '20 seconds' }); // what takes longer goes on in the new version
  process.exit(0);
});
// #endregion stop
