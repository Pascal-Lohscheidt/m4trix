import type { AgentNetwork, ChatEndpointOptions } from '@m4trix/core';

declare const network: AgentNetwork;
declare const auth: ChatEndpointOptions['auth'];

// #region stop
import { chatEndpoint } from '@m4trix/core';

async function start() {
  const app = await network.start();
  process.once('SIGTERM', async () => {
    await app.stop({ drain: '20 seconds' });
    process.exit(0);
  });
  return app;
}

export const { GET, POST, DELETE } = chatEndpoint(start, { auth });
// #endregion stop
