import { Effect, type Layer, Result, Schema as S } from 'effect';
import type * as Duration from 'effect/Duration';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import {
  type AgentNetworkEventDef,
  type EventMeta,
  EventMetaSchema,
  isQuestion,
} from '../agent-network/agent-network-event.js';
import { channelHasProxy, type ProxyDef, type ProxyDirection } from '../agent-network/channel.js';
import {
  acceptPublish,
  acceptWire,
  type Envelope,
  type EventPlane,
} from '../agent-network/event-plane.js';
import { assertGivenIds } from '../agent-network/given-ids.js';
import { publishOutside, type RunSettings } from '../agent-network/plane-internals.js';
import {
  type ActingPrincipal,
  findRunning,
  publishIntoRun,
  type ReplyTarget,
  reachRun,
  toSend,
} from '../agent-network/run-control.js';
import {
  isReservedEventName,
  ReservedEventNameError,
  type RunLimitOptions,
} from '../agent-network/run-lifecycle.js';
import type { RunTimeouts } from '../agent-network/run-options.js';
import { hasBegunHere, type RunningRun } from '../agent-network/run-registry.js';
import type { WhenBusy } from '../agent-network/when-busy.js';
import type { DependencyLayerDef, LayerInstancesFromDeps } from '../dependency-layer.js';
import { ChannelName, type ChannelName as ChannelNameType } from '../identifiers/channel-name.js';
import { assertPrincipal, type Principal } from '../principal.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import { acceptJson, InvalidEventError } from '../validation.js';
import type { ClientFailure } from './client-errors.js';
import { openChannel } from './read-channel.js';
import { idIssues } from './request-payload.js';
import type {
  AuthContext,
  AuthResult,
  ExposedAPI,
  ExposeRequest,
  OnRequestContext,
  SentEvent,
  TriggerEvents,
  UnboundEvent,
} from './types.js';

/**
 * Options of `registerSSEStream()`. The timeouts and limits are those of each run it starts, over
 * those of the network, and of the app it is exposed on (`app.expose`).
 */
