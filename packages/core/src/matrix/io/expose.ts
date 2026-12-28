import { Cause, Deferred, Effect, Exit, Queue, Result, type Schema as S } from 'effect';
import * as Duration from 'effect/Duration';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import type { AgentNetworkEventDef, EventMeta } from '../agent-network/agent-network-event.js';
import { type ConfiguredChannel, channelAcceptsEvent } from '../agent-network/channel.js';
import type {
  Envelope,
  EventPlane,
  RunInfo,
  RunMeta,
  TrackedRun,
} from '../agent-network/event-plane.js';
import {
  acceptPublish,
  claimRun,
  createEventPlane,
  inspectRun,
  isInTree,
  isTransientEvent,
  runStreams,
  setRunLimits,
  startAgents,
  trackRun,
} from '../agent-network/event-plane.js';
import { storeKeyOf } from '../agent-network/history.js';
import { cancelRunningRuns, replyToRun } from '../agent-network/run-control.js';
import { NetworkStoppedError } from '../agent-network/run-errors.js';
import {
  DEFAULT_RECONNECT_WINDOW,
  DEFAULT_RUN_IDLE_TIMEOUT,
  DEFAULT_RUN_MAX_DURATION,
  isReservedEventName,
  isRunEndEnvelope,
  isRunLifecycleEnvelope,
  outcomeError,
  outcomeTraceStatus,
  pickRunLimits,
  runEndEnvelope,
  runUnavailableEnvelope,
} from '../agent-network/run-lifecycle.js';
import type { AppHost } from '../agent-network/running-network.js';
import { NonJsonPayloadError } from '../agent-network/stored-payload.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import { isFoldCheckpointEvent } from '../context/fold-checkpoint.js';
import { assertLayersProvided, type DependencyLayerDef } from '../dependency-layer.js';
import { assertPrincipal, type Principal } from '../principal.js';
import {
  guardNetworkTracer,
  noopNetworkTracer,
  tracerFailureLogger,
} from '../tracing/network-tracer.js';
import { acceptJson, acceptValue, type ValidationIssue } from '../validation.js';
import {
  createInboundPublisher,
  createProxyExposeContext,
  type InteractiveProxyHandle,
  type ProxyConsumer,
  resolveChannelsForProxyKind,
  type SseProxyConsumerOptions,
  type SseProxyHandle,
} from './proxy-consumer.js';
import { createTreeFilter, isEndOf, readReplay } from './run-tree.js';
import { takeWireEvent } from './take-event.js';
import type { ExposedStream, ExposeRequest, StreamFactory } from './types.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

const MALFORMED_JSON: ValidationIssue = { path: '', message: 'Request body is not valid JSON' };
const MALFORMED_QUERY: ValidationIssue = {
  path: '',
  message: 'The payload query parameter is not valid JSON',
};

/** @internal */
export const isJsonContentType = (value: unknown): boolean =>
  typeof value === 'string' && value.toLowerCase().includes('json');

/** @internal JSON `text`; empty is `{}`. Malformed JSON is an `ExposeValidationError` (`issue`). */
export function parseJson(text: string, issue: ValidationIssue = MALFORMED_JSON): unknown {
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ExposeValidationError([issue]);
  }
}

/** The query parameter `name` of `url` (absolute or path-only); `undefined` without one. */
function urlParamOf(url: unknown, name: string): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url, 'http://localhost').searchParams.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

type ExpressLikeRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, unknown>;
  originalUrl?: string;
  url?: string;
};

/** The query parameter `name` of an Express request (`req.query`, else its URL). */
function expressParamOf(req: ExpressLikeRequest, name: string): string | undefined {
  const value = req.query?.[name];
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first === 'string') return first;
  return urlParamOf(req.originalUrl ?? req.url, name);
}

/** @internal The query parameter `name` of a request, whichever adapter it came through. */
export function queryParamOf(req: ExposeRequest, name: string): string | undefined {
  const expressReq = req.req as ExpressLikeRequest | undefined;
  return expressReq ? expressParamOf(expressReq, name) : urlParamOf(req.request?.url, name);
}

/**
 * @internal Extract the JSON payload from an ExposeRequest: a POST with a JSON body; a GET's `?payload=`
 * (URL-encoded JSON, for `EventSource`, which can only GET); Express `req.body` (parsed here when
 * a raw or text body parser left JSON as a string or buffer); else `{}`. Throws
 * `ExposeValidationError` for malformed JSON.
 */
export async function extractPayload(req: ExposeRequest): Promise<unknown> {
  const webRequest = req.request as Request | undefined;
  if (
    webRequest?.method === 'POST' &&
    isJsonContentType(webRequest.headers?.get?.('content-type'))
  ) {
    return parseJson(await webRequest.text());
  }
  if (webRequest?.method === 'GET') {
    const query = urlParamOf(webRequest.url, 'payload');
    if (query !== undefined) return parseJson(query, MALFORMED_QUERY);
  }
  const expressReq = req.req as ExpressLikeRequest | undefined;
  if (expressReq?.method?.toUpperCase() === 'GET') {
    const query = expressParamOf(expressReq, 'payload');
    if (query !== undefined) return parseJson(query, MALFORMED_QUERY);
  }
  const body = expressReq?.body;
  if (body != null) {
    const unparsed = typeof body === 'string' || body instanceof Uint8Array;
    if (unparsed && isJsonContentType(expressReq?.headers?.['content-type'])) {
      return parseJson(typeof body === 'string' ? body : new TextDecoder().decode(body));
    }
    return body;
  }
  return {};
}

