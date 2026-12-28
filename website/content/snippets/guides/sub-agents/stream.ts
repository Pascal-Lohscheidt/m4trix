// #region route
import { AgentNetwork, FetchEndpoint, registerSSEStream } from '@m4trix/core';
import { Answer, assistant, PageRead, Question, researcher } from './child';

const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([PageRead, Answer]).proxy(proxy.sse());

    registerAgent(assistant).subscribe(mainChannel).publishTo(client);
    // `page-read` goes to the client, `findings` only to the main channel.
    registerAgent(researcher).subscribe(mainChannel).publishTo(mainChannel).publishTo(client);
    endsOn(Answer);
  },
);

const api = network.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Question],
    children: true,
    events: ['page-read', 'answer'],
  }),
);
export const POST = FetchEndpoint.from(api).handler();
// #endregion route
