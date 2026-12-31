import type { Schema as S } from 'effect';
import type { Envelope } from '../agent-network/envelope.js';
import { beginningId, idBefore, sseEventId } from '../agent-network/event-position.js';
import { LONGEST_ID } from '../agent-network/given-ids.js';
import {
  findTakerOf,
  goingOnIn,
  isRunKnown,
  keepFromBeginning,
} from '../agent-network/plane-internals.js';
import { type ChildStartedPayload, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import type { RunningNetwork } from '../agent-network/running-network.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import { wantedNames } from '../agent-network/wanted-events.js';
import type { WhenBusy } from '../agent-network/when-busy.js';
import type { DependencyLayerDef } from '../dependency-layer.js';
import { CANCELLED_BODY } from '../io/adapters/cancel-request.js';
import {
  FetchEndpoint,
  type FetchEndpointOptions,
  type FetchHandler,
  refusal,
} from '../io/adapters/fetch-endpoint.js';
import { beginsNothing, beginsWith } from '../io/auth-context.js';
import { safeErrorMessage, tellClient } from '../io/client-errors.js';
import { readStartEvent } from '../io/expose.js';
import {
  ExposeAuthError,
  ExposeRunNotFoundError,
  ExposeValidationError,
} from '../io/expose-errors.js';
import { registerSSEStream, type SseProxyConsumerOptions } from '../io/proxy-consumer.js';
import { acceptsStream, idIssues, lastEventIdOf, pickMaxBodyBytes } from '../io/request-payload.js';
import type { AuthContext, ExposeRequest, SentEvent } from '../io/types.js';
import { resolveLogger } from '../logger.js';
import { assertPrincipal, type Principal } from '../principal.js';
import {
  asWaiting,
  type ChatScope,
  chatStreams,
  goingOn,
  goingOnElsewhere,
  idsOf,
  isOfRunItself,
  lineOf,
} from './chat-stream.js';
import { decisionsWait } from './decisions-wait.js';
import { ChatEventName, RunEndName } from './event-names.js';
import { ApprovalDecided, UserMessage } from './events.js';
import { foldChatEvents } from './fold-chat-events.js';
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
  'auth' | 'triggerEvents' | 'onRequest' | 'layers' | 'idempotencyKey' | 'whenBusy'
> &
  Omit<FetchEndpointOptions, 'requestToContextId' | 'requestToRunId'> & {
    /**
     * Who a request is from. Asked first, once for every request. The chats are those of the
     * principal it returns: under the same chat id, another one has another chat, and nobody can
     * read, continue, stop or decide in a chat of somebody else.
     *
     * Without `auth` all chats are everybody's: whoever knows the id of one can do all of that.
     *
     * To let only some decide, ask what is sent: `({ request }, { event }) => …`, where
     * `await event()` is the `UserMessage` or the `ApprovalDecided`, and `undefined` for a request
     * that loads, goes on or stops. The same function can be the `auth` of `registerSSEStream`.
     */
    auth?: (
      about: ExposeRequest & { readonly request: Request },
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
     * What becomes of a message that comes while a run goes on in the chat (see `WhenBusy`). Default:
     * as set up for the network, `'queue'` without that. With `'reject'` the request is answered with
     * a 409. With `'interrupt'` only a `UserMessage` stops the run: an `ApprovalDecided` waits.
     */
    whenBusy?: WhenBusy;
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
   *
   * With `Accept: text/event-stream` it is the stream of the whole chat, across its runs, whoever
   * begins them: it has the events of all of them, from now on or after the `Last-Event-ID`, until the
   * page leaves (`createChat` with `follow`). A chat that is followed has a reader (see
   * `reconnectWindow`).
   */
  readonly GET: FetchHandler;
  /**
   * Starts a run with a `UserMessage` or an `ApprovalDecided`, or with `Last-Event-ID` goes on with
   * one, and streams it as SSE.
   */
  readonly POST: FetchHandler;
  /**
   * Stops the runs of the chat that are going on or wait, or those that `run` names in the query (more
   * than once for several). What works in the background goes on (`subAgentTool` with `background`,
   * `StartFn` with `detached`).
   * With `call` in the query, it stops what this call of a tool has begun there, and nothing else.
   */
  readonly DELETE: FetchHandler;
  /** All three, by the method of the request. */
  readonly fetch: FetchHandler;
};

/** What a request is about, once it is allowed. */
type ChatRequest = {
  /** The chat, and whose it is. */
  readonly chat: ChatScope;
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
 *     auth: async ({ request }) => {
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
 * is no run to go on with or to stop, 409 for the id of a run that has begun already, and 413 for a
 * message that has more than `maxBodyBytes`, files included. Any other error goes to your server,
 * which answers it with a 500.
 */
export function chatEndpoint<TDeps extends LayerDef = never>(
  app: RunningNetwork<TDeps> | (() => RunningNetwork<TDeps> | Promise<RunningNetwork<TDeps>>),
  options: ChatEndpointOptions = {},
): ChatEndpoint {
  const { auth, chatId = chatInQuery, idempotencyKey, ...others } = options;
  const { heartbeat, logger, waitUntil, ...stream } = others;
  const maxBodyBytes = pickMaxBodyBytes(stream.maxBodyBytes, 'chatEndpoint');
  const only = wantedNames(stream, 'chatEndpoint');
  const names: ReadonlyArray<string> = [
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
        whenBusy: decisionsWait(stream.whenBusy),
        triggerEvents: STARTS,
        idempotencyKey: (event: Sent) => idempotencyKey?.(event) ?? keyOfDecision(event),
        auth: ({ request }) => ({
          allowed: true,
          principal: allowed.get(request as Request)?.chat.principal,
        }),
      } as SseProxyConsumerOptions<TDeps>),
    );
    const chatOf = (request: Request) => (allowed.get(request) as ChatRequest).chat;
    const createConversationStream = chatStreams(api, {
      app: running,
      chatOf,
      shows: (name) => names.includes(name),
    });
    const endpoint = FetchEndpoint.from(
      { ...api, createConversationStream },
      {
        heartbeat,
        logger,
        waitUntil,
        requestToContextId: (request) => chatOf(request).contextId,
        requestToRunId: (request) => allowed.get(request)?.runId ?? crypto.randomUUID(),
      },
    );
    const errorMessage = safeErrorMessage(stream.errorMessage, resolveLogger(api.logger));
    return {
      running,
      /** Events as the page gets them, which has no stream here that would see to it. */
      told: (events: ReadonlyArray<Envelope>) =>
        events.map((event) => tellClient(event, { errorMessage, toolFiles: stream.toolFiles })),
      streamRun: endpoint.handler(),
      streamChat: endpoint.conversationHandler(),
    };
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
      const result = await auth({ request }, sent as Parameters<typeof auth>[1]);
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

  const GET = route(async ({ chat }, { running, streamChat, told }, request) => {
    if (acceptsStream({ request })) return streamChat(request);
    const history = running.history(chat);
    // Before the store is asked: one that begins meanwhile is found in both then, not in none.
    const inLine = lineOf(running, chat);
    const known = request.headers.get('if-none-match');
    if (known !== null) {
      const headers = headersWith((await history.latest(names))?.event, inLine);
      if (isOneOf(known, headers.ETag)) return new Response(null, { status: 304, headers });
    }
    const { events } = await history.context({ names });
    // Or on another server that was sent the same: this one finds that out when its turn comes.
    const begun = new Set(events.flatMap(({ meta }) => [meta.runId, meta.sentAs]));
    const waiting = inLine.filter(({ meta }) => !begun.has(meta.runId));
    const shown = waiting.filter(({ name }) => names.includes(name));
    const newest = events[events.length - 1];
    const here = goingOnIn(running.plane, chat.contextId, chat.principal?.id).map(
      ({ runId }) => runId,
    );
    const elsewhere = await goingOnElsewhere(running, chat, events, here);
    const lastEventId = positionIn(events, waiting, [...here, ...elsewhere]);
    const body: StoredChat = {
      messages: foldChatEvents([
        ...told(events),
        ...shown.map((start) => asWaiting(running, start)),
      ]),
      after: (newest && sseEventId(newest.meta)) ?? beginningId(chat.contextId),
      ...(lastEventId !== undefined && { lastEventId }),
    };
    return Response.json(body, { headers: headersWith(newest, waiting) });
  });

  /** A copy is read: the run reads the request itself. */
  const sentWithPost = (request: Request): AuthContext =>
    lastEventIdOf(request) === undefined
      ? beginsWith(() => readStartEvent({ request: request.clone() }, STARTS, maxBodyBytes))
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

  const DELETE = route(async ({ chat }, { running }, request) => {
    const toolCallId = inQuery(request, 'call');
    const stopped = toolCallId
      ? await cancelAll(running, chat, await tasksOf(running, chat, toolCallId))
      : await stopTurns(running, chat, runsInQuery(request));
    if (!stopped) throw new ExposeRunNotFoundError();
    return Response.json(CANCELLED_BODY);
  });

  /** Whether there was anything to stop. */
  const cancelAll = async (
    running: RunningNetwork<TDeps>,
    chat: ChatScope,
    runIds: ReadonlyArray<string>,
  ): Promise<boolean> => {
    const stopped = await Promise.all(runIds.map((id) => running.cancel(id, chat)));
    return stopped.includes(true);
  };

  /** Stops the runs that wait in the chat or go on, or only those that `runIds` stand for. */
  const stopTurns = async (
    running: RunningNetwork<TDeps>,
    chat: ChatScope,
    runIds: ReadonlyArray<string>,
  ): Promise<boolean> => {
    if (runIds.some((runId) => idIssues({ runId }).length > 0)) {
      throw new ExposeValidationError([{ path: 'run', message: 'Expected the id of a run' }]);
    }
    const { turns, unknown, isThere } = await turnsOf(running, chat, runIds);
    // Another server has them in line, or is about to. Before the run that they wait for is over.
    const kept = isThere
      ? await Promise.all(
          unknown.map((runId) => keepFromBeginning(running.plane, { ...idsOf(chat), runId })),
        )
      : [];
    // Those have begun meanwhile, or were over.
    const others = unknown.filter((_, index) => kept[index] === false);
    const begun = others.length > 0 && isThere ? (await turnsOf(running, chat, others)).turns : [];
    const stopped = await cancelAll(running, chat, [...turns, ...begun]);
    return stopped || kept.includes(true);
  };

  /**
   * The runs that wait in the chat or go on, or only those that `runIds` stand for, and which of them
   * are `unknown`. `isThere`: something has happened in the chat.
   */
  const turnsOf = async (
    running: RunningNetwork<TDeps>,
    chat: ChatScope,
    runIds: ReadonlyArray<string>,
  ): Promise<{ turns: string[]; unknown: string[]; isThere: boolean }> => {
    // A page that sent one that steers may not know yet that a run has it.
    const wanted = await Promise.all(
      runIds.map(async (runId) => {
        const taker = await findTakerOf(running.plane, { ...idsOf(chat), runId });
        return taker?.runId ?? runId;
      }),
    );
    const waiting = lineOf(running, chat);
    const { events } = await running.history(chat).context({ names });
    // Those that wait first, or they would begin when the run before them is over.
    const all = new Set([...waiting.map(({ meta }) => meta.runId), ...goingOn(events)]);
    return {
      turns: [...all].filter((id) => wanted.length === 0 || wanted.includes(id)),
      unknown: [...new Set(wanted)].filter((id) => !all.has(id)),
      isThere: events.length > 0,
    };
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

/** How many runs one request may name to stop them: each may be a question to the store. */
const MAX_RUN_IDS = 100;

const runsInQuery = (request: Request): string[] => {
  const runIds = new URL(request.url).searchParams.getAll('run');
  if (runIds.length <= MAX_RUN_IDS) return runIds;
  const message = `Expected at most ${MAX_RUN_IDS} ids of runs`;
  throw new ExposeValidationError([{ path: 'run', message }]);
};

/** A call is decided once. Of an id that is too long for a key, its two ends name it. */
function keyOfDecision({ name, payload }: Sent): string | undefined {
  if (name !== ApprovalDecided.name) return undefined;
  const key = `approval:${payload.toolCallId}`;
  return key.length <= LONGEST_ID ? key : `${key.slice(0, 120)}~${key.length}~${key.slice(-120)}`;
}

/** The runs that the call of a tool has begun in the background. */
async function tasksOf(
  running: Pick<RunningNetwork, 'history'>,
  chat: ChatScope,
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

/**
 * Where a page has to go on that has the `events` and those that wait: in the run that goes on, or
 * at the beginning of the one that has its turn next. Of several that are `known` to go on, in the one
 * that has spoken last. The very last one to speak may do so without that: whoever follows it is told.
 */
function positionIn(
  events: ReadonlyArray<StoredEvent>,
  [next]: ReadonlyArray<Envelope>,
  known: ReadonlyArray<string>,
): string | undefined {
  const own = events.filter(isOfRunItself).reverse();
  const open = goingOn(events).filter((id) => id === own[0]?.meta.runId || known.includes(id));
  const last = own.find(({ meta }) => open.includes(meta.runId));
  if (last) return sseEventId(last.meta);
  const { runId, contextId, eventId } = next?.meta ?? {};
  return runId && contextId && eventId ? idBefore({ runId, contextId, eventId }) : undefined;
}