/** `issues` located under `prefix` (e.g. `payload`). */
const underPath = (prefix: string, issues: ReadonlyArray<ValidationIssue>): ValidationIssue[] =>
  issues.map((issue) => ({
    ...issue,
    path:
      prefix === '' || issue.path === ''
        ? prefix || issue.path
        : issue.path.startsWith('[')
          ? `${prefix}${issue.path}`
          : `${prefix}.${issue.path}`,
  }));

/**
 * `payload` (an unbound event's, e.g. `Event.make(...)`'s) checked with `def`'s schema;
 * `ExposeValidationError` when it is no value of its type.
 */
function checkStartPayload(def: EventDef, payload: unknown): unknown {
  const checked = acceptValue(def.payload, payload);
  if (Result.isFailure(checked)) throw new ExposeValidationError(checked.failure);
  return checked.success;
}

/**
 * A request's payload for the trigger `def`: wire data (JSON a client sent), decoded with the
 * event's schema whatever it looks like; `ExposeValidationError` (issues under `at`) when it is not
 * its JSON form.
 */
function decodeRequestPayload(def: EventDef, payload: unknown, at = ''): unknown {
  const decoded = acceptJson(def.payload, payload);
  if (Result.isSuccess(decoded)) return decoded.success;
  throw new ExposeValidationError(underPath(at, decoded.failure));
}

/**
 * The start event of a request without `onRequest`, from its payload. With one trigger event the
 * payload is that event's payload; with several it names the event: `{ name, payload }`. Without
 * trigger events it is published unchecked as `request`. `at`: where the event's payload is in
 * the request body, for issues.
 */
function startEventFromPayload(
  triggerEvents: ReadonlyArray<EventDef> | undefined,
  payload: unknown,
): { name: string; payload: unknown; at: string } {
  const [only, ...more] = triggerEvents ?? [];
  if (!only) return { name: 'request', payload, at: '' };
  if (more.length === 0) {
    return { name: only.name, payload: decodeRequestPayload(only, payload), at: '' };
  }
  const body = (typeof payload === 'object' && payload !== null ? payload : {}) as {
    name?: unknown;
    payload?: unknown;
  };
  const def = triggerEvents?.find((e) => e.name === body.name);
  if (!def) {
    const names = (triggerEvents ?? []).map((e) => `"${e.name}"`).join(', ');
    throw new ExposeValidationError([{ path: 'name', message: `Expected one of ${names}` }]);
  }
  return {
    name: def.name,
    payload: decodeRequestPayload(def, body.payload, 'payload'),
    at: 'payload',
  };
}

/**
 * Every event definition the network knows by name: `triggerEvents` first, then what agents
 * listen to and emit and what channels declare. Used to check `emitStartEvent` events.
 */
function knownEventDefs(
  network: AgentNetwork,
  triggerEvents: ReadonlyArray<EventDef> | undefined,
): Map<string, EventDef> {
  const defs = new Map<string, EventDef>();
  const add = (list: ReadonlyArray<EventDef> | undefined): void => {
    for (const def of list ?? []) if (!defs.has(def.name)) defs.set(def.name, def);
  };
  add(triggerEvents);
  for (const { agent } of network.getAgentRegistrations().values()) {
    add(agent.getListensToEvents?.());
    add(agent.getEmits?.());
  }
  for (const channel of network.getChannels().values()) add(channel.getEvents());
  return defs;
}

/* ─── SSE ids (resume positions) ─── */

/**
 * The SSE id of a durable event: its position in its run, `<contextId>/<runId>/<eventId>` (each
 * URI-encoded). A reconnect sends it back as `Last-Event-ID`; it identifies the run by itself, so
 * resuming works whatever `requestToRunId` returns. Ids are never trusted beyond that: a resume
 * reads the store in the namespace of the request's own principal.
 */
export function sseEventId(
  meta: Pick<EventMeta, 'contextId' | 'runId' | 'eventId'>,
): string | undefined {
  if (meta.eventId === undefined) return undefined;
  return [meta.contextId, meta.runId, meta.eventId].map(encodeURIComponent).join('/');
}

type ResumePosition = { contextId: string; runId: string; eventId: string };

/** The position an SSE id names; `undefined` for anything `sseEventId` did not produce. */
function parseSseEventId(id: string): ResumePosition | undefined {
  const parts = id.split('/');
  if (parts.length !== 3) return undefined;
  try {
    const [contextId, runId, eventId] = parts.map(decodeURIComponent) as [string, string, string];
    if (!contextId || !runId || !eventId) return undefined;
    return { contextId, runId, eventId };
  } catch {
    return undefined;
  }
}

