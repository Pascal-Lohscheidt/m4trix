import { Agent, AgentNetwork, type RunningNetwork } from '@m4trix/core';
import { Answer, Question, Token } from './route';

const writer = Agent.of('writer')
  .listensTo([Question])
  .emits([Token, Answer])
  .logic(async ({ emit }) => emit(Answer.make({ text: 'The Ebro.' })));

/** Your sign-in: who sent the request. */
declare function getUser(request?: Request): Promise<{ id: string } | undefined>;

// #region network
const network = AgentNetwork.setup(({ mainChannel, proxy, registerAgent, endsOn }) => {
  mainChannel.proxy(proxy.sse()); // the questions are on it too, for the other tabs
  registerAgent(writer).subscribe(mainChannel).publishTo(mainChannel);
  endsOn(Answer);
});

let app: Promise<RunningNetwork> | undefined;

/** Starts the network with the first request. */
export const getApp = () => (app ??= network.start());
// #endregion network

// #region route
import { FetchEndpoint, registerSSEStream } from '@m4trix/core';

const stream = registerSSEStream({
  triggerEvents: [Question],
  auth: async ({ request }) => {
    const user = await getUser(request);
    return user ? { allowed: true, principal: { id: user.id } } : { allowed: false };
  },
});
const endpoint = FetchEndpoint.from(async () => (await getApp()).expose(stream), {
  requestToContextId: (request) => new URL(request.url).searchParams.get('chat') ?? '',
});

export const GET = endpoint.conversationHandler(); // everything that happens in the chat
export const POST = endpoint.handler(); // a question
export const DELETE = endpoint.cancelHandler(); // the stop button
// #endregion route

// #region load
import { type Principal, sseEventId } from '@m4trix/core';

/** What the page shows first, and the event after which its stream goes on. */
export async function load(chat: string, principal: Principal) {
  const app = await getApp();
  const { events } = await app
    .history({ contextId: chat, principal })
    .context({ events: [Question, Answer], limit: 100 });
  const last = events.at(-1);
  // In a new chat: the place before its first event.
  return { events, lastEventId: sseEventId(last?.meta ?? { contextId: chat }) };
}
// #endregion load
