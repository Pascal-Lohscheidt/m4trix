import type { AgentNetwork, ChatEndpointOptions } from '@m4trix/core';

declare const network: AgentNetwork;
declare const auth: ChatEndpointOptions['auth'];

// #region stop
import { chatEndpoint } from '@m4trix/core';

async function start() {
  const app = await network.start();
  // The answers that are being written have 20 seconds to end.
  process.once('SIGTERM', () => app.stop({ drain: '20 seconds' }));
  return app;
}

export const { GET, POST, DELETE } = chatEndpoint(start, { auth });
// #endregion stop