export type SseProxyConsumerOptions<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TEvents extends TriggerEvents = TriggerEvents,
> = {
  /**
   * Whose events to stream: a channel with `.proxy(proxy.sse())`. Default: the only one that has it.
   */
  channel?: ChannelNameType | string;
  /**
   * The only events to stream; without any, all of the channel. How the run itself ended
   * (`m4trix:run.*`) always comes too. Not together with `names`.
   */
  events?: ReadonlyArray<AgentNetworkEventDef<string, S.Constraint>>;
  /** The same by their names, for events you have no definition of. A wrong one matches nothing. */
  names?: ReadonlyArray<string>;
  /**
   * Stream the events of the runs begun in the run as well (`ctx.run`, `ctx.start`), and of those
   * begun in them. Tell them apart by `meta.runId`; `meta.parentRunId` says which run began one.
   * Default `false`: only that they began and ended (`m4trix:child.started`, `m4trix:child.ended`).
   * A detached run goes on without the run it was begun in: the stream of the conversation has it.
   *
   * Their events carry no SSE id. After a reconnect the run itself goes on exactly where the client
   * was, but a run begun in it that was still going on then is sent from its beginning: drop what
   * came before by `meta.eventId`.
   */
  children?: boolean;
  /**
   * Whether a request is allowed, and whose it is: called before anything else is done with it, for
   * `cancel` and `authorize` too. A refusal is a 401, or the `status` it says. Without it everybody
   * is let in, and all requests share one anonymous history (see `AuthResult`).
   *
   * To let only some send an event, ask which one it is: `(req, { event }) => …`, where
   * `await event()` is one of the `triggerEvents` (see `AuthContext`).
   */
  auth?: (
    req: ExposeRequest,
    context: AuthContext<SentEvent<TEvents>>,
  ) => AuthResult | Promise<AuthResult>;
  /**
   * Events that start a run. Without `onRequest`, the request payload is decoded with the trigger
   * event's schema before anything runs (a 400 `ExposeValidationError` otherwise). With one trigger
   * event the body is its payload; with several, the body names it: `{ name, payload }`.
   */
  triggerEvents?: TEvents;
  /**
   * Begins the run of a request itself, by `emitStartEvent`, before it returns: for a request whose
   * body is not the payload of a trigger event. A request it begins no run for is answered with a
   * 204. Not called for one that resumes a run.
   */
  onRequest?: <T = unknown>(ctx: OnRequestContext<T>) => void | Promise<void>;
  /**
   * How many bytes the body of a request may have, 10 MB (`10_000_000`) without it; `Infinity` for no
   * limit. A larger one is a 413 (`ExposePayloadTooLargeError`), after `auth`, and before anything
   * runs. It is refused by its `content-length`, or once more than that has come. In Express a body
   * parser reads it before, which has a limit of its own: `express.json({ limit })`.
   */
  maxBodyBytes?: number;
  /**
   * The Effect layer the spans of a request go to. Default: the network's (`setup`). Not used on an
   * app (`app.expose`), whose runs are traced by what it was started with.
   */
  tracingLayer?: Layer.Layer<never>;
  /** Told about the runs the handle starts. Default: the network's (`setup`), or the app's. */
  networkTracer?: NetworkTracer;
  /**
   * What the network's layers are made of, for the agents of `network.expose`; on an app
   * (`app.expose`) they are those it was started with.
   */
  layers?: [TDeps] extends [never] ? Record<string, never> : LayerInstancesFromDeps<TDeps>;
  /**
   * How long a run goes on when nobody reads it any more: its streams are closed (client gone), and
   * nobody follows its conversation (`conversationHandler()`, `app.events()`). Default
   * `'30 seconds'`. A client that resumes a stream in time (`Last-Event-ID`) has the run live; when
   * none does, the run is cancelled (`m4trix:run.cancelled`) and its agents abort. `0` cancels it as
   * soon as it has no reader.
   *
   * A run that waits for its turn (see `whenBusy`) needs no reader until then. If nobody has read the
   * conversation for this long when its turn comes, its event is stored, and it is cancelled before an
   * agent begins.
   *
   * With a store that several processes share, who reads in another process counts as well. The
   * process of the run hears of that every few seconds, so with less than 5 seconds a run may be
   * cancelled while its client goes on in another process. A run that another process carries on after
   * a crash goes on without a reader.
   */
  reconnectWindow?: Duration.Input;
  /**
   * What happens to a request that starts a run in a conversation (`contextId`) in which another one
   * is going on (see `WhenBusy`). Default: as set up for the network, `'queue'` without that. The
   * stream of a run that waits opens at once, with `m4trix:run.queued` as its first event. With
   * `'steer'` the same goes for an event that waits. Its stream then has that event, in whichever run
   * it is read, and what follows until the end of that run. A client that leaves does not stop a run
   * that went on before. With `'reject'` the request is answered with a 409
   * (`ConversationBusyError`).
   */
  whenBusy?: WhenBusy;
  /**
   * What makes two requests the same one: a request with a key that an earlier one had begins no
   * run. It gets the stream of the run the earlier one began, from its first event on, whether that
   * waits, goes on or is over, in whichever process. The payload of the earlier one counts, but that
   * of the later one is checked as well.
   *
   * The key comes from the event that begins the run, e.g. the number of an order. Without this
   * function, or when it returns `undefined`, it is that of the header `Idempotency-Key`, which
   * `createChat` and `followRun` send by themselves. It has 1 to 255 characters (else a 400), and
   * counts among the requests of one principal in one conversation. Requests that name no
   * conversation share their keys with each other: without `auth`, only use keys that nobody guesses.
   *
   * A key of this function is also that of an `app.start` with the same `idempotencyKey`. One of a
   * header never is: a client cannot take the place of something that your app wants to happen once.
   */
  idempotencyKey?: (event: SentEvent<TEvents>) => string | undefined;
  /**
   * The message a client gets for a failure (in `m4trix:run.failed`, `m4trix:agent.error` and
   * `m4trix:child.ended`), live and when it resumes a stream. By default that is a general sentence
   * for the errors of agents, of the store and of the stream, whose messages may say anything, and
   * the message itself for timeouts and limits. The `kind` and `name` always come as they are.
   *
   * It is also asked about each error that a tool of a chat threw (`tool-error`): what it returns is
   * the `output` of the call on the page, a general sentence without it. The model gets the message.
   *
   * The store, `outcome()`, `run.events()`, logs and traces have the message in full.
   */
  errorMessage?: (failure: ClientFailure) => string;
  /**
   * Whether clients get the files that the tools of a chat have shown the model (`Tool.result`), such
   * as a screenshot. Default: `false`. The `content` of the call then says what files there are, with
   * their `mediaType` and `size`. With `true` each has its `data`, as base64: also those that nobody
   * wrote for the user, and again each time that a page loads the chat.
   */
  toolFiles?: boolean;
} & RunTimeouts &
  RunLimitOptions;

