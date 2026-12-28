import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  defineProxyKind,
  type EventMeta,
  type Principal,
  S,
} from '@m4trix/core';

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Summarize = AgentNetworkEvent.of('summarize', S.Struct({ url: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const Approved = AgentNetworkEvent.of('approved', S.Struct({ by: S.String }));
const Order = AgentNetworkEvent.of('order', S.Struct({ number: S.Number }));
const Webhook = defineProxyKind('webhook');
const assistant = Agent.of('assistant')
  .listensTo([Question, Summarize, Approved, Order])
  .emits([Answer])
  .logic(async ({ emit }) => emit(Answer.make({ text: 'Done' })));
const network = AgentNetwork.setup(
  ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
    const client = createChannel('client').events([Answer]).proxy(proxy.sse());
    const outbox = createChannel('outbox').events([Answer]).proxy(Webhook.onChannel());
    registerAgent(assistant).subscribe(mainChannel).publishTo(client).publishTo(outbox);
    endsOn(Answer);
  },
);
const app = await network.start();
declare function getUser(request: Request | undefined): Promise<Principal | undefined>;
declare const session: { user: Principal };
declare const runId: string;
declare const contextId: string;
declare const request: { meta: EventMeta };

// #region expose
import { registerSSEStream } from '@m4trix/core';

const api = app.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Question],
    auth: async ({ request }) => {
      const user = await getUser(request);
      return user ? { allowed: true, principal: user } : { allowed: false, status: 401 };
    },
  }),
);
// #endregion expose

// #region auth-event
const approvals = app.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Question, Approved],
    auth: async ({ request }, { event }) => {
      const user = await getUser(request);
      if (!user) return { allowed: false };
      const sent = await event();
      if (sent?.name === 'approved' && user.role !== 'manager') {
        return { allowed: false, status: 403, message: 'Only managers approve' };
      }
      return { allowed: true, principal: user };
    },
  }),
);
// #endregion auth-event
console.log(approvals);

// #region fetch
import { FetchEndpoint } from '@m4trix/core';

const endpoint = FetchEndpoint.from(api, {
  requestToContextId: (request) => request.headers.get('x-conversation-id'),
});

export const POST = endpoint.handler();
export const GET = endpoint.handler(); // for EventSource, which cannot POST
export const DELETE = endpoint.cancelHandler();
// #endregion fetch

// #region on-request
const summaries = app.expose(
  registerSSEStream({
    channel: 'client',
    onRequest: ({ payload, emitStartEvent }) => {
      const { link } = payload as { link: string };
      emitStartEvent({ event: { name: Summarize.name, payload: { url: link } } }); // checked here
    },
  }),
);
// #endregion on-request
console.log(summaries);

// #region once
const orders = app.expose(
  registerSSEStream({
    channel: 'client',
    triggerEvents: [Order],
    idempotencyKey: ({ payload }) => `order-${payload.number}`,
  }),
);
// #endregion once
console.log(orders);

// #region guards
import { isRunEndEnvelope, RunLifecycleEvent } from '@m4trix/core';

const run = await app.start(Question.make({ text: 'Hi' }));
for await (const event of run.events()) {
  if (isRunEndEnvelope(event) && event.name === RunLifecycleEvent.failed) {
    console.error(event.payload.error.kind, event.payload.error.message);
  }
}
// #endregion guards

// #region handle
const user = session.user; // from your own login, never from the request

await api.cancel(runId, { principal: user });
await api.reply(request.meta, Approved.make({ by: user.id }), { principal: user });
await api.publish(Approved.make({ by: user.id }), {
  meta: { runId, contextId },
  principal: user,
});

// #endregion handle

// #region adapter
import {
  ExposeAuthError,
  ExposeCrossOriginError,
  ExposeRunNotFoundError,
  ExposeValidationError,
  formatSSE,
  SSE_HEARTBEAT,
} from '@m4trix/core';

const isRefusal = (error: unknown) =>
  error instanceof ExposeValidationError ||
  error instanceof ExposeRunNotFoundError ||
  error instanceof ExposeCrossOriginError;

/** `reply` is what your server gives you to answer with. */
export async function stream(
  request: Request,
  reply: { write(text: string): Promise<void>; refuse(status: number, body: string): void },
) {
  try {
    await api.createStream({ request }, async (events) => {
      if (events.isEmpty) return reply.refuse(204, '');
      await reply.write(SSE_HEARTBEAT); // and again while nothing happens
      if (events.startId) await reply.write(`id: ${events.startId}\n\n`);
      for await (const event of events) {
        await reply.write(formatSSE(event, { id: events.idOf?.(event) }));
      }
    });
  } catch (error) {
    if (error instanceof ExposeAuthError) return reply.refuse(error.status, error.message);
    if (isRefusal(error)) return reply.refuse(error.status, JSON.stringify(error));
    throw error;
  }
}
// #endregion adapter

// #region custom
// In the setup: createChannel('outbox').events([Answer]).proxy(Webhook.onChannel())
// where Webhook = defineProxyKind('webhook')

app.expose(
  Webhook.register(
    { channel: 'outbox', url: 'https://example.com/hook' },
    ({ options, subscribeOutbound, createInteractiveStream }) => {
      const send = async (event: unknown) => {
        await fetch(options.url, { method: 'POST', body: JSON.stringify(event) });
      };
      subscribeOutbound(send).catch(console.error); // until the app stops
      return createInteractiveStream({});
    },
  ),
);
// #endregion custom
