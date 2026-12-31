import { Effect, Exit, Result, type Schema as S, Scope } from 'effect';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import type { AgentNetworkEventDef, EventMeta } from '../agent-network/agent-network-event.js';
import { type ConfiguredChannel, channelAcceptsEvent } from '../agent-network/channel.js';
import { isChildContext } from '../agent-network/child-context.js';
import type { Envelope, EventPlane, RunMeta } from '../agent-network/event-plane.js';
import {
  createEventPlane,
  inspectRun,
  isTransientEvent,
  runStreams,
  type StartedPlane,
  startAgents,
  wireEnvelope,
} from '../agent-network/event-plane.js';
import { idBefore, parseSseEventId, sseEventId } from '../agent-network/event-position.js';
import { storeKeyOf } from '../agent-network/history.js';
import { assertOpen, internalsOf, type TrackedRun } from '../agent-network/plane-internals.js';
import { isLeftByAll } from '../agent-network/readers-elsewhere.js';
import {
  cancelRunningRun,
  reachRun,
  replyToRun,
  type UnboundEvent,
} from '../agent-network/run-control.js';
import { NetworkStoppedError, SlowReaderError } from '../agent-network/run-errors.js';
import {
  DEFAULT_RECONNECT_WINDOW,
  isRunEndEnvelope,
  isRunLifecycleEnvelope,
  outcomeError,
  pickRunLimits,
  ReservedEventNameError,
  RunLifecycleEvent,
  runEndEnvelope,
  runUnavailableEnvelope,
} from '../agent-network/run-lifecycle.js';
import {
  type Recording,
  type RecordOptions,
  recordElsewhere,
  recordRun,
} from '../agent-network/run-log.js';
import { hasBegunHere } from '../agent-network/run-registry.js';
import {
  type ClaimedRun,
  pickTimeouts,
  principalMeta,
  type RunStarter,
} from '../agent-network/run-starter.js';
import type { RunElsewhere } from '../agent-network/runs-elsewhere.js';
import {
  type FirstRun,
  joinRun,
  ledgerKeyOf,
  type Started,
  startOnce,
} from '../agent-network/start-once.js';
import { NonJsonPayloadError } from '../agent-network/stored-payload.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import { wantedNames } from '../agent-network/wanted-events.js';
import { pickWhenBusy, type WhenBusy } from '../agent-network/when-busy.js';
import { isFoldCheckpointEvent } from '../context/fold-checkpoint.js';
import { assertLayersProvided, type DependencyLayerDef } from '../dependency-layer.js';
import { millisOf } from '../duration.js';
import { assertPrincipal, type Principal } from '../principal.js';
import { isTagged } from '../tagged.js';
import {
  guardNetworkTracer,
  noopNetworkTracer,
  tracerFailureLogger,
} from '../tracing/network-tracer.js';
import { acceptJson, InvalidEventError, type ValidationIssue } from '../validation.js';
import { beginsNothing, beginsWith, once } from './auth-context.js';
import { type ClientFailure, safeErrorMessage, tellClient } from './client-errors.js';
import { conversationStreams, toEnvelope } from './conversation-stream.js';
import {
  ExposeAuthError,
  ExposeNotAcceptableError,
  ExposeRunNotFoundError,
  ExposeValidationError,
  requestErrorIn,
} from './expose-errors.js';
import {
  createInboundPublisher,
  createProxyExposeContext,
  type InteractiveProxyHandle,
  type ProxyConsumer,
  resolveChannelsForProxyKind,
  type SseProxyConsumerOptions,
  type SseProxyHandle,
} from './proxy-consumer.js';
import { openChannel } from './read-channel.js';
import {
  assertAskedFor,
  assertReadAsJson,
  extractPayload,
  idempotencyKeyOf,
  idIssues,
  pickMaxBodyBytes,
  positionOf,
  signalOf,
} from './request-payload.js';
import { isEndOf, readReplay } from './run-tree.js';
import type {
  AcceptedRun,
  AuthContext,
  ExposedStream,
  ExposeRequest,
  OnRequestContext,
  SentEvent,
  StreamFactory,
  TriggerEvents,
} from './types.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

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

/** The event a request begins its run with, where no `onRequest` makes it. */
export async function readStartEvent(
  req: ExposeRequest,
  triggerEvents: TriggerEvents,
  maxBodyBytes: number,
): Promise<ReturnType<typeof startEventFromPayload>> {
  assertAskedFor(req);
  const payload = await extractPayload(req, maxBodyBytes);
  if (triggerEvents.length > 0) await assertReadAsJson(req, maxBodyBytes);
  return startEventFromPayload(triggerEvents, payload);
}

