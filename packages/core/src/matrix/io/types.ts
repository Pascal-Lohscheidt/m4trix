import type { Schema as S } from 'effect';
import type { AgentNetworkEventDef } from '../agent-network/agent-network-event.js';
import type { Envelope, EventPlane, RunMeta } from '../agent-network/event-plane.js';
import type { UnboundEvent } from '../agent-network/run-control.js';
import type { NetworkLogger } from '../logger.js';
import type { Principal } from '../principal.js';
import type { ClientFailure } from './client-errors.js';

export type { EventPlane, RunMeta, UnboundEvent };

/** Request context passed to auth and used by adapters */
export type ExposeRequest = {
  /** Web API Request (Next.js, Fetch) */
  request?: Request;
  /** Express req (when using ExpressEndpoint) */
  req?: unknown;
  /** Express res (when using ExpressEndpoint) */
  res?: unknown;
  /**
   * Set by adapters via requestToContextId. Correlation ID between runs. Client-supplied: history
   * is looked up under it only within the request's principal namespace (see `AuthResult`). For a
   * request that begins a run and has none, `auth` and `onRequest` get the id that its run will have.
   */
  contextId?: string;
  /** Set by adapters via requestToRunId. Unique per run. The same goes for a request without one. */
  runId?: string;
  /**
   * Aborted once the client is gone, which ends its stream. Adapters set it; without it that of
   * `request` counts.
   */
  signal?: AbortSignal;
  /**
   * The SSE id a reconnecting client resumes after (`Last-Event-ID`). Adapters set it; without
   * it `expose()` reads the `Last-Event-ID` header or `?lastEventId=` of `request`. A request
   * with one resumes its run instead of starting one (see `ExposedStream.idOf`).
   */
  lastEventId?: string;
  /**
   * Is given what goes on after the request has its answer (see `FetchEndpointOptions`). Called
   * before a run begins: when it throws, none does.
   */
  waitUntil?: (work: Promise<unknown>) => void;
};

/**
 * Auth result: allow (optionally naming the principal the request acts for) or deny with an
 * optional status.
 *
 * The principal's `id` namespaces history: a run only reads events stored under its principal,
 * whatever `contextId` the client sends. Requests allowed without a principal (and every request
 * when no `auth` is configured) share one anonymous namespace, where any client that knows a
 * `contextId` reads that context's history; return a principal whenever requests carry identity.
 */
export type AuthResult =
  | { allowed: true; principal?: Principal }
  | { allowed: false; status?: number; message?: string };

/** Events that a request may begin a run with (`triggerEvents`). */
export type TriggerEvents = ReadonlyArray<AgentNetworkEventDef<string, S.Constraint>>;

/** An event as a request sends it, one of the trigger events: its name, and its payload decoded. */
export type SentEvent<TEvents extends TriggerEvents = TriggerEvents> =
  TEvents[number] extends infer Def
    ? Def extends AgentNetworkEventDef<infer Name, infer Payload>
      ? { readonly name: Name; readonly payload: S.Schema.Type<Payload> }
      : never
    : never;

/** What `auth` can ask besides the request. */
export type AuthContext<TEvent = SentEvent> = {
  /**
   * The event that the run would begin with, to let only some send it. `undefined` when the request
   * begins none: it goes on with one (`Last-Event-ID`), stops one, or reads a channel.
   *
   * It is read when you ask, and once. One that is wrong rejects with why, which is the answer the
   * client then gets (a 400), so let that through. With an `onRequest`, which makes the event itself,
   * it rejects always: decide there, and throw an `ExposeAuthError`.
   */
  readonly event: () => Promise<TEvent | undefined>;
};

/** Context passed to onRequest callback */
export type OnRequestContext<T = unknown> = {
  /** The run id of a start event that names none. Default: the request's (`requestToRunId`). */
  setRunId: (id: string) => void;
  /** The same for the conversation. Default: the request's (`requestToContextId`). */
  setContextId: (id: string) => void;
  /**
   * Emit the start event, which begins the run. `event` is the unbound version of one of
   * triggerEvents: `MessageEvent.fromJson(payload)` for the request's payload, which is a 400 when
   * that does not fit, or `MessageEvent.make(value)` for a value of your own, which is a 500 then.
   * The payload of an event made in another way is checked against its schema (a trigger event, or
   * one the network's agents listen to or emit); an invalid one throws `ExposeValidationError` (a
   * 400), so let it propagate out of `onRequest`. A `runId` that a run has or had throws
   * `RunIdInUseError` (a 409). The stream is about the first run a request begins; any other one it
   * begins, with a `runId` of its own, ends with it. Those in the same conversation have one turn:
   * they wait for it together, then go on side by side, whatever `whenBusy` says. For a request
   * without a stream (a 202) each ends by itself. A request that is sent again (see `idempotencyKey`
   * of `registerSSEStream`) begins none of them: it gets those of the first one, by their order.
   * Throws once `onRequest` has returned (or its promise is settled): a request that has begun no
   * run until then is answered with a 204.
   */
  emitStartEvent: (opts: { contextId?: string; runId?: string; event: UnboundEvent }) => void;
  /** The raw request context */
  req: ExposeRequest;
  /**
   * The principal `auth` returned; `undefined` for anonymous requests. `emitStartEvent` stamps it
   * on the start event, so the run and its history belong to it.
   */
  principal: Principal | undefined;
  /**
   * Pre-parsed request payload: the JSON body of a POST, the `?payload=` of a GET (URL-encoded
   * JSON), else `{}`. Malformed JSON never gets here (400).
   */
  payload: T;
};