export type SseProxyConsumer<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
> = {
  readonly _tag: 'BuiltinProxyConsumer';
  readonly kind: 'sse';
  readonly options: SseProxyConsumerOptions<TDeps>;
};

export type ProxyExposeContext<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
  TOptions,
> = {
  network: AgentNetwork<TDeps>;
  channels: ChannelNameType[];
  options: TOptions;
  /** The app's plane when the proxy is exposed on one (`app.expose`). */
  plane?: EventPlane;
  createInteractiveStream: (
    opts: Omit<SseProxyConsumerOptions<TDeps>, 'channel'>,
  ) => SseProxyHandle;
  publish: (event: UnboundEvent | Envelope, opts?: PublishOptions) => Promise<boolean>;
  withMeta: (meta: ProxyEventMeta, options?: ActingPrincipal) => BoundProxyPublisher;
  /**
   * Publishes an event that arrived over the proxy's wire, as `publish` of
   * `InteractiveProxyHandle` does, but its payload is the JSON form: it is decoded with the
   * event's schema, so agents get what an emit would give them. Rejects with `InvalidEventError`
   * for what does not match, in its `name` and `meta` as well. Of the `meta`, a client may say which
   * run and conversation the event is for and what it answers (`runId`, `contextId`,
   * `correlationId`, `causationId`); anything else is dropped, and `principal` says whose it is, as in
   * `PublishOptions`.
   */
  publishInbound: (
    envelope: Envelope,
    target?: 'main' | ChannelNameType,
    options?: ActingPrincipal,
  ) => Promise<boolean>;
  /**
   * Calls `handler` with every event published to the proxy's channel, in its JSON form, until
   * the app stops or `signal` aborts. It is code of yours: errors have their message in full. Needs
   * an app (`app.expose`). Whatever `handler` takes, it holds back no run: once 1000 events wait for
   * it, it gets those, and then the call rejects with `SlowReaderError`.
   */
  subscribeOutbound: (
    handler: (envelope: Envelope) => void | Promise<void>,
    signal?: AbortSignal,
  ) => Promise<void>;
};

export type CustomProxyConsumer<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TOptions extends { channel?: ChannelNameType | string } = { channel?: ChannelNameType | string },
> = {
  readonly _tag: 'CustomProxyConsumer';
  readonly kind: string;
  readonly options: TOptions;
  expose(ctx: ProxyExposeContext<TDeps, TOptions>): InteractiveProxyHandle;
};

export type ProxyConsumer<TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never> =
  | SseProxyConsumer<TDeps>
  | CustomProxyConsumer<TDeps>;

export type PublishTarget = 'main' | 'channel';

/**
 * Meta a proxy publish may set. The principal is not part of it (see `PublishOptions`), nor
 * is the agent: an event from outside is from none.
 */
export type ProxyEventMeta = Partial<Omit<EventMeta, 'principalId' | 'agentId'>>;

export type PublishOptions = {
  target?: PublishTarget;
  meta?: ProxyEventMeta;
  /**
   * The principal the event is published for, as your own server code authenticated it. It is
   * the only source of the event's `principalId`: one found on the event or its meta is dropped,
   * so a client relayed through a proxy cannot claim another principal. Without it the event is
   * anonymous, and an event for a run of another principal is refused.
   */
  principal?: Principal;
};

/**
 * What `network.expose()` and `app.expose()` return, and a custom proxy builds. `cancel`, `reply`
 * and `authorize` are optional here because a custom proxy may not offer them: spread the handle
 * of `createInteractiveStream()` to pass them on (its `authorize` runs the `auth` given there; a
 * proxy that authenticates requests itself brings its own).
 */
