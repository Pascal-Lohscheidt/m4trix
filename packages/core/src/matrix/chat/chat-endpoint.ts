import type { Schema as S } from 'effect';
import { isReport } from '../agent-network/child-ended.js';
import type { Envelope } from '../agent-network/envelope.js';
import { idBefore, sseEventId } from '../agent-network/event-position.js';
import { LONGEST_ID } from '../agent-network/given-ids.js';
import { storeKeyOf } from '../agent-network/history.js';
import { isRunKnown, waitingIn, whereTo } from '../agent-network/plane-internals.js';
import { type ChildStartedPayload, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import type { DependencyLayerDef } from '../dependency-layer.js';
import { CANCELLED_BODY } from '../io/adapters/cancel-request.js';
import {
  FetchEndpoint,
  type FetchEndpointOptions,
  type FetchHandler,
  refusal,
} from '../io/adapters/fetch-endpoint.js';
import { beginsNothing, beginsWith } from '../io/auth-context.js';
import { readStartEvent } from '../io/expose.js';
import {
  ExposeAuthError,
  ExposeRunNotFoundError,
  ExposeValidationError,
} from '../io/expose-errors.js';
import { registerSSEStream, type SseProxyConsumerOptions } from '../io/proxy-consumer.js';
import { idIssues, lastEventIdOf } from '../io/request-payload.js';
import type { AuthContext, SentEvent } from '../io/types.js';
import { assertPrincipal, type Principal } from '../principal.js';
import type { ChatEventLike } from './apply-chat-event.js';
import { ChatEventName, RUN_QUEUED, RunEndName } from './event-names.js';
import { ApprovalDecided, UserMessage } from './events.js';
import { foldChatEvents } from './fold-chat-events.js';
import { isRunEnd } from './page-events.js';
import type { StoredChat } from './stored-chat.js';

type LayerDef = DependencyLayerDef<string, unknown, S.Constraint>;

/** What starts a run of a chat. */
const STARTS = [UserMessage, ApprovalDecided] as const;

type Sent = SentEvent<[typeof UserMessage, typeof ApprovalDecided]>;

/** Whose chats a request is about, or that it is denied (default status 401). */
export type ChatAuthResult =
  | { allowed: true; principal: Principal }
  | { allowed: false; status?: number; message?: string };

/**
 * Options of `chatEndpoint`: what a stream and its runs can be given (see `registerSSEStream` and
 * `FetchEndpoint`), and who may do what in which chat.
 */
export type ChatEndpointOptions = Omit<
  SseProxyConsumerOptions<never, [typeof UserMessage, typeof ApprovalDecided]>,
  // What starts a run is the chat's business, and layers are the app's.
  'auth' | 'triggerEvents' | 'onRequest' | 'layers' | 'idempotencyKey'
> &
  Omit<FetchEndpointOptions, 'requestToContextId' | 'requestToRunId'> & {
    /**
     * Who a request is from. Asked first, once for every request. The chats are those of the
     * principal it returns: under the same chat id, another one has another chat, and nobody can
     * read, continue, stop or decide in a chat of somebody else.
     *
     * Without `auth` all chats are everybody's: whoever knows the id of one can do all of that.
     *
     * To let only some decide, ask what is sent: `await event()` is the `UserMessage` or the
     * `ApprovalDecided`, and `undefined` for a request that loads, goes on or stops.
     */
    auth?: (
      request: Request,
      context: AuthContext<Sent>,
    ) => ChatAuthResult | Promise<ChatAuthResult>;
    /**
     * What makes two requests the same one, as with `registerSSEStream`: the later one begins no run,
     * but gets the stream of the first one's.
     *
     * An `ApprovalDecided` has the key `approval:<toolCallId>` when this returns `undefined`, or is
     * left out. So each call is decided once: a second decision about it, whatever it says and
     * wherever it comes from, gets the run of the first one. To decide elsewhere too, e.g. with a
     * button in a mail, give `app.start` the same key.
     */
    idempotencyKey?: (event: Sent) => string | undefined;
    /**
     * The chat a request is about (the `contextId` of its runs), e.g. from the path. Default: `chat`
     * in the query. A request without one is refused with a 400.
     */
    chatId?: (request: Request) => string | null | undefined;
  };

/** The routes of a chat: what a Next.js route file exports, or `fetch` for every other server. */
export type ChatEndpoint = {
  /**
   * The chat, as JSON: a `StoredChat`. With an `ETag`: a page that sends it back as `If-None-Match`,
   * as `createChat` does, gets a 304 without a body when nothing has happened since.
   *
   * Messages that wait for their turn (see `whenBusy`) are at the end, with `isWaiting`: those that
   * wait in this process.
   */
  readonly GET: FetchHandler;
  /**
   * Starts a run with a `UserMessage` or an `ApprovalDecided`, or with `Last-Event-ID` goes on with
   * one, and streams it as SSE.
   */
  readonly POST: FetchHandler;
  /**
   * Stops the runs of the chat that are going on or wait, or the one `run` names in the query. What
   * works in the background goes on (`subAgentTool` with `background`, `StartFn` with `detached`).
   * With `call` in the query, it stops what this call of a tool has begun there, and nothing else.
   */
  readonly DELETE: FetchHandler;
  /** All three, by the method of the request. */
  readonly fetch: FetchHandler;
};

/** What a request is about, once it is allowed. */
type ChatRequest = {
  /** The chat, and whose it is. */
  readonly chat: { readonly contextId: string; readonly principal: Principal | undefined };
  /** The id a page has chosen for its run, so that it can stop it, or send it again if lost. */
  readonly runId: string | undefined;
};

/**
 * A chat over HTTP, for the agent of a `LoopAgent`, or any that speaks the chat events. `createChat`
 * of `@m4trix/core/chat` is the other side of it.
 *
 * ```ts
 * // app/api/chat/route.ts
 * export const { GET, POST, DELETE } = chatEndpoint(
 *   () => LoopAgent.network(support, { store }).start(),
 *   {
 *     auth: async (request) => {
 *       const user = await userOf(request);
 *       return user ? { allowed: true, principal: { id: user.id } } : { allowed: false };
 *     },
 *   },
 * );
 * ```
 *
 * `app` is a started network, or a function that starts it: that is called by the first request
 * that is allowed, and again by the next one when it failed.
 *
 * It answers 401 (or what `auth` says), 400 for a request it does not understand, 404 when there
 * is no run to go on with or to stop, and 409 for the id of a run that has begun already. Any other
 * error goes to your server, which answers it with a 500. How large a message may be, files
 * included, is up to your server too.
 */
export function chatEndpoint<TDeps extends LayerDef = never>(
  app: RunningNetwork<TDeps> | (() => RunningNetwork<TDeps> | Promise<RunningNetwork<TDeps>>),
  options: ChatEndpointOptions = {},
): ChatEndpoint {
  const { auth, chatId = chatInQuery, idempotencyKey, ...others } = options;
  const { heartbeat, logger, waitUntil, ...stream } = others;
  const { events: only } = stream;
  const names = [
    ...Object.values(ChatEventName).filter((name) => !only?.length || only.includes(name)),
    ...Object.values(RunEndName),
  ];
  /** The requests that were allowed: `auth` is asked once, though the stream asks as well. */
  const allowed = new WeakMap<Request, ChatRequest>();

  const open = async () => {
    const running = typeof app === 'function' ? await app() : app;
    const api = running.expose(
      registerSSEStream<TDeps>({
        ...stream,
        triggerEvents: STARTS,
        idempotencyKey: (event: Sent) => idempotencyKey?.(event) ?? keyOfDecision(event),
        auth: ({ request }) => ({
          allowed: true,
          principal: allowed.get(request as Request)?.chat.principal,
        }),
      } as SseProxyConsumerOptions<TDeps>),
    );
    const streamRun = FetchEndpoint.from(api, {
      heartbeat,
      logger,
      waitUntil,
      requestToContextId: (request) => (allowed.get(request) as ChatRequest).chat.contextId,
      requestToRunId: (request) => allowed.get(request)?.runId ?? crypto.randomUUID(),
    }).handler();
    return { running, streamRun };
  };
  let opened: ReturnType<typeof open> | undefined;
  const once = (): ReturnType<typeof open> => {
    opened ??= open().catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };

  const allow = async (request: Request, sent: AuthContext): Promise<ChatRequest> => {
    let principal: Principal | undefined;
    if (auth) {
      const result = await auth(request, sent as Parameters<typeof auth>[1]);
      if (!result.allowed) {
        throw new ExposeAuthError(result.message ?? 'Unauthorized', result.status ?? 401);
      }
      assertPrincipal(result.principal, 'chatEndpoint auth');
      principal = result.principal;
    }
    const contextId = chatId(request);
    // What a sub-agent does is not a chat, though it has a conversation.
    if (!contextId || idIssues({ contextId }).length > 0) {
      throw new ExposeValidationError([{ path: 'chat', message: 'Expected the id of a chat' }]);
    }
    const about = { chat: { contextId, principal }, runId: inQuery(request, 'run') };
    allowed.set(request, about);
    return about;
  };

  type Answer = (
    about: ChatRequest,
    app: Awaited<ReturnType<typeof open>>,
    request: Request,
  ) => Promise<Response>;
  const route =
    (answer: Answer, sentWith: (request: Request) => AuthContext = () => beginsNothing) =>
    async (request: Request): Promise<Response> => {
      try {
        return await answer(await allow(request, sentWith(request)), await once(), request);
      } catch (error) {
        return refusal(error);
      }
    };

  /** Which of the events are shown: an endpoint with other `events` has another chat to show. */
  const shows = Object.values(ChatEventName).map((name) => (names.includes(name) ? '1' : '0'));
  /**
   * The same as long as the chat is the same: what is stored of it only ever grows at its end. What
   * waits is not stored, but may be gone again. The ends of its ids will do, they are random.
   */
  const headersWith = (
    newest: StoredEvent | undefined,
    waiting: ReadonlyArray<Envelope>,
  ): { ETag: string; 'Cache-Control': string } => {
    const line = waiting.map(({ meta }) => `~${meta.eventId?.slice(-8)}`);
    const id = encodeURIComponent([newest?.meta.eventId, ...line].join(''));
    return { ETag: `"${shows.join('')}-${id}"`, 'Cache-Control': 'no-store' };
  };

  const GET = route(async ({ chat }, { running }, request) => {
    const history = running.history(chat);
    // Before the store is asked: one that begins meanwhile is found in both then, not in none.
    const inLine = lineOf(running, chat);
    const known = request.headers.get('if-none-match');
    if (known !== null) {
      const headers = headersWith((await history.latest(names))?.event, inLine);
      if (isOneOf(known, headers.ETag)) return new Response(null, { status: 304, headers });
    }
    const { events } = await history.context({ names });
    const begun = new Set(events.map(({ meta }) => meta.eventId));
    const waiting = inLine.filter(({ meta }) => !begun.has(meta.eventId));
    const lastEventId = positionIn(events, waiting);
    const body: StoredChat = {
      messages: foldChatEvents([...events, ...waiting.filter(isShown).flatMap(asWaiting)]),
      ...(lastEventId !== undefined && { lastEventId }),
    };
    return Response.json(body, { headers: headersWith(events[events.length - 1], waiting) });
  });

  /** A message that waits is in the chat like any other, unless the endpoint shows none. */
  const isShown = ({ name }: Envelope): boolean =>
    name === ChatEventName.userMessage && names.includes(name);

  /** A copy is read: the run reads the request itself. */
  const sentWithPost = (request: Request): AuthContext =>
    lastEventIdOf(request) === undefined
      ? beginsWith(() => readStartEvent({ request: request.clone() }, STARTS))
      : beginsNothing;

  const POST = route(async ({ chat, runId }, { running, streamRun }, request) => {
    const position = lastEventIdOf(request);
    if (position !== undefined) {
      // `auth` was asked about this chat, so it is the only one the request may read.
      if (!position.startsWith(`${encodeURIComponent(chat.contextId)}/`)) {
        throw new ExposeRunNotFoundError();
      }
    } else if (runId !== undefined && !isRunKnown(running.plane, runId)) {
      const events = await running.history({ ...chat, runId }).run();
      if (events.length > 0) return Response.json({ error: 'run_id_in_use' }, { status: 409 });
    }
    return streamRun(request);
  }, sentWithPost);

  const DELETE = route(async ({ chat, runId }, { running }, request) => {
    const toolCallId = inQuery(request, 'call');
    const runs = toolCallId
      ? await tasksOf(running, chat, toolCallId)
      : await turnsOf(running, chat, runId);
    const stopped = await Promise.all(runs.map((id) => running.cancel(id, chat)));
    if (!stopped.includes(true)) throw new ExposeRunNotFoundError();
    return Response.json(CANCELLED_BODY);
  });

  /** The runs that wait in the chat or go on, or only the one that `runId` stands for. */
  const turnsOf = async (
    running: RunningNetwork<TDeps>,
    chat: ChatRequest['chat'],
    runId: string | undefined,
  ): Promise<string[]> => {
    // A page that sent one that steers may not know yet that a run has it.
    const { runId: wanted = runId } = (runId && whereTo(running.plane, runId)) || {};
    // The agent has yet to hear of a task that is over: nobody else would say so in the chat.
    const waiting = lineOf(running, chat).filter((event) => !isReport(event));
    const { events } = await running.history(chat).context({ names });
    // Those that wait first, or they would begin when the run before them is over.
    const all = [...waiting.map(({ meta }) => meta.runId), ...goingOn(events)];
    return [...new Set(all)].filter((id) => wanted === undefined || wanted === id);
  };

  const routes = new Map(Object.entries({ GET, POST, DELETE }));
  const refuseMethod: FetchHandler = async () =>
    new Response(null, { status: 405, headers: { Allow: [...routes.keys()].join(', ') } });

  return {
    GET,
    POST,
    DELETE,
    fetch: (request) => (routes.get(request.method) ?? refuseMethod)(request),
  };
}

/** Whether an `If-None-Match` has the tag. What compresses an answer on its way makes it weak. */
const isOneOf = (known: string, tag: string): boolean =>
  known.split(',').some((it) => ['*', tag].includes(it.trim().replace(/^W\//, '')));

const inQuery = (request: Request, name: string): string | undefined =>
  new URL(request.url).searchParams.get(name) || undefined;

const chatInQuery = (request: Request): string | undefined => inQuery(request, 'chat');

/** A call is decided once. Of an id that is too long for a key, its two ends name it. */
function keyOfDecision({ name, payload }: Sent): string | undefined {
  if (name !== ApprovalDecided.name) return undefined;
  const key = `approval:${payload.toolCallId}`;
  return key.length <= LONGEST_ID ? key : `${key.slice(0, 120)}~${key.length}~${key.slice(-120)}`;
}

/** The start events of the runs that wait for their turn in the chat. */
const lineOf = (
  { plane }: Pick<RunningNetwork, 'plane'>,
  { contextId, principal }: ChatRequest['chat'],
): readonly Envelope[] => waitingIn(plane, storeKeyOf({ contextId, principalId: principal?.id }));

/** The runs that the call of a tool has begun in the background. */
async function tasksOf(
  running: Pick<RunningNetwork, 'history'>,
  chat: ChatRequest['chat'],
  toolCallId: string,
): Promise<string[]> {
  const { events } = await running
    .history(chat)
    .context({ names: [RunLifecycleEvent.childStarted] });
  return events
    .map(({ payload }) => payload as ChildStartedPayload)
    .filter((begun) => begun.detached && begun.toolCallId === toolCallId)
    .map(({ runId }) => runId);
}

const asWaiting = (event: Envelope): ChatEventLike[] => [
  event,
  { name: RUN_QUEUED, meta: event.meta },
];

/**
 * Where a page has to go on that has the `events` and those that wait: in the run that goes on, or
 * at the beginning of the one that has its turn next.
 */
function positionIn(
  events: ReadonlyArray<StoredEvent>,
  [next]: ReadonlyArray<Envelope>,
): string | undefined {
  const last = events.filter(isOfRunItself).pop();
  if (last && goingOn(events).includes(last.meta.runId)) return sseEventId(last.meta);
  const { runId, contextId, eventId } = next?.meta ?? {};
  return runId && contextId && eventId ? idBefore({ runId, contextId, eventId }) : undefined;
}

/** Not of a run begun in another one, which the other one ends. */
const isOfRunItself = ({ meta }: StoredEvent): boolean => meta.parentRunId === undefined;

/** The runs whose end is not among `events`: they go on, or their server is gone. */
function goingOn(events: ReadonlyArray<StoredEvent>): string[] {
  const own = events.filter(isOfRunItself);
  const runs = new Set(own.map(({ meta }) => meta.runId));
  for (const { meta } of own.filter(isRunEnd)) runs.delete(meta.runId);
  return [...runs];
}
