import type { AgentNetwork, ChatEndpointOptions } from '@m4trix/core';

declare const network: AgentNetwork;
declare const auth: ChatEndpointOptions['auth'];

// #region route
import { chatEndpoint } from '@m4trix/core';
import { after } from 'next/server';

/** What Vercel gives a request, in seconds. */
export const maxDuration = 300;

export const { GET, POST, DELETE } = chatEndpoint(() => network.start(), {
  auth,
  maxDuration: '4 minutes',
  // An answer is finished when nobody reads it any more, and the function goes on until then.
  reconnectWindow: Infinity,
  waitUntil: (work) => after(() => work),
});
// #endregion route