export type InteractiveProxyHandle = ExposedAPI & {
  /** The app's plane, on a handle of `app.expose()`. */
  readonly plane?: EventPlane;
  /**
   * Publishes an event from outside: into the run `meta.runId` names, when it is going on, else (on
   * an app only) as the first event of that run, which it begins as `app.start` would, with the
   * limits, timeouts and tracer the handle was given. The payload is a value, as `Event.make` and
   * `makeBound` hold it; make an event of JSON with `Event.fromJson`. Resolves `false` when nobody
   * took it (the run is over, or belongs to another principal); rejects with `InvalidEventError`,
   * `ReservedEventNameError` or `NonJsonPayloadError`, publishing nothing. For a run in another
   * process it resolves with `true` once the store has the event: that process publishes it within
   * two seconds, unless the run ends before that.
   * When another run is going on in the conversation, a run it begins waits for that, and so does
   * this call; or it rejects with `ConversationBusyError` (see `whenBusy`).
   */
  publish(event: UnboundEvent | Envelope, opts?: PublishOptions): Promise<boolean>;
  withMeta(meta: ProxyEventMeta, options?: ActingPrincipal): BoundProxyPublisher;
  /**
   * Answers an agent's `ask`: `to` is the `meta` of the event it asked with, as the client got it
   * over its stream. Resolves `true` when an `ask` that still waited took it as its answer. Else
   * `false`, and nothing is published: it has an answer or was given up, the run is over or belongs
   * to somebody else, or `to` says nothing of the kind. Rejects with `InvalidEventError` for an event
   * that does not match its schema. The run may go on in another process (see `app.reply`). A
   * server-side call: you vouch for `principal`.
   */
  reply?(to: ReplyTarget, event: UnboundEvent, options?: ActingPrincipal): Promise<boolean>;
};

/**
 * The handle of `registerSSEStream()`: an `InteractiveProxyHandle` that can cancel runs, answer
 * their agents and stream a whole conversation.
 */
export type SseProxyHandle = InteractiveProxyHandle &
  Required<
    Pick<InteractiveProxyHandle, 'authorize' | 'cancel' | 'reply' | 'createConversationStream'>
  >;

export type BoundProxyPublisher = {
  publish(event: UnboundEvent | Envelope, target?: PublishTarget): Promise<boolean>;
};

/**
 * Streams runs to clients as server-sent events. Goes into `network.expose(…)`, or into
 * `app.expose(…)` of a started network, and what that returns into `FetchEndpoint.from` or
 * `ExpressEndpoint.from`, which make a route of it.
 *
 * ```ts
 * const api = network.expose(
 *   registerSSEStream({ channel: 'client', auth, triggerEvents: [Question] }),
 * );
 * export const POST = FetchEndpoint.from(api).handler();
 * ```
 */
export function registerSSEStream<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  const TEvents extends TriggerEvents = TriggerEvents,
>(options: SseProxyConsumerOptions<TDeps, TEvents> = {}): SseProxyConsumer<TDeps> {
  // Whoever exposes it hands `auth` only what these trigger events are.
  const ofAny = options as unknown as SseProxyConsumerOptions<TDeps>;
  return { _tag: 'BuiltinProxyConsumer', kind: 'sse', options: ofAny };
}

/**
 * A way of your own to bring the events of a network to clients: WebSockets, a queue, tRPC.
 * `onChannel(config)` goes into `.proxy(…)` of the channel it is for, and
 * `register(options, expose)` into `network.expose(…)` or `app.expose(…)`: `expose` builds the
 * handle out of the context it gets.
 *
 * ```ts
 * const socket = defineProxyKind('socket');
 * createChannel('client').proxy(socket.onChannel());
 * app.expose(socket.register({ channel: 'client' }, (context) => context.createInteractiveStream({})));
 * ```
 */
export function defineProxyKind<const K extends string>(
  kind: K,
  defaults?: { direction?: ProxyDirection },
) {
  return {
    onChannel: (config: unknown = {}): ProxyDef => ({
      _tag: 'ProxyDef',
      kind,
      config,
      direction: defaults?.direction ?? 'outbound',
    }),
    register<
      TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
      TOptions extends { channel?: ChannelNameType | string } = {
        channel?: ChannelNameType | string;
      },
    >(
      options: TOptions,
      expose: (ctx: ProxyExposeContext<TDeps, TOptions>) => InteractiveProxyHandle,
    ): CustomProxyConsumer<TDeps, TOptions> {
      return { _tag: 'CustomProxyConsumer', kind, options, expose };
    },
  };
}

export function resolveChannelsForProxyKind(
  network: AgentNetwork,
  kind: string,
  channel?: ChannelNameType | string,
): ChannelNameType[] {
  const channels = network.getChannels();
  if (channel) {
    const name = ChannelName(channel as string);
    assertChannelHasProxyKind(network, name, kind);
    return [name];
  }

  const matches = [...channels.values()]
    .filter((ch) => channelHasProxy(ch, kind))
    .map((ch) => ch.name);
  if (matches.length === 1) return matches;
  if (matches.length > 1) {
    throw new Error(
      `expose: multiple channels declare Proxy kind "${kind}"; pass { channel } on the consumer`,
    );
  }

  // Never one that did not say so: clients would read what the agents tell each other.
  throw new Error(`expose: no channel declares Proxy kind "${kind}"; ${howToDeclare(kind)}`);
}