/** Protocol-agnostic stream source that adapters consume */
export type ExposedStream = AsyncIterable<Envelope> & {
  /**
   * The run the stream is about: the stream ends with it. With `children: true` events of the runs
   * begun in it come as well, their ends (`m4trix:run.*`) included. Absent on a stream of all
   * that is published to a channel. With `whenBusy: 'steer'` it is the run that has the event: another
   * one as soon as a run takes it that goes on already.
   */
  readonly runId?: string;
  /**
   * The SSE id of `envelope`: its resume position (`<contextId>/<runId>/<eventId>`), sent as
   * `id:` so a reconnect can resume after it (`Last-Event-ID`). `undefined` for transient events,
   * which are never replayed, and for those of runs begun in the one it is about (`children`). While
   * the run waits for its turn it is the position before its first event, which begins with a `~`:
   * `<contextId>/<runId>/~<eventId>`. Absent on streams that do not support resuming.
   */
  readonly idOf?: (envelope: Envelope) => string | undefined;
  /**
   * The position of the event that began the run, for a stream that started one. Adapters send it
   * first (`id:` without data). A client that comes back with no more than that goes on with its run,
   * instead of starting another, and gets what came after that event, which it has sent itself.
   */
  readonly startId?: string;
  /**
   * The conversation the stream is about, on one of `ExposedAPI.createConversationStream`: it has all
   * the runs in it, and goes on when one of them ends. When it fails, end it without an event, as that
   * is not the failure of a run. Its client comes back.
   */
  readonly contextId?: string;
  /**
   * `true` when `onRequest` began no run: nothing comes. Adapters answer such a request with a 204,
   * which also tells an `EventSource` not to come back.
   */
  readonly isEmpty?: true;
  /**
   * The message its client gets for a failure (`errorMessage` of `registerSSEStream`). Its events
   * have it; use it for a failure you report yourself, such as one of the stream.
   */
  readonly errorMessage?: (failure: ClientFailure) => string;
};

/**
 * Begins the run a request asks for, or goes on with one, and calls `consumer` with its stream, which
 * lasts for as long as that takes. Resolves with what `consumer` does, once the runs of the request
 * are over; one whose stream was not read to its end waits for the client first (`reconnectWindow`).
 * Rejects with why a request was refused, or with what `consumer` threw.
 */
export type StreamFactory = <T>(
  req: ExposeRequest,
  consumer: (stream: ExposedStream) => Promise<T>,
) => Promise<T>;

/** A run that a request has begun without a stream of its own, and where to go on with it. */
export type AcceptedRun = {
  /** With `whenBusy: 'steer'` the id for as long as the event waits: another run may take it. */
  readonly runId: string;
  readonly contextId: string;
  /**
   * The position of the event that began it: what comes after that in the run and in its
   * conversation is what follows from it (`Last-Event-ID`).
   */
  readonly lastEventId: string;
};

/** What the adapters (`FetchEndpoint`, `ExpressEndpoint`) need of an exposed network. */
export type ExposedAPI = {
  protocol: 'sse';
  /** The network's logger; adapters log stream failures to it unless given their own. */
  logger?: NetworkLogger;
  /** How large the body of a request may be that an adapter reads itself (a stop request). */
  maxBodyBytes?: number;
  createStream: StreamFactory;
  /**
   * Begins the run a request asks for, for a client that wants no stream: resolves once the run has
   * begun, with `undefined` when `onRequest` began none, and rejects like `createStream`. The run
   * goes on without the request, for as long as somebody reads it or its conversation
   * (`reconnectWindow`). That needs an app: without one it rejects with `ExposeNotAcceptableError`.
   * Absent on a handle whose requests begin no run.
   */
  startRun?: (req: ExposeRequest) => Promise<AcceptedRun | undefined>;
  /**
   * Creates a stream of the conversation `req.contextId`, across its runs, for the
   * `conversationHandler()` of an adapter: what comes after `req.lastEventId`, or from now on, until
   * the client leaves or the app stops. It begins no run. Rejects with `ExposeAuthError`, with
   * `PositionNotFoundError` when the conversation does not have that event (any more), and with
   * `ExposeConversationNotFoundError` for the conversation of a child run.
   */
  createConversationStream?: StreamFactory;
  /**
   * Runs the endpoint's `auth` for a request that opens no stream (a stop request): resolves with
   * the principal it names (`undefined` for an anonymous request), rejects with `ExposeAuthError`
   * when it denies the request.
   */
  authorize?: (req: ExposeRequest) => Promise<Principal | undefined>;
  /**
   * Stops a run that is still going, e.g. for a "Stop" button: its agents' `signal`s abort at once,
   * and it ends (also for its streams) with `m4trix:run.cancelled`, reason `requested`. Finds
   * every run of the network, whoever started it, also in another process (see `app.cancel`).
   *
   * Resolves `true` when this call ended the run; `false` when no such run is going on, or
   * when it belongs to another principal than `principal` (never told apart). A server-side call:
   * you vouch for `principal`. To answer a client's request, use an adapter's `cancelHandler()`,
   * which asks `auth`.
   */
  cancel?: (runId: string, options?: { principal?: Principal }) => Promise<boolean>;
};