/** Runs code of the app: what it throws or rejects with is what this fails with, as it is. */
const runOwn = <A>(own: () => Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({ try: own, catch: (error) => error });

/** Has `onRequest` begin the runs of a request, which it can until it returns. */
async function letBegin(
  onRequest: (context: OnRequestContext<never>) => void | Promise<void>,
  context: OnRequestContext,
): Promise<void> {
  let hasReturned = false;
  try {
    await onRequest({
      ...context,
      payload: context.payload as never,
      emitStartEvent: (options) => {
        if (hasReturned) {
          throw new Error(
            'emitStartEvent: onRequest has returned, and a request begins its runs before that. ' +
              'Return the promise of whatever it waits for',
          );
        }
        context.emitStartEvent(options);
      },
    });
  } catch (error) {
    // The JSON is what the client sent.
    throw isTagged<InvalidEventError>(error, 'InvalidEventError') && error.fromJson
      ? new ExposeValidationError(error.issues)
      : error;
  } finally {
    hasReturned = true;
  }
}

/** The error for a start event nobody can start a run with, `at` that place in the request. */
function invalidStart(error: unknown, at: string): unknown {
  if (error instanceof InvalidEventError) {
    return new ExposeValidationError(underPath(at, error.issues));
  }
  if (error instanceof NonJsonPayloadError) {
    const message = `${error.found} is not JSON-compatible: events are stored as JSON, encoded with their schema`;
    return new ExposeValidationError(underPath(at, [{ path: error.path, message }]));
  }
  // The runtime's own names are never a start event (e.g. a client-chosen name forwarded).
  return error instanceof ReservedEventNameError
    ? new ExposeValidationError([{ path: 'name', message: error.message }])
    : error;
}

export { sseEventId };

/**
 * A stream of one run (with `runId`) or of everything on the channel, in their wire form: first
 * `replay`, then what is `live` (skipping events whose id is in `seen`), until `signal` aborts.
 * With a `runId` it ends after the run's own run-end lifecycle event.
 */
function createExposedStream(input: {
  live?: AsyncIterable<Envelope>;
  /** Makes the wire form of a live event, when the client takes it. */
  toWire?: (envelope: Envelope) => Envelope;
  signal?: AbortSignal;
  /**
   * The run it is about now: another one when that takes the event it was to begin with, or has begun
   * with the same key before (`TrackedRun.isDuplicate`).
   */
  runId?: () => string;
  replay?: readonly Envelope[];
  seen?: ReadonlySet<string>;
  idOf: (envelope: Envelope) => string | undefined;
  startId?: string;
  errorMessage: (failure: ClientFailure) => string;
  /** Whether the client gets the events of child runs. */
  children: boolean;
  toolFiles: boolean | undefined;
}): ExposedStream {
  const { live, toWire = (envelope) => envelope, signal, runId, replay = [], seen } = input;
  const { startId, errorMessage, children, toolFiles } = input;
  const told = (envelope: Envelope): Envelope =>
    tellClient(envelope, { errorMessage, children, toolFiles });

  const stream: ExposedStream = {
    ...(startId !== undefined && { startId }),
    errorMessage,
    async *[Symbol.asyncIterator](): AsyncIterableIterator<Envelope> {
      for (const envelope of replay) {
        if (signal?.aborted) return;
        yield told(envelope);
        if (runId && isEndOf(runId(), envelope)) return;
      }
      if (!live || signal?.aborted) return;

      const events = live[Symbol.asyncIterator]();
      // Ends a `next()` that is waiting, too.
      const giveUp = (): void => void events.return?.();
      signal?.addEventListener('abort', giveUp, { once: true });
      try {
        for (;;) {
          const next = await events.next();
          if (next.done || signal?.aborted) return;
          const { eventId } = next.value.meta;
          if (eventId !== undefined && seen?.has(eventId)) continue;
          yield told(toWire(next.value));
        }
      } catch (error) {
        // Too slow a reader has got what it gets; the plane has reported it.
        if (!(error instanceof SlowReaderError)) throw error;
      } finally {
        signal?.removeEventListener('abort', giveUp);
        giveUp();
      }
    },
  };
  // A position is one in the run itself (see `sseEventId`): what reads a channel has none.
  if (!runId) return stream;
  return {
    ...stream,
    get runId() {
      return runId();
    },
    idOf: (e) => (e.meta.runId === runId() ? input.idOf(e) : undefined),
  };
}

/** The stream of a request that began no run. */
const NOTHING: ExposedStream = { isEmpty: true, async *[Symbol.asyncIterator]() {} };

export function createInteractiveStream<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
>(
  network: AgentNetwork<TDeps>,
  channels: readonly ConfiguredChannel['name'][],
  options: SseProxyConsumerOptions<TDeps>,
  /** Without an app, every request gets a plane of its own. */
  app?: StartedPlane,
): SseProxyHandle {
  const {
    auth,
    onRequest,
    triggerEvents = [],
    tracingLayer = network.getTracingLayer(),
    reconnectWindow = DEFAULT_RECONNECT_WINDOW,
    children = false,
  } = options;
  const anyNetwork = network as unknown as AgentNetwork;
  const store = network.getBoundedStore();
  const { readers } = network.getRunRegistry();
  const logger = network.getLogger();
  // Checked once, up front: what is wrong here is a setup error, not a failed request.
  const caller = 'registerSSEStream';
  const reconnectMillis = millisOf(reconnectWindow, `${caller}: reconnectWindow`);
  const maxBodyBytes = pickMaxBodyBytes(options.maxBodyBytes, caller);
  const only = wantedNames(options, caller);
  /** What the runs have of their own that the handle starts. */
  const settings = {
    limits: pickRunLimits(options, caller),
    timeouts: pickTimeouts(options, caller),
    whenBusy: pickWhenBusy(options.whenBusy, caller),
    tracer:
      options.networkTracer &&
      guardNetworkTracer(options.networkTracer, tracerFailureLogger(logger)),
  };
  const errorMessage = safeErrorMessage(options.errorMessage, logger);
  const { toolFiles } = options;
  const layers = options.layers as Record<string, unknown> | undefined;
  // An app has its layers.
  if (!app) assertLayersProvided(network.getDependencyLayers(), layers);
  /**
   * True when a request starts a run. On an app, one that says nothing about it (no `onRequest`,
   * no `triggerEvents`) reads what is published to the channel.
   */
  const startsRuns = !app || onRequest !== undefined || triggerEvents.length > 0;

  const [channel] = channels;
  if (!channel) throw new Error('expose: no channels to subscribe to');
  // Start events go to the main channel: it must accept the triggers.
  const main = network.getMainChannel();
  for (const def of triggerEvents) {
    if (main && !channelAcceptsEvent(main, def.name)) {
      throw new Error(
        `expose: trigger event "${def.name}" is not accepted by channel "${main.name}" (channel.events([...]))`,
      );
    }
  }
  /** Makes the events known that only the handle names. */
  const expectTriggers = ({ plane }: StartedPlane): void =>
    internalsOf(plane).expectEvents(triggerEvents);
  if (app) expectTriggers(app);

  /** A plane for one request, with the network's agents, until the scope closes. */
  const ownPlane = Effect.gen(function* () {
    const networkTracer =
      settings.tracer ??
      guardNetworkTracer(
        network.getNetworkTracer() ?? noopNetworkTracer,
        tracerFailureLogger(logger),
      );
    const plane = yield* createEventPlane({ network: anyNetwork, store, networkTracer });
    const starter = yield* startAgents(anyNetwork, plane, {
      networkTracer,
      layers,
      // Also those of the runs its runs begin.
      timeouts: settings.timeouts,
    });
    const started = { plane, starter };
    expectTriggers(started);
    return started;
  });

  const isWanted = ({ name }: Pick<Envelope, 'name'>): boolean =>
    !only?.length || only.includes(name);
  const channelDef = network.getChannels().get(channel);
  /** Whether streams have the event, by the `channels` it was published to (see `StoredEvent`). */
  const carries = (event: Pick<StoredEvent, 'name' | 'meta' | 'channels'>): boolean => {
    // Published to no channel, whatever the store kept: never streamed.
    if (isFoldCheckpointEvent(event)) return false;
    const onChannel = event.channels
      ? event.channels.includes(channel)
      : // Stored without channels: lifecycle events, and agents' events the channel accepts.
        isRunLifecycleEnvelope(event) ||
        ((event.meta.depth ?? 0) > 0 &&
          (!channelDef || channelAcceptsEvent(channelDef, event.name)));
    return onChannel && isWanted(event);
  };
  /**
   * What a stream of the run `meta` sends, which `record` records. It counts as one of the run's until
   * the scope closes, and as one of the run that takes the event it was to begin with. `run`: in this
   * process. `plane`: that of the run, or of the app.
   */
  const streamOfRecorded = (
    {
      plane,
      run,
      meta,
    }: Pick<FirstRun, 'run'> & {
      readonly plane: EventPlane | undefined;
      readonly meta: EventMeta;
    },
    record: (options: RecordOptions) => Recording,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        /** Those that came from the store. */
        const inWireForm = new WeakSet<Envelope>();
        const { log, recorded, stop } = record({
          children,
          accepts: (envelope, channels) =>
            isWaitOf(meta.runId, envelope) || carries({ ...envelope, channels }),
          fromStore: (event) => {
            const envelope = toEnvelope(event);
            inWireForm.add(envelope);
            return envelope;
          },
          onElsewhere: network.getRunPlaces().readers?.open,
        });
        const leave = readers.open(meta);
        let close = plane && runStreams(plane).open(meta.runId);
        run?.steerer?.onMove((taker) => (isStored) => {
          if (!isStored || !close) return;
          close();
          close = runStreams(taker.plane).open(taker.meta.runId);
        });
        const release = (): void => {
          stop();
          leave();
          close?.();
          close = undefined;
        };
        return { log, recorded, inWireForm, release };
      }),
      ({ release }) => Effect.sync(release),
    ).pipe(
      Effect.map(({ log, recorded, inWireForm }) => ({
        // Without `children` it has none of theirs.
        live: log.read(undefined, { children: true }),
        // Live events leave in their wire form: what a resumed stream replays from the store.
        toWire: (envelope: Envelope) => {
          const { plane } = recorded();
          return !plane || inWireForm.has(envelope) ? envelope : wireEnvelope(plane, envelope);
        },
        runId: () => recorded().meta.runId,
      })),
    );
  /** That of `run`, from now on. */
  const streamOf = (plane: EventPlane, run: TrackedRun, meta: EventMeta) =>
    streamOfRecorded({ plane, run, meta }, (options) => recordRun(plane, run, meta, options));
  /** That of a run in another process, from the first event on that is not among `seen`. */
  const streamOfElsewhere = (elsewhere: RunElsewhere, meta: EventMeta, seen: ReadonlySet<string>) =>
    streamOfRecorded({ plane: app?.plane, run: undefined, meta }, (options) =>
      recordElsewhere(app?.plane, elsewhere, meta, { ...options, seen }),
    );
  /** That of a run which an earlier request began, from its first event on. */
  const streamOfFirst = (first: FirstRun, principal: Principal | undefined) => {
    const meta = { ...first.meta, ...principalMeta(principal) };
    return Effect.map(streamOfRecorded({ ...first, meta }, first.record), (ofRun) => ({
      ...ofRun,
      idOf: idOfOn(first.plane),
      startId: startIdOf(first.plane, first.meta, first.startId, ofRun.runId()),
    }));
  };
  /**
   * The position a client has before it gets an event of the run `runId`, which has the event that
   * `asked` was to begin with.
   */
  const startIdOf = (plane: EventPlane, asked: RunMeta, eventId: string, runId: string): string => {
    const { queuedAs, neverBegan } = inspectRun(plane, asked.runId) ?? {};
    // Its event is not stored yet, or never will be.
    return queuedAs || neverBegan
      ? idBefore({ ...asked, eventId })
      : (sseEventId({ ...asked, runId, eventId }) as string);
  };
  const idOfOn =
    (plane: EventPlane | undefined) =>
    (envelope: Envelope): string | undefined => {
      const { name, meta } = envelope;
      if (!plane || !isTransientEvent(plane, name)) return sseEventId(meta);
      const eventId = isWaitOf(meta.runId, envelope)
        ? inspectRun(plane, meta.runId)?.startId
        : undefined;
      return eventId === undefined ? undefined : idBefore({ ...meta, eventId });
    };

  /** What a request may have to say of the run it is answered with. */
  type Answered = {
    readonly meta: RunMeta;
    /** Its run, when it has begun that itself. */
    readonly own?: ClaimedRun;
  };
  /** A run that a request asks for. */
  type Start = {
    readonly meta: RunMeta;
    /** The key of the request that it counts for, if that is the client's (see `nth`). */
    readonly isKeySent: boolean;
    /** The run, while it is the request's own: it ends with that. */
    readonly own: { run?: ClaimedRun | undefined };
    readonly started: Promise<Started<ClaimedRun>>;
  };

  /**
   * Answers a request with `answer`, which gets the stream of the run it has begun, or goes on with,
   * and the first one if it has begun some. `isAlone`: the run is to go on without the request.
   */
  const answerRequest = async (
    sent: ExposeRequest,
    { isAlone }: { readonly isAlone: boolean },
    answer: (stream: ExposedStream, run?: Answered) => Promise<unknown>,
  ): Promise<unknown> => {
    const position = isAlone ? undefined : positionOf(sent);
    /** Of a run whose start event names none. */
    const ids = {
      runId: sent.runId ?? crypto.randomUUID(),
      contextId: sent.contextId ?? crypto.randomUUID(),
    };
    /** Those that nobody has chosen. */
    const made = new Set([
      ...(sent.runId === undefined ? [ids.runId] : []),
      ...(sent.contextId === undefined ? [ids.contextId] : []),
    ]);
    // What is asked about it knows which run that would be.
    const req: ExposeRequest = position ? sent : { ...sent, ...ids };
    const readStart = once(async () => {
      if (onRequest) {
        throw new Error(
          'auth: event() cannot tell what onRequest will make of the request. Decide in onRequest, ' +
            'which gets the principal and the payload, and throw an ExposeAuthError there',
        );
      }
      return readStartEvent(req, triggerEvents, maxBodyBytes);
    });
    const principal = await authorize(
      req,
      startsRuns && !position ? beginsWith(readStart) : beginsNothing,
    );
    // A reconnect resumes its run: nothing is validated, published or started.
    if (position) return resumeStream(position, req, principal, answer);
    if (isAlone && !app) throw new ExposeNotAcceptableError();
    // Validated before anything runs: a refused request starts no run, agent or trace.
    if (app) assertOpen(app.plane);
    if (onRequest) assertAskedFor(req);
    const startEvent = startsRuns && !onRequest ? await readStart() : undefined;
    // What the start event was made of has been read.
    const payload = startEvent ? {} : await extractPayload(req, maxBodyBytes);
    const signal = signalOf(req);

    const program = Effect.gen(function* () {
      const { plane, starter } = app ?? (yield* ownPlane);
      /** The runs the request asks for. Its stream is about the first. */
      const starts: Start[] = [];
      let isStreaming = false;

      /** Why a run ends that nobody reads any more. */
      const reasonToEnd = () => (signal?.aborted ? 'client-abort' : 'stream-closed');
      /** Has the run end when it has its turn, if nobody has read its conversation for a while. */
      const endUnread = (run: TrackedRun, conversation: EventMeta): void => {
        const watch = readers.watch(conversation);
        run.endAtStart(() => {
          if (!watch.isUnreadFor(reconnectMillis)) return undefined;
          if (!network.getRunPlaces().tails) return reasonToEnd();
          // The store is shared: somebody may read the conversation in another process.
          return isLeftByAll(store, conversation).then((isLeft) =>
            isLeft ? reasonToEnd() : undefined,
          );
        });
        Effect.runFork(Effect.map(run.awaitTurn, watch.stop));
      };

      const streaming = Effect.gen(function* () {
        const scope = yield* Effect.scope;
        let ofRun: Effect.Success<ReturnType<typeof streamOf>> | undefined;
        /** The runs go on for as long as `onRequest` does: it may have more for them. */
        let letGo: Array<() => void> | undefined = [];
        /** Begins a run, or throws; `at`: the place of the event's payload in the request. */
        const start = (event: UnboundEvent, meta: typeof ids, at: string): void => {
          if (starts.some((other) => other.meta.runId === meta.runId)) {
            throw new Error(
              `emitStartEvent: this request has begun run "${meta.runId}" already, and a run begins ` +
                'with one event. Give the second a runId of its own, or publish it into the run, with ' +
                'publish(event, { meta: { runId, contextId } }) of what expose() returned',
            );
          }
          const others = starts.filter((other) => other.meta.contextId === meta.contextId);
          const isMade = made.has(meta.contextId);
          const checked = checkStart(starter, event, principal, at, {
            ids: meta,
            made: { runId: made.has(meta.runId), contextId: isMade && others.length === 0 },
            // Of one that was made for the request, nobody has to be asked.
            whenBusy: isMade ? 'queue' : settings.whenBusy,
            // On a stream they end with the first one: if they waited for it, none would begin.
            together: others.map((other) => other.meta.runId),
          });
          const { key, isSent: isKeySent } = keyOf(req, checked.event);
          const idempotencyKey =
            key &&
            ledgerKeyOf(
              key,
              isMade ? undefined : meta.contextId,
              // The key that a client sends is that of the request, whose runs come in this order.
              isKeySent ? starts.filter((other) => other.isKeySent).length : undefined,
            );
          const isFirst = starts.length === 0;
          const own: Start['own'] = {};
          const inNetwork = { network: anyNetwork, plane, starter };
          const started = startOnce(inNetwork, { ...checked, idempotencyKey }, (run) => {
            own.run = run;
            letGo?.push(run.run.hold());
            endUnread(run.run, { ...run.meta, ...principalMeta(principal) });
            if (isFirst) {
              ofRun = Effect.runSync(
                Scope.provide(
                  streamOf(plane, run.run, { ...run.meta, ...principalMeta(principal) }),
                  scope,
                ),
              );
            }
            return run;
          });
          // Whether it was refused is asked below, when `onRequest` has returned.
          started.catch(() => {});
          starts.push({ meta, isKeySent, own, started });
        };
        if (startEvent) start(startEvent, ids, startEvent.at);
        if (onRequest) {
          yield* runOwn(() =>
            letBegin(onRequest, {
              setRunId: (runId) => {
                ids.runId = runId;
              },
              setContextId: (contextId) => {
                ids.contextId = contextId;
              },
              emitStartEvent: ({ event, runId = ids.runId, contextId = ids.contextId }) =>
                start(event, { runId, contextId }, ''),
              req,
              principal,
              payload,
            }),
          );
          if (starts.length === 0) return yield* runOwn(() => answer(NOTHING));
        }
        for (const release of letGo) release();
        letGo = undefined;

        // From here on the client may come back to the first: that has begun, or waits. When one of
        // them is refused, so is the request.
        const firsts: Array<FirstRun | undefined> = [];
        for (const { own, started } of starts) {
          const result = yield* runOwn(() => started);
          const first = 'first' in result ? result.first : undefined;
          if (first) own.run = undefined;
          firsts.push(first);
        }
        const [first] = firsts;
        isStreaming = starts.length > 0;
        const common = { signal, errorMessage, children, toolFiles };
        if (first) {
          const ofFirst = yield* streamOfFirst(first, principal);
          const stream = createExposedStream({ ...common, ...ofFirst });
          return yield* runOwn(() => answer(stream, first));
        }
        const own = starts[0]?.own.run;
        // When an app stops, some runs end before their event is stored. Only then it is known which.
        if (own?.run.outcome()?.status === 'cancelled') yield* own.run.awaitConcluded;
        const stream = createExposedStream({
          ...common,
          // A stream without a run of its own ends with the app.
          ...(ofRun ?? {
            live: yield* openChannel(plane, channel, {
              accepts: (envelope) =>
                // The request's namespace: it only sees events of its own principal.
                envelope.meta.principalId === principal?.id &&
                (children || !isOfChild(envelope.meta)) &&
                isWanted(envelope),
              signal,
            }),
          }),
          idOf: idOfOn(plane),
          startId:
            own &&
            ofRun &&
            startIdOf(plane, own.meta, own.event.meta.eventId as string, ofRun.runId()),
        });
        return yield* runOwn(() => answer(stream, own && { meta: own.meta, own }));
      });

      /**
       * Once the stream stops being read (or nothing came of it), the runs still going are
       * cancelled: at once, or when the streamed one had no other stream for `reconnectWindow`.
       * Without a stream, or with that of a run of an earlier request, none is about the others:
       * each has that window for itself. For one that waits it begins when it has its turn (see
       * `endUnread`). Waits until they are over, in every respect.
       */
      const endRuns = Effect.suspend(() => {
        const reason = reasonToEnd();
        const cancel = ({ run, carriedOut }: ClaimedRun) =>
          Effect.andThen(run.cancel(reason), carriedOut);
        /** Until the run is over or has no reader any more. */
        const whileRead = ({ run, meta }: ClaimedRun) =>
          Effect.andThen(
            run.awaitTurn,
            Effect.raceFirst(
              run.awaitEnd,
              runStreams(plane).awaitAbandoned(meta.runId, reconnectMillis),
            ),
          );
        const each = <A>(end: (run: ClaimedRun) => Effect.Effect<A>) =>
          Effect.forEach(
            starts,
            ({ own, started }) =>
              Effect.gen(function* () {
                if (own.run) yield* end(own.run);
                // One that had to look for an earlier one may have begun since.
                yield* Effect.promise(() => Promise.allSettled([started]));
                if (own.run) yield* end(own.run);
              }),
            { concurrency: 'unbounded', discard: true },
          );
        if (!isStreaming) return each(cancel);
        const streamed = starts[0]?.own.run;
        if (isAlone || !streamed) {
          return each((run) => Effect.andThen(whileRead(run), cancel(run)));
        }
        return Effect.andThen(whileRead(streamed), each(cancel));
      });
      /** What the store has to know of them is the work of this request, if that is all there is. */
      const settleRuns = Effect.suspend(() =>
        Effect.forEach(
          req.waitUntil ? starts : [],
          ({ own }) => own.run?.run.awaitSettled ?? Effect.void,
          { concurrency: 'unbounded', discard: true },
        ),
      );
      return yield* Effect.scoped(streaming).pipe(
        Effect.ensuring(endRuns),
        Effect.ensuring(settleRuns),
        // It may have found runs of a process that is gone, and tells of their end.
        Effect.ensuring(app ? Effect.void : starter.awaitIdle),
      );
    });

    // An app has its own.
    const runnable = tracingLayer && !app ? Effect.provide(program, tracingLayer) : program;
    return runRequest(req, runnable);
  };

  const createStream = (
    req: ExposeRequest,
    consumer: (stream: ExposedStream) => Promise<unknown>,
  ): Promise<unknown> => answerRequest(req, { isAlone: false }, (stream) => consumer(stream));

  const startRun = (req: ExposeRequest): Promise<AcceptedRun | undefined> =>
    new Promise((resolve, reject) => {
      answerRequest(req, { isAlone: true }, async ({ runId, startId }, run) => {
        if (run?.own) await assertBegun(run.own);
        resolve(run && { ...run.meta, ...(runId && { runId }), lastEventId: startId as string });
      }).catch(reject);
    });

  /** Throws why the run ended, if that was before the event it begins with was stored. */
  const assertBegun = async ({ meta, event, run }: ClaimedRun): Promise<void> => {
    const outcome = run.outcome();
    if (!outcome || run.steerer?.isTaken() || run.elsewhere()) return;
    // The app may have stopped while the store was still at it.
    await Effect.runPromise(run.awaitConcluded);
    const { principalId } = event.meta;
    const key = storeKeyOf({ contextId: meta.contextId, principalId });
    const stored = await store.readRun(key, meta.runId);
    if (stored.some(({ meta: { eventId } }) => eventId === event.meta.eventId)) return;
    const isShutDown = outcome.status === 'cancelled' && outcome.payload.reason === 'shutdown';
    throw isShutDown ? new NetworkStoppedError() : outcomeError(outcome);
  };

  /** Checks what a request is to start a run with. A wrong event is a 400. */
  const checkStart = (
    starter: RunStarter,
    event: UnboundEvent,
    principal: Principal | undefined,
    at: string,
    run: {
      readonly ids: { readonly runId: string; readonly contextId: string };
      /** Which of them nobody has chosen. */
      readonly made: { readonly runId: boolean; readonly contextId: boolean };
      readonly whenBusy: WhenBusy | undefined;
      /** Those that the request has begun in the conversation. */
      readonly together: readonly string[];
    },
  ) => {
    const { limits, timeouts, tracer } = settings;
    const { ids, made, whenBusy, together } = run;
    const issues = idIssues(ids);
    if (issues.length > 0) throw new ExposeValidationError(issues);
    try {
      return starter.check({
        caller: 'expose',
        event,
        options: { ...ids, ...limits, ...timeouts, principal, whenBusy },
        made,
        tracer,
        byRequest: true,
        together,
      });
    } catch (error) {
      throw invalidStart(error, at);
    }
  };

  /** The key with which a request begins a run with `event`, and whether that is the client's. */
  const keyOf = (
    req: ExposeRequest,
    { name, payload }: Envelope,
  ): { readonly key: string | undefined; readonly isSent: boolean } => {
    const own = options.idempotencyKey?.({ name, payload } as SentEvent);
    const key = own ?? idempotencyKeyOf(req);
    const issues = idIssues({ idempotencyKey: key });
    if (issues.length > 0) throw new ExposeValidationError(issues);
    return { key, isSent: own === undefined && key !== undefined };
  };

  /**
   * A reconnected stream (`Last-Event-ID` = `position`): replays the run's durable events of this
   * stream's channel after `position` from the store, in the namespace of the request's principal,
   * then streams the run while it goes on, live if that is here, and ends with its run-end event.
   * Starts and publishes nothing. `ExposeRunNotFoundError` when the principal has no such run or
   * position, or it is one in a child run, which no stream is about.
   *
   * Of a run that waits for its turn nothing is stored: its position is known in its own process only,
   * and so is its end when it never began. When another process began the same one meanwhile (see
   * `idempotencyKey`), it goes on with that, from its first event on.
   */
  const resumeStream = async (
    position: string,
    req: ExposeRequest,
    principal: Principal | undefined,
    consumer: (stream: ExposedStream) => Promise<unknown>,
  ): Promise<unknown> => {
    const target = parseSseEventId(position);
    if (!target) throw new ExposeRunNotFoundError();
    const { contextId } = target;
    const principalId = principal?.id;
    // While its event waited, its client could not know which run it would be in.
    const taker = network.getRunRegistry().whereTo(target.runId);
    const isTaken = taker?.contextId === contextId && taker.principalId === principalId;
    let { runId } = isTaken ? taker : target;
    /** True for stored events this stream would have carried. */
    const onStream = (event: StoredEvent): boolean => isEndOf(runId, event) || carries(event);
    const metaOf = (runId: string): EventMeta => ({
      runId,
      contextId,
      ...principalMeta(principal),
    });
    const readFrom = (runId: string) =>
      readReplay({
        readRun: (run) =>
          store.readRun(storeKeyOf({ contextId: run.contextId, principalId }), run.runId),
        run: { runId, contextId },
        position: target.eventId,
        children,
      });

    const common = { signal: signalOf(req), errorMessage, children, toolFiles };

    const program = Effect.gen(function* () {
      const registry = network.getRunRegistry();
      const waited = app && inspectRun(app.plane, runId);
      const isAtItsStart =
        waited?.startId === target.eventId &&
        waited.principalId === principalId &&
        waited.contextId === contextId;
      if (app && isAtItsStart && waited.earlier) {
        const { earlier } = waited;
        const running = registry.find(earlier.runId, principalId);
        const first = joinRun(app.plane, earlier, running, { principal });
        const ofFirst = yield* streamOfFirst(first, principal);
        const stream = createExposedStream({ ...common, ...ofFirst });
        return yield* runOwn(() => consumer(stream));
      }
      // On whichever plane it goes on, also while its end is being stored.
      const found = registry.find(runId, principalId);
      // One that has not begun has no position but its start: else it is another start with the id of
      // a run elsewhere, which is about to be told so.
      const isBegun = !found || hasBegunHere(found);
      const isIt =
        found?.meta.contextId === contextId &&
        (isBegun || inspectRun(found.plane, runId)?.startId === target.eventId);
      const running = isIt ? found : undefined;
      // Recorded before reading the store, so nothing published in between is missed.
      const ofRun = running && (yield* streamOf(running.plane, running.run, metaOf(runId)));
      const { queuedAs, startId } = (running && inspectRun(running.plane, runId)) ?? {};
      const plane = running?.plane ?? app?.plane;
      /** The run as this process knows it, if it is that of the request. */
      const inspectIt = () => {
        const known = plane && inspectRun(plane, runId);
        const isIt = known?.principalId === principalId && known?.contextId === contextId;
        return isIt ? known : undefined;
      };

      const read = yield* Effect.result(
        runOwn(async () => {
          let stored = await readFrom(runId);
          if (running) return { stored };
          const named = { runId, contextId, principalId };
          // A run of another process may have taken it.
          const taker =
            !stored &&
            target.isBefore &&
            (await network.getRunPlaces().takerOf(named, target.eventId));
          if (taker) {
            runId = taker.runId;
            stored = await readFrom(runId);
          }
          if (!stored) return {};
          const isEnded =
            inspectIt()?.outcome ||
            [stored.position, ...stored.events].some((it) => isEndOf(runId, it));
          // The store has no end of it: it goes on in another process, or did a moment ago.
          const elsewhere = isEnded
            ? undefined
            : await reachRun(network, app?.plane, { ...named, runId }, { isOver: true });
          return { stored, elsewhere };
        }),
      );
      if (Result.isFailure(read)) {
        // The id is what a client says it is.
        const which = JSON.stringify(target.runId);
        logger.error(`[m4trix] Could not read run ${which} for who came back to it:`, read.failure);
        // A stream that is over, so an `EventSource` comes back once more. An error for an answer
        // would keep it away for good.
        const over = createExposedStream({ ...common, runId: () => runId, idOf: () => undefined });
        return yield* runOwn(() => consumer(over));
      }
      const { stored, elsewhere } = read.success;
      const meta = metaOf(runId);
      const known = inspectIt();
      // Another run may have taken it since.
      const isAtStart = (known?.startId ?? startId) === target.eventId;
      if (stored ? isOfChild(stored.position.meta) : !isAtStart) {
        throw new ExposeRunNotFoundError();
      }

      const { position: at, events = [], seen = [] } = stored ?? {};
      const replay = [...(at && target.isBefore ? [at] : []), ...events]
        .filter(onStream)
        .map(toEnvelope);
      if (queuedAs) replay.unshift(queuedAs);
      // A stream of an ended run always ends with its run-end event, even resumed right at it.
      if (at && isRunEndEnvelope(at)) replay.push(toEnvelope(at));
      const goesOn = running !== undefined || elsewhere !== undefined;
      if (!goesOn && !replay.some((event) => isEndOf(runId, event))) {
        // Nobody has it, and it never ended in the store: end the stream (only) with what is known.
        const outcome = known?.outcome;
        replay.push(outcome ? runEndEnvelope(meta, outcome) : runUnavailableEnvelope(meta));
      }
      const live = elsewhere
        ? yield* streamOfElsewhere(elsewhere, meta, new Set(seen))
        : // The run goes on here: its live events follow, in their wire form like the replay.
          ofRun;

      const stream = createExposedStream({
        ...common,
        runId: () => runId,
        replay,
        ...live,
        // As far as the store was read, and what was said last of its turn.
        seen: new Set([...seen, queuedAs?.meta.eventId ?? '']),
        idOf: idOfOn(plane),
      });
      return yield* runOwn(() => consumer(stream));
    });
    return runRequest(req, program);
  };

  /** Runs what answers a request; rejects with why it was refused, as the typed error it is. */
  const runRequest = async (
    { waitUntil }: ExposeRequest,
    program: Effect.Effect<unknown, unknown, Scope.Scope>,
  ) => {
    let finish = (): void => {};
    // Before anything begins: what it throws refuses the request.
    waitUntil?.(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const exit = await Effect.runPromiseExit(Effect.scoped(program));
    finish();
    if (Exit.isSuccess(exit)) return exit.value;
    throw requestErrorIn(exit.cause);
  };

  const authorize = async (
    req: ExposeRequest,
    context: AuthContext,
  ): Promise<Principal | undefined> => {
    if (!auth) return undefined;
    const result = await auth(req, context);
    if (!result.allowed) {
      throw new ExposeAuthError(result.message ?? 'Unauthorized', result.status ?? 401);
    }
    if (result.principal !== undefined) assertPrincipal(result.principal, 'expose auth');
    return result.principal;
  };

  const api = {
    protocol: 'sse',
    logger,
    maxBodyBytes,
    authorize: (req) => authorize(req, beginsNothing),
    cancel: (runId, cancelOptions) =>
      cancelRunningRun(anyNetwork, runId, cancelOptions, app?.plane),
    reply: (to, event, replyOptions) => replyToRun(anyNetwork, to, event, replyOptions, app?.plane),
    createStream: createStream as StreamFactory,
    ...(startsRuns && { startRun }),
    createConversationStream: conversationStreams({
      network: anyNetwork,
      plane: app?.plane,
      authorize: (req) => authorize(req, beginsNothing),
      carries,
      children,
      errorMessage,
      toolFiles,
    }),
    ...createInboundPublisher({
      plane: app?.plane,
      network: anyNetwork,
      channels: [...channels],
      settings,
    }),
    ...(app && { plane: app.plane }),
  } satisfies SseProxyHandle;

  return api;
}

/**
 * `network.expose(consumer)`, whose requests get a plane each, and with `app`
 * `app.expose(consumer)`, whose requests share the app's.
 */
export function expose<TDeps extends DependencyLayerDef<string, unknown, S.Constraint>>(
  network: AgentNetwork<TDeps>,
  consumer: ProxyConsumer<TDeps>,
  app?: StartedPlane,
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

  throw new Error(
    'expose takes what registerSSEStream({ … }) returns, or the register(…) of a proxy kind',
  );
}

/** Of a run that was begun in another one, whether it is a part of that one or was detached. */
const isOfChild = ({ parentRunId, contextId }: EventMeta): boolean =>
  parentRunId !== undefined || isChildContext(contextId);

/** True for the word that the run `runId` itself waits for its turn. */
const isWaitOf = (runId: string, { name, meta }: Envelope): boolean =>
  name === RunLifecycleEvent.queued && meta.runId === runId;