const howToDeclare = (kind: string): string =>
  kind === 'sse'
    ? 'add .proxy(proxy.sse()) to the one that clients may read'
    : `add .proxy(defineProxyKind("${kind}").onChannel()) to the one it is for`;

function assertChannelHasProxyKind(
  network: AgentNetwork,
  name: ChannelNameType,
  kind: string,
): void {
  const channel = network.getChannels().get(name);
  if (!channel) {
    throw new Error(`expose: channel "${name}" does not exist`);
  }
  if (!channelHasProxy(channel, kind)) {
    throw new Error(
      `expose: channel "${name}" does not declare Proxy kind "${kind}"; ${howToDeclare(kind)}`,
    );
  }
}

export function createInboundPublisher(ctx: {
  plane: EventPlane | undefined;
  network: AgentNetwork;
  channels: ChannelNameType[];
  /** What the runs it begins have of their own. */
  settings?: RunSettings;
}): Pick<InteractiveProxyHandle, 'publish' | 'withMeta'> {
  const publish = async (
    event: UnboundEvent | Envelope,
    opts?: PublishOptions,
  ): Promise<boolean> => {
    const channel = resolvePublishTarget(ctx.network, ctx.channels, opts?.target ?? 'main');
    const meta = isEnvelope(event) ? event.meta : (opts?.meta ?? {});
    return publishAsPrincipal({ ...ctx, channel, event, meta, principal: opts?.principal });
  };

  return {
    publish,
    withMeta: (meta, options) => ({
      publish: (event, target) => publish(event, { target, meta, principal: options?.principal }),
    }),
  };
}

export function createProxyExposeContext<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
  TOptions extends { channel?: ChannelNameType | string },
>(ctx: {
  network: AgentNetwork<TDeps>;
  channels: ChannelNameType[];
  options: TOptions;
  plane: EventPlane | undefined;
  createInteractiveStream: (
    opts: Omit<SseProxyConsumerOptions<TDeps>, 'channel'>,
  ) => SseProxyHandle;
}): ProxyExposeContext<TDeps, TOptions> {
  const { plane } = ctx;
  const inbound = createInboundPublisher({
    plane,
    network: ctx.network,
    channels: ctx.channels,
  });

  return {
    network: ctx.network,
    channels: ctx.channels,
    options: ctx.options,
    plane,
    createInteractiveStream: ctx.createInteractiveStream,
    publish: inbound.publish,
    withMeta: inbound.withMeta,
    publishInbound: async (envelope, target = 'main', options) => {
      const channel =
        target === 'main' ? ctx.network.getMainChannel()?.name : ChannelName(target as string);
      if (!channel) {
        throw new Error('proxy.publishInbound target "main" requires a main channel');
      }
      const event = readInbound(envelope);
      return publishAsPrincipal({
        plane,
        network: ctx.network,
        channel,
        event,
        meta: event.meta,
        principal: options?.principal,
        isFromOutside: true,
      });
    },
    subscribeOutbound: (handler, signal) =>
      subscribeOutbound({
        plane,
        channels: ctx.channels,
        handler,
        signal,
      }),
  };
}

const { runId, contextId, correlationId, causationId } = EventMetaSchema.fields;

/** What a client may say of an event besides its payload. */
const InboundEvent = S.Struct({
  name: S.NonEmptyString,
  meta: S.Struct({ runId, contextId, correlationId, causationId }),
});

/** An event as it came over a proxy's wire. Throws `InvalidEventError` for what is none. */
function readInbound(sent: unknown): Pick<Envelope, 'name' | 'meta' | 'payload'> {
  const { name, payload } = (sent ?? {}) as { name?: unknown; payload?: unknown };
  const read = acceptJson(InboundEvent, sent);
  if (Result.isSuccess(read)) return { ...(read.success as typeof InboundEvent.Type), payload };
  throw new InvalidEventError(typeof name === 'string' ? name : '(unnamed)', read.failure);
}

function resolvePublishTarget(
  network: AgentNetwork,
  channels: ChannelNameType[],
  target: PublishTarget,
): ChannelNameType {
  if (target === 'main') {
    const main = network.getMainChannel()?.name;
    if (!main) throw new Error('proxy.publish target "main" requires a main channel');
    return main;
  }

  const channel = channels[0];
  if (!channel) throw new Error('proxy.publish target "channel" requires a proxy channel');
  return channel;
}