/**
 * @internal The resume position a reconnect carries: the `Last-Event-ID` header (`EventSource`
 * sends it), or the `lastEventId` query parameter (for polyfills that cannot set headers).
 */
export function lastEventIdOf(request: Request | undefined): string | undefined {
  const header = request?.headers?.get?.('last-event-id');
  if (header) return header;
  if (typeof request?.url !== 'string') return undefined;
  try {
    return new URL(request.url, 'http://localhost').searchParams.get('lastEventId') || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A stream of one run (with `runId`) or of everything on the channel: first `replay`, then what
 * `take` delivers (skipping events whose id is in `seen`, or that `isOfStream` refuses), respecting
 * the AbortSignal. With a `runId` it ends after the run's own run-end lifecycle event. Both yield
 * the wire form (see `wireEnvelope`): `replay` comes from the store, `take` maps live events. Ends
 * when `take` has no more (its app was stopped).
 */
function createExposedStream(input: {
  take?: () => Promise<Envelope | undefined>;
  signal?: AbortSignal | null;
  eventFilter?: string[];
  runId?: string;
  replay?: readonly Envelope[];
  seen?: ReadonlySet<string>;
  isOfStream?: (envelope: Envelope) => boolean;
  idOf: (envelope: Envelope) => string | undefined;
  startId?: string;
}): ExposedStream {
  const { take, signal, eventFilter, runId, replay = [], seen, isOfStream, startId } = input;
  const shouldInclude = (e: Envelope): boolean =>
    !eventFilter?.length || eventFilter.includes(e.name);
  const isTheEnd = (e: Envelope): boolean => runId !== undefined && isEndOf(runId, e);
  const aborted = Symbol('aborted');

  return {
    // A position is one in the run itself (see `sseEventId`).
    idOf: (e) => (runId === undefined || e.meta.runId === runId ? input.idOf(e) : undefined),
    ...(runId !== undefined && { runId }),
    ...(startId !== undefined && { startId }),
    async *[Symbol.asyncIterator](): AsyncIterableIterator<Envelope> {
      for (const envelope of replay) {
        if (signal?.aborted) return;
        yield envelope;
        if (isTheEnd(envelope)) return;
      }
      if (!take) return;

      const abortPromise = new Promise<typeof aborted>((resolve) => {
        if (signal?.aborted) resolve(aborted);
        signal?.addEventListener('abort', () => resolve(aborted), { once: true });
      });

      while (!signal?.aborted) {
        const takePromise = take();
        const next = await Promise.race([takePromise, abortPromise]);
        // An aborted stream's pending take ends when its subscription shuts down.
        if (next === aborted || next === undefined) return;

        if (isOfStream && !isOfStream(next)) continue;
        if (next.meta.eventId !== undefined && seen?.has(next.meta.eventId)) continue;
        if (isTheEnd(next)) {
          yield next;
          return;
        }
        if (shouldInclude(next)) yield next;
      }
    },
  };
}

/** A run streamed by this handle, while its stream (or a resumed one) may still be read. */
type LiveRun = {
  readonly plane: EventPlane;
  readonly run: TrackedRun;
  readonly meta: RunMeta;
  readonly principalId: string | undefined;
  /** Streams of the run being read right now (its own and resumed ones). */
  streams: number;
  /** Resolved, and replaced, whenever `streams` changes. */
  changed: Deferred.Deferred<void>;
};

const changeStreams = (live: LiveRun, delta: number): void => {
  live.streams += delta;
  const changed = live.changed;
  live.changed = Deferred.makeUnsafe<void>();
  Deferred.doneUnsafe(changed, Exit.void);
};

export function createInteractiveStream<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
>(
  network: AgentNetwork<TDeps>,
  channels: readonly ConfiguredChannel['name'][],
  options: SseProxyConsumerOptions<TDeps>,
  app?: AppHost,
): SseProxyHandle {
  /** The app's plane; without an app, every request gets one of its own. */
  const providedPlane = app?.plane;
  const {
    auth,
    onRequest,
    triggerEvents,
    tracingLayer = network.getTracingLayer(),
    layers,
    idleTimeout = app?.timeouts.idleTimeout ?? DEFAULT_RUN_IDLE_TIMEOUT,
    maxDuration = app?.timeouts.maxDuration ?? DEFAULT_RUN_MAX_DURATION,
    reconnectWindow = DEFAULT_RECONNECT_WINDOW,
    children = false,
  } = options;
  const reconnectMillis = Duration.toMillis(reconnectWindow);
  if (!(reconnectMillis >= 0)) {
    throw new Error(
      `registerSSEStream: reconnectWindow must be a non-negative duration, got ${String(reconnectWindow)}`,
    );
  }
  /**
   * True when a request starts a run. On an app, one that says nothing about it (no `onRequest`,
   * no `triggerEvents`) reads what is published to the channel.
   */
  const startsRuns = !app || onRequest !== undefined || (triggerEvents?.length ?? 0) > 0;
  /** Runs this handle streams: where a resume finds one that is still going. */
  const liveRuns = new Set<LiveRun>();
  /**
   * The runs `runId` of `principalId` this handle streams that are going on, oldest first. A plane
   * knows a run id once; with a plane per request, several requests may use the same one.
   */
  const findLiveRuns = (runId: string, principalId: string | undefined): LiveRun[] =>
    [...liveRuns].filter(
      (live) =>
        live.meta.runId === runId && live.principalId === principalId && !live.run.outcome(),
    );
  /** The run `runId` of `principalId` going on on the app's plane, whoever started it. */
  const findOnPlane = (runId: string, principalId: string | undefined): RunInfo | undefined => {
    const info = providedPlane && inspectRun(providedPlane, runId);
    return info && !info.outcome && info.principalId === principalId ? info : undefined;
  };
  /** Envelopes made up for one stream (never stored): they get no SSE id. */
  const synthetic = new WeakSet<Envelope>();
  const store = network.getStore();
  const idOfOn =
    (plane: EventPlane | undefined) =>
    (envelope: Envelope): string | undefined =>
      synthetic.has(envelope) || (plane !== undefined && isTransientEvent(plane, envelope.name))
        ? undefined
        : sseEventId(envelope.meta);
  const logger = network.getLogger();
  const networkTracer = guardNetworkTracer(
    options.networkTracer ?? network.getNetworkTracer() ?? noopNetworkTracer,
    tracerFailureLogger(logger),
  );
  // An app has its layers.
  if (!app) {
    assertLayersProvided(
      network.getDependencyLayers(),
      layers as Record<string, unknown> | undefined,
    );
  }
  // Checked once, up front: a bad limit is a setup error, not a failed request.
  const runLimits = pickRunLimits(options, 'registerSSEStream');
  const hasRunLimits = Object.keys(runLimits).length > 0;
  const eventFilter = options.events;
  /** True for events a stream of the run `runId` carries, when they are published on `plane`. */
  const isStreamed = (plane: EventPlane, { meta }: Envelope, runId: string): boolean =>
    children ? isInTree(plane, meta.runId, runId) : meta.runId === runId;
  const mainChannel = network.getMainChannel();

  if (channels.length === 0) {
    throw new Error('expose: no channels to subscribe to');
  }
  // Start events go to the main channel (else the first one): it must accept the triggers.
  const startChannel = mainChannel ?? network.getChannels().get(channels[0] as string);
  for (const def of triggerEvents ?? []) {
    if (startChannel && !channelAcceptsEvent(startChannel, def.name)) {
      throw new Error(
        `expose: trigger event "${def.name}" is not accepted by channel "${startChannel.name}" (channel.events([...]))`,
      );
    }
  }
  let eventDefs: Map<string, EventDef> | undefined;
  const eventDefFor = (name: string): EventDef | undefined => {
    eventDefs ??= knownEventDefs(network as AgentNetwork, triggerEvents);
    return eventDefs.get(name);
  };

  const createStream = async (
    req: ExposeRequest,
    principal: Principal | undefined,
    consumer?: (stream: ExposedStream) => Promise<unknown>,
  ): Promise<unknown> => {
    // Validated before anything runs: a refused request starts no run, agent or trace.
    // A reconnect resumes its run: nothing is validated, published or started.
    const position = req.lastEventId || lastEventIdOf(req.request);
    if (position) return resumeStream(position, req, principal, consumer);
    app?.assertRunning();

    const payload = await extractPayload(req);
    const startEvent =
      onRequest || !startsRuns ? undefined : startEventFromPayload(triggerEvents, payload);
    const signal = req.request?.signal;
    // The request's namespace: its events carry it, and it only sees events that do.
    const principalId = principal?.id;
    const withPrincipal = (meta: RunMeta): RunMeta & { principalId?: string } =>
      principalId === undefined ? meta : { ...meta, principalId };

    const runState = {
      runId: req.runId ?? crypto.randomUUID(),
      contextId: req.contextId ?? crypto.randomUUID(),
      error: undefined as Error | undefined,
      // Set when `emitStartEvent` refused its event: the request never started a run.
      refused: false,
      // SSE id of the start event: the stream's position before its first event.
      startId: undefined as string | undefined,
    };
    // The run this stream owns: only once it publishes a start event.
    let liveRun: LiveRun | undefined;
    // Ends the request's count among the plane's streams.
    let closeCounted: (() => void) | undefined;

    // The traced run starts once its ids are final (`onRequest` and the start event may set
    // them), so agent spans, which nest under the start event's run id, find their root run.
    let tracedRun: { runId: string; contextId: string } | undefined;
    let tracedRunStarted: Promise<void> | undefined;
    const startTracedRun = (): Promise<void> => {
      if (!tracedRunStarted) {
        tracedRun = { runId: runState.runId, contextId: runState.contextId };
        tracedRunStarted = networkTracer.onRunStart(tracedRun);
      }
      return tracedRunStarted;
    };

    const program = Effect.gen(function* () {
      const plane =
        providedPlane ??
        (yield* createEventPlane({
          network,
          store: network.getStore(),
          networkTracer,
        }));
      if (!providedPlane) {
        // Returns once every agent is attached, so the start event cannot be missed.
        yield* startAgents(network, plane, {
          networkTracer,
          layers: layers as Record<string, unknown> | undefined,
          timeouts: { idleTimeout, maxDuration },
        });
      }

      const firstChannel = channels[0];
      if (!firstChannel) {
        throw new Error('expose: no channels to subscribe to');
      }
      const targetChannel = mainChannel?.name ?? firstChannel;

      const setRunId = (id: string): void => {
        runState.runId = id;
      };
      const setContextId = (id: string): void => {
        runState.contextId = id;
      };

      /** Applies this stream's limit overrides to `runId`, before its start event. */
      const limitRun = (runId: string): void => {
        if (hasRunLimits) setRunLimits(plane, runId, runLimits);
      };

      /** From its start event on, the (first) run is the stream's: resumes and cancels find it. */
      const ownRun = (): void => {
        if (liveRun) return;
        const meta = { runId: runState.runId, contextId: runState.contextId };
        liveRun = {
          plane,
          run: trackRun(plane, meta),
          meta,
          principalId,
          streams: 1,
          changed: Deferred.makeUnsafe<void>(),
        };
        liveRuns.add(liveRun);
        closeCounted = runStreams(plane).open();
      };

      /** Makes the request's principal the owner of the run; one of someone else is off-limits. */
      const claim = (meta: RunMeta): void => {
        // Stopped since the request came in: nothing may start any more.
        app?.assertRunning();
        if (!claimRun(plane, meta, principal)) {
          throw new ExposeAuthError('Forbidden: the run belongs to another principal', 403);
        }
      };

      /**
       * Refuses (a 400, `ExposeValidationError`) a start event `plane.publish` would refuse for its
       * payload, before its run is claimed or traced: the request never started a run. `at`: the
       * payload's place in the request, for the issues.
       */
      const refuseInvalid = (envelope: Envelope, at: string): void => {
        const accepted = acceptPublish(plane, envelope);
        if (Result.isSuccess(accepted)) return;
        runState.refused = true;
        const { failure } = accepted;
        const issues =
          failure instanceof NonJsonPayloadError
            ? [
                {
                  path: failure.path,
                  message:
                    `${failure.found} is not JSON-compatible: events are stored as JSON, ` +
                    'encoded with their schema',
                },
              ]
            : failure.issues;
        throw new ExposeValidationError(underPath(at, issues));
      };

      const emitStartEvent = (opts: {
        contextId: string;
        runId: string;
        event: { name: string; payload: unknown };
      }): void => {
        // The runtime's own names are never a start event (e.g. a client-chosen name forwarded).
        if (isReservedEventName(opts.event.name)) {
          runState.refused = true;
          throw new ExposeValidationError([
            {
              path: 'name',
              message:
                `${JSON.stringify(opts.event.name)} is reserved: names starting with "m4trix:" ` +
                'belong to events the runtime publishes itself.',
            },
          ]);
        }
        // Server code hands over a value: checked against the schema of an event the network knows.
        const def = eventDefFor(opts.event.name);
        let eventPayload = opts.event.payload;
        if (def) {
          try {
            eventPayload = checkStartPayload(def, opts.event.payload);
          } catch (error) {
            runState.refused = true;
            throw error;
          }
        }
        const meta: EventMeta = {
          ...withPrincipal({ runId: opts.runId, contextId: opts.contextId }),
          eventId: crypto.randomUUID(),
        };
        const envelope: Envelope = {
          name: opts.event.name,
          meta,
          payload: eventPayload,
        };
        refuseInvalid(envelope, '');
        claim({ runId: opts.runId, contextId: opts.contextId });
        runState.startId ??= sseEventId(meta);
        if (!tracedRunStarted) {
          runState.runId = opts.runId;
          runState.contextId = opts.contextId;
        }
        ownRun();
        limitRun(opts.runId);
        startTracedRun()
          .then(async () => {
            // Cancelled before it began (a slow `onRunStart`): nothing may follow a run's end.
            if (plane.getRunOutcome(opts.runId)) return;
            await Effect.runPromise(plane.publish(targetChannel, envelope));
          })
          .catch(() => {});
      };

      // Subscribe to first channel before emitting (so we don't miss agent output). Once this
      // stream owns a run, other runs' events are not queued for it, so a slow reader only
      // holds back its own run (and those it has begun, if it streams them) on a shared plane.
      const dequeue = yield* plane.subscribe(
        firstChannel,
        (envelope) =>
          envelope.meta.principalId === principalId &&
          (!liveRun || isStreamed(plane, envelope, liveRun.meta.runId)),
      );

      /**
       * Waits while the run goes on and some stream of it (a resumed one) is read; returns once
       * the run ended, or once no stream was read for `reconnectWindow`.
       */
      const awaitReconnects = (live: LiveRun): Effect.Effect<void> =>
        Effect.gen(function* () {
          const ended = live.run.awaitEnd.pipe(Effect.as('ended' as const));
          while (!live.run.outcome()) {
            const changed = Deferred.await(live.changed).pipe(Effect.as('changed' as const));
            const next =
              live.streams > 0
                ? yield* Effect.raceFirst(changed, ended)
                : yield* Effect.raceAll([
                    changed,
                    ended,
                    Effect.sleep(Duration.millis(reconnectMillis)).pipe(
                      Effect.as('expired' as const),
                    ),
                  ]);
            if (next === 'expired') return;
          }
        });

      // Once the stream stops being read (or setup fails), its run, if still going, is cancelled:
      // at once, or after `reconnectWindow` without a resumed stream. The subscription shuts down
      // first so a stream nobody reads cannot block the run-end event.
      const closeStream = Effect.gen(function* () {
        // The reading side of a queue only: a `Dequeue` has no `shutdown` of its own.
        yield* Queue.shutdown(dequeue as Queue.Queue<Envelope>);
        if (!liveRun) return;
        const { run } = liveRun;
        const reason = signal?.aborted ? 'client-abort' : 'stream-closed';
        changeStreams(liveRun, -1);
        if (reconnectMillis > 0) yield* awaitReconnects(liveRun);
        yield* run.cancel(reason);
        // Ended by someone else (its agents, a cancel): its agents must settle before this
        // request's scope and trace close, and its end must be stored before the request is over.
        yield* run.awaitConcluded;
      });

      return yield* Effect.gen(function* () {
        if (onRequest) {
          yield* Effect.tryPromise(() =>
            Promise.resolve(
              onRequest({
                setRunId,
                setContextId,
                emitStartEvent,
                req,
                principal,
                payload,
              }),
            ),
          );
        } else if (startEvent) {
          const envelope: Envelope = {
            name: startEvent.name,
            meta: {
              ...withPrincipal({ runId: runState.runId, contextId: runState.contextId }),
              eventId: crypto.randomUUID(),
            },
            payload: startEvent.payload,
          };
          refuseInvalid(envelope, startEvent.at);
          yield* Effect.promise(startTracedRun);
          claim({ runId: runState.runId, contextId: runState.contextId });
          runState.startId = sseEventId(envelope.meta);
          ownRun();
          limitRun(runState.runId);
          yield* plane.publish(targetChannel, envelope);
        }
        yield* Effect.promise(startTracedRun);

        const run = liveRun?.meta;
        if (run) {
          yield* Effect.forkScoped(plane.superviseRun(run, { idleTimeout, maxDuration }));
        } else {
          closeCounted = runStreams(plane).open();
        }

        const stream = createExposedStream({
          // Live events leave in their wire form: what a resumed stream replays from the store.
          // A stream without a run of its own ends with the app.
          take: () => takeWireEvent(plane, dequeue, !run),
          signal,
          eventFilter,
          runId: run?.runId,
          // What came before the stream had its run is still in the queue.
          isOfStream:
            run && (children ? createTreeFilter(run.runId) : (e) => e.meta.runId === run.runId),
          idOf: idOfOn(plane),
          startId: run ? runState.startId : undefined,
        });
        if (consumer) {
          return yield* Effect.tryPromise(() => consumer(stream));
        }
        return stream;
      }).pipe(Effect.ensuring(closeStream));
    }).pipe(
      Effect.tapError((e) =>
        Effect.sync(() => {
          runState.error = e instanceof Error ? e : new Error(String(e));
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (liveRun) liveRuns.delete(liveRun);
        }),
      ),
      Effect.ensuring(
        Effect.promise(async () => {
          // A request that failed before its run started still gets a (failed) trace, unless
          // it was refused as invalid.
          if (runState.error && !runState.refused) startTracedRun();
          if (tracedRunStarted && tracedRun) {
            await tracedRunStarted;
            const outcome = liveRun?.run.outcome();
            await networkTracer.onRunEnd(tracedRun, runState.error ?? outcomeError(outcome), {
              status: runState.error ? 'error' : outcomeTraceStatus(outcome),
            });
          }
          await networkTracer.flush();
        }),
      ),
      Effect.ensuring(Effect.sync(() => closeCounted?.())),
    );

    const runnable = tracingLayer
      ? program.pipe(Effect.provide(tracingLayer), Effect.scoped)
      : program.pipe(Effect.scoped);
    const exit = await Effect.runPromiseExit(runnable);
    if (Exit.isSuccess(exit)) return exit.value;
    // A refused run (403) or start event (400) reaches adapters as the typed error it is.
    throw exposeErrorIn(exit.cause) ?? Cause.squash(exit.cause);
  };

  /**
   * A reconnected stream (`Last-Event-ID` = `position`): replays the run's durable events of this
   * stream's channel after `position` from the store, in the namespace of the request's principal,
   * then streams the run live while it goes on here, else ends with its run-end event. Starts and
   * publishes nothing. `ExposeRunNotFoundError` when the principal has no such run or position.
   */
  const resumeStream = async (
    position: string,
    req: ExposeRequest,
    principal: Principal | undefined,
    consumer?: (stream: ExposedStream) => Promise<unknown>,
  ): Promise<unknown> => {
    const target = parseSseEventId(position);
    if (!target) throw new ExposeRunNotFoundError();
    const { runId, contextId } = target;
    const principalId = principal?.id;
    const channel = channels[0];
    if (!channel) throw new Error('expose: no channels to subscribe to');
    const channelDef = network.getChannels().get(channel);

    /** The plane running the run for this principal right now, if any. */
    const findLive = (): { plane: EventPlane; live?: LiveRun } | undefined => {
      const live = findLiveRuns(runId, principalId)
        .filter((run) => run.meta.contextId === contextId)
        .pop();
      if (live) return { plane: live.plane, live };
      return providedPlane && findOnPlane(runId, principalId)
        ? { plane: providedPlane }
        : undefined;
    };

    /** True for stored events this stream would have carried (see `StoredEvent.channels`). */
    const onStream = (event: StoredEvent): boolean => {
      if (isEndOf(runId, event)) return true;
      // Published to no channel, whatever the store kept: never streamed.
      if (isFoldCheckpointEvent(event)) return false;
      const onChannel = event.channels
        ? event.channels.includes(channel)
        : // Stored without channels: lifecycle events, and agents' events the channel accepts.
          isRunLifecycleEnvelope(event) ||
          ((event.meta.depth ?? 0) > 0 &&
            (!channelDef || channelAcceptsEvent(channelDef, event.name)));
      return onChannel && (!eventFilter?.length || eventFilter.includes(event.name));
    };

    const program = Effect.gen(function* () {
      const running = findLive();
      // Subscribed before reading the store, so nothing published in between is missed.
      const dequeue = running
        ? yield* running.plane.subscribe(
            channel,
            (envelope) =>
              envelope.meta.principalId === principalId &&
              isStreamed(running.plane, envelope, runId),
          )
        : undefined;
      const live = running?.live;
      if (live) {
        changeStreams(live, 1);
        yield* Effect.addFinalizer(() => Effect.sync(() => changeStreams(live, -1)));
      }
      if (running) {
        const close = runStreams(running.plane).open();
        yield* Effect.addFinalizer(() => Effect.sync(close));
      }

      const stored = yield* Effect.promise(() =>
        readReplay({
          readRun: (run) =>
            store.readRun(storeKeyOf({ contextId: run.contextId, principalId }), run.runId),
          run: { runId, contextId },
          position: target.eventId,
          children,
        }),
      );
      if (!stored) throw new ExposeRunNotFoundError();

      const replay = stored.events.filter(onStream).map(toEnvelope);
      // A stream of an ended run always ends with its run-end event, even resumed right at it.
      if (isRunEndEnvelope(stored.position)) replay.push(toEnvelope(stored.position));
      const ended = replay.some((event) => isEndOf(runId, event));

      const meta: EventMeta = {
        runId,
        contextId,
        ...(principalId !== undefined && { principalId }),
      };
      let streamPlane = running?.plane;
      if (!ended && !running) {
        // Not running here and never ended in the store: end the stream (only) with what is known.
        const outcome = providedPlane?.getRunOutcome(runId);
        const trailer = outcome ? runEndEnvelope(meta, outcome) : runUnavailableEnvelope(meta);
        synthetic.add(trailer);
        replay.push(trailer);
        streamPlane = providedPlane;
      }

      const stream = createExposedStream({
        replay,
        // The run goes on here: its live events follow, in their wire form like the replay.
        take:
          !ended && running && dequeue ? () => takeWireEvent(running.plane, dequeue) : undefined,
        seen: stored.seen,
        signal: req.request?.signal,
        eventFilter,
        runId,
        idOf: idOfOn(streamPlane),
      });
      if (consumer) return yield* Effect.tryPromise(() => consumer(stream));
      return stream;
    });

    const exit = await Effect.runPromiseExit(program.pipe(Effect.scoped));
    if (Exit.isSuccess(exit)) return exit.value;
    throw exposeErrorIn(exit.cause) ?? Cause.squash(exit.cause);
  };

  const authorize = async (req: ExposeRequest): Promise<Principal | undefined> => {
    if (!auth) return undefined;
    const result = await auth(req);
    if (!result.allowed) {
      throw new ExposeAuthError(result.message ?? 'Unauthorized', result.status ?? 401);
    }
    if (result.principal !== undefined) assertPrincipal(result.principal, 'expose auth');
    return result.principal;
  };

  const api = {
    protocol: 'sse',
    logger,
    authorize,
    cancel: (runId, cancelOptions) =>
      cancelRunningRuns(network as AgentNetwork, runId, cancelOptions),
    reply: (to, event, replyOptions) =>
      replyToRun(network as AgentNetwork, to, event, replyOptions),
    createStream: (async (
      req: ExposeRequest,
      consumer?: (stream: ExposedStream) => Promise<unknown>,
    ) => createStream(req, await authorize(req), consumer)) as StreamFactory,
    ...createInboundPublisher({ plane: providedPlane, network, channels: [...channels] }),
    ...(providedPlane ? { plane: providedPlane } : {}),
  } satisfies SseProxyHandle;

  return api;
}

/**
 * @internal `network.expose(consumer)`, whose requests get a plane each, and with `app`
 * `app.expose(consumer)`, whose requests share the app's.
 */
export function expose<TDeps extends DependencyLayerDef<string, unknown, S.Constraint>>(
  network: AgentNetwork<TDeps>,
  consumer: ProxyConsumer<TDeps>,
  app?: AppHost,
): InteractiveProxyHandle {
  if (consumer._tag === 'BuiltinProxyConsumer' && consumer.kind === 'sse') {
    const channels = resolveChannelsForProxyKind(network, 'sse', consumer.options.channel);
    return createInteractiveStream(network, channels, consumer.options, app);
  }

  if (consumer._tag === 'CustomProxyConsumer') {
    const channels = resolveChannelsForProxyKind(network, consumer.kind, consumer.options.channel);
    return consumer.expose(
      createProxyExposeContext({
        network,
        channels,
        options: consumer.options,
        plane: app?.plane,
        createInteractiveStream: (opts) => createInteractiveStream(network, channels, opts, app),
      }),
    );
  }

  throw new Error('expose: unsupported proxy consumer');
}

/** Why a request was refused: errors with an HTTP status, which adapters answer it with. */
type ExposeError =
  | ExposeAuthError
  | ExposeValidationError
  | ExposeRunNotFoundError
  | NetworkStoppedError;

/** The `ExposeError` that failed a request, also when user code (`onRequest`) let it through. */
function exposeErrorIn(cause: Cause.Cause<unknown>): ExposeError | undefined {
  const isExposeError = (e: unknown): e is ExposeError =>
    e instanceof ExposeAuthError ||
    e instanceof ExposeValidationError ||
    e instanceof ExposeRunNotFoundError ||
    e instanceof NetworkStoppedError;
  for (const reason of cause.reasons) {
    const failure = Cause.squash(Cause.fromReasons([reason]));
    if (isExposeError(failure)) return failure;
    // What `onRequest` rejects with is the `cause` of an `UnknownError`.
    const wrapped = (failure as { cause?: unknown } | null)?.cause;
    if (isExposeError(wrapped)) return wrapped;
  }
  return undefined;
}

/** Thrown when auth denies the request */
export class ExposeAuthError extends Error {
  constructor(
    message: string,
    public readonly status: number = 401,
  ) {
    super(message);
    this.name = 'ExposeAuthError';
  }
}

/** JSON body of a 400 response for a request `expose()` refused (see `ExposeValidationError`). */
export type ExposeValidationErrorBody = {
  readonly error: 'invalid_request';
  readonly issues: ReadonlyArray<ValidationIssue>;
};

/**
 * Thrown (by `createStream`) when a request's payload is malformed JSON or does not match the
 * trigger event's schema, or when `emitStartEvent` is given an event its schema rejects or a
 * reserved `m4trix:` name (issue path `name`). Nothing
 * ran: no run, no agent, no trace. `FetchEndpoint` and `ExpressEndpoint` answer it with a 400 and
 * `toJSON()` as the body; custom proxies can do the same.
 */
export class ExposeValidationError extends Error {
  readonly _tag = 'ExposeValidationError' as const;
  readonly status = 400 as const;
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(issues: ReadonlyArray<ValidationIssue>) {
    super('Invalid request');
    this.name = 'ExposeValidationError';
    this.issues = issues;
  }

  /** The response body: `{ error: 'invalid_request', issues }`. */
  toJSON(): ExposeValidationErrorBody {
    return { error: 'invalid_request', issues: this.issues };
  }
}

/** JSON body of a 404 response for a resume `expose()` found nothing to resume. */
export type ExposeRunNotFoundErrorBody = { readonly error: 'run_not_found' };

/**
 * Thrown (by `createStream`) for a reconnect (`Last-Event-ID`) whose run or position the request's
 * principal does not have: an unknown or expired run, another principal's run (never told apart,
 * so run ids leak nothing), or an id not made by `sseEventId`. `FetchEndpoint` and
 * `ExpressEndpoint` answer it with a 404, which makes `EventSource` stop reconnecting.
 */
export class ExposeRunNotFoundError extends Error {
  readonly _tag = 'ExposeRunNotFoundError' as const;
  readonly status = 404 as const;

  constructor() {
    super('Run not found');
    this.name = 'ExposeRunNotFoundError';
  }

  /** The response body: `{ error: 'run_not_found' }`. */
  toJSON(): ExposeRunNotFoundErrorBody {
    return { error: 'run_not_found' };
  }
}

/** A stored event as the envelope a stream yields (without its storage-only `channels`). */
function toEnvelope(event: StoredEvent): Envelope {
  const { channels: _channels, ...envelope } = event;
  return envelope;
}