/**
 * What an event from outside says of itself whose sender gave it all of the `meta` of the event that
 * it answers. With the id of that, it would be taken for the question.
 */
const answerTo = ({ eventId, ts: _askedAt, ...meta }: Partial<EventMeta>): Partial<EventMeta> => ({
  ...meta,
  causationId: eventId,
});

/**
 * Publishes `event` with `meta` for `principal` (anonymously without one): a `principalId` in
 * `meta` is dropped, never trusted. It goes into the run `meta.runId` where that one is going on,
 * else to `plane`, where it begins one, with `settings`. When it `isFromOutside`, its payload is
 * JSON, not a value, and it begins none in the conversation of a child run. Rejects, publishing
 * nothing, with `ReservedEventNameError` for a reserved `m4trix:` name (an inbound event could
 * forge the runtime's own), and with `InvalidEventError` or `NonJsonPayloadError` for its payload.
 */
async function publishAsPrincipal(input: {
  readonly network: AgentNetwork;
  readonly plane?: EventPlane;
  readonly channel: ChannelNameType;
  readonly event: { readonly name: string; readonly payload: unknown };
  readonly meta: Partial<EventMeta>;
  readonly principal: Principal | undefined;
  readonly settings?: RunSettings;
  readonly isFromOutside?: boolean;
}): Promise<boolean> {
  const { network, plane, channel, event, principal, isFromOutside = false } = input;
  const accept = isFromOutside ? acceptWire : acceptPublish;
  if (principal !== undefined) assertPrincipal(principal, 'proxy.publish');
  if (isReservedEventName(event.name)) throw new ReservedEventNameError(event.name);
  const { principalId: _untrusted, runId, contextId, ...given } = input.meta;
  const meta = isQuestion(given) ? answerTo(given) : given;
  if (runId === undefined && !plane) {
    throw new Error(
      'proxy.publish: say which run the event goes into, publish(event, { meta: { runId } }). ' +
        'Only a handle of app.expose() can start one this way',
    );
  }
  if (runId !== undefined) {
    const running = findRunning(network, { runId, contextId }, principal?.id);
    const publishHere = async (into: RunningRun): Promise<boolean> =>
      publishIntoRun(into, channel, event, meta, { isWire: isFromOutside });
    if (running && hasBegunHere(running)) return publishHere(running);
    const found = reachRun(network, plane, { runId, contextId, principalId: principal?.id });
    // Not waited for without need: what is published into a run comes after what begins it.
    const elsewhere = found && (await found);
    if (elsewhere) {
      const sent = toSend(network, plane, event, elsewhere, isFromOutside);
      if (await elsewhere.publish({ ...sent, channel, meta })) return true;
    }
    // It waits for its turn, and gets the event once it has begun.
    if (running) return publishHere(running);
  }
  if (!plane) return false;
  if (isFromOutside) {
    const issues = idIssues({ runId, contextId }, 'meta.');
    if (issues.length > 0) throw new InvalidEventError(event.name, issues);
  } else {
    assertGivenIds({ runId, contextId }, 'proxy.publish');
  }

  const accepted = accept(plane, {
    name: event.name,
    meta: {
      ...meta,
      runId: runId ?? crypto.randomUUID(),
      contextId: contextId ?? crypto.randomUUID(),
      ...(principal !== undefined && { principalId: principal.id }),
    },
    payload: event.payload,
  });
  if (Result.isFailure(accepted)) throw accepted.failure;
  const settings = {
    ...input.settings,
    principal,
    isAlone: contextId === undefined,
    isIdMade: runId === undefined,
  };
  return Effect.runPromise(publishOutside(plane, channel, accepted.success, settings));
}

function isEnvelope(event: UnboundEvent | Envelope): event is Envelope {
  return 'meta' in event && typeof event.meta === 'object' && event.meta != null;
}

async function subscribeOutbound(input: {
  plane?: EventPlane;
  channels: ChannelNameType[];
  handler: (envelope: Envelope) => void | Promise<void>;
  signal?: AbortSignal;
}): Promise<void> {
  const { plane, signal } = input;
  if (!plane) {
    throw new Error('proxy.subscribeOutbound: expose the proxy on a started app, app.expose(...)');
  }
  const channel = input.channels[0];
  if (!channel) {
    throw new Error('proxy.subscribeOutbound requires a proxy channel');
  }

  await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openChannel(plane, channel, { signal }), (events) =>
        Effect.promise(async () => {
          for await (const envelope of events) await input.handler(envelope);
        }),
      ),
    ),
  );
}
