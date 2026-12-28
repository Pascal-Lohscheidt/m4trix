import { Effect, type Layer, Result, type Schema as S } from 'effect';
import type * as Duration from 'effect/Duration';
import type { AgentNetwork } from '../agent-network/agent-network.js';
import type { AgentNetworkEventDef, EventMeta } from '../agent-network/agent-network-event.js';
import {
  Proxy as ChannelProxy,
  channelHasProxy,
  type ProxyDirection,
} from '../agent-network/channel.js';
import {
  acceptPublish,
  acceptWire,
  claimRun,
  type Envelope,
  type EventPlane,
  inspectRun,
  runStreams,
} from '../agent-network/event-plane.js';
import {
  type ActingPrincipal,
  publishIntoRuns,
  type ReplyTarget,
} from '../agent-network/run-control.js';
import {
  isReservedEventName,
  ReservedEventNameError,
  type RunLimitOptions,
} from '../agent-network/run-lifecycle.js';
import type { DependencyLayerDef, LayerInstancesFromDeps } from '../dependency-layer.js';
import { ChannelName, type ChannelName as ChannelNameType } from '../identifiers/channel-name.js';
import { assertPrincipal, type Principal } from '../principal.js';
import type { NetworkTracer } from '../tracing/network-tracer.js';
import { takeWireEvent } from './take-event.js';
import type {
  AuthResult,
  ExposedAPI,
  ExposeRequest,
  OnRequestContext,
  UnboundEvent,
} from './types.js';

/**
 * Options of `registerSSEStream()`. The run limits (`maxDepth`, `maxEvents`, `maxRuns`, `maxTokens`,
 * `maxCostUsd`) apply to each exposed run and override those of the network, and of the app it is
 * exposed on (`app.expose`).
 */
export type SseProxyConsumerOptions<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
> = {
  channel?: ChannelNameType | string;
  /** Names of the only events to stream. The run's own end (`m4trix:run.*`) always comes too. */
  events?: string[];
  /**
   * Stream the events of the runs begun in the run as well (`ctx.run`, `ctx.start`), and of those
   * begun in them. Tell them apart by `meta.runId`; `meta.parentRunId` says which run began one.
   * Default `false`: only that they began and ended (`m4trix:child.started`, `m4trix:child.ended`).
   *
   * Their events carry no SSE id. After a reconnect the run itself goes on exactly where the client
   * was, but a run begun in it that was still going on then is sent from its beginning: drop what
   * came before by `meta.eventId`.
   */
  children?: boolean;
  auth?: (req: ExposeRequest) => AuthResult | Promise<AuthResult>;
  /**
   * Events that start a run. Without `onRequest`, the request payload is decoded with the trigger
   * event's schema before anything runs (a 400 `ExposeValidationError` otherwise). With one trigger
   * event the body is its payload; with several, the body names it: `{ name, payload }`.
   */
  triggerEvents?: ReadonlyArray<AgentNetworkEventDef<string, S.Constraint>>;
  onRequest?: <T = unknown>(ctx: OnRequestContext<T>) => void | Promise<void>;
  tracingLayer?: Layer.Layer<never>;
  networkTracer?: NetworkTracer;
  /**
   * What the network's layers are made of, for the agents of `network.expose`; on an app
   * (`app.expose`) they are those it was started with.
   */
  layers?: [TDeps] extends [never] ? Record<string, never> : LayerInstancesFromDeps<TDeps>;
  /**
   * Fail the run (`m4trix:run.failed`, kind `idle-timeout`) when no event is published for it
   * within this window. Default: the app's, else `'60 seconds'`; `Infinity` disables it.
   */
  idleTimeout?: Duration.Input;
  /**
   * Fail the run (`m4trix:run.failed`, kind `max-duration`) when it is still going after this
   * long. Default: the app's, else `'10 minutes'`; `Infinity` disables it.
   */
  maxDuration?: Duration.Input;
  /**
   * How long a run whose stream dropped (client gone) keeps going for a reconnect to resume it
   * (`Last-Event-ID`). Default `'30 seconds'`. Within the window, a resumed stream continues the
   * run live; when none is read by the end of it, the run is cancelled (`m4trix:run.cancelled`)
   * and its agents abort. `0` cancels the run as soon as its stream closes.
   */
  reconnectWindow?: Duration.Input;
} & RunLimitOptions;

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
  publish: (event: UnboundEvent | Envelope, opts?: PublishInboundOptions) => Promise<boolean>;
  withMeta: (meta: ProxyEventMeta, options?: ProxyPrincipalOptions) => BoundProxyPublisher;
  /**
   * Publishes an event that arrived over the proxy's wire, as `publish` of
   * `InteractiveProxyHandle` does, but its payload is the JSON form: it is decoded with the
   * event's schema, so agents get what an emit would give them. Rejects with `InvalidEventError`
   * when it does not match. The rest of the event is taken as it came, except for its principal
   * (see `ProxyPrincipalOptions`).
   */
  publishInbound: (
    envelope: Envelope,
    target?: 'main' | ChannelNameType,
    options?: ProxyPrincipalOptions,
  ) => Promise<boolean>;
  /**
   * Calls `handler` with every event published to the proxy's channel, in its JSON form, until
   * the app stops or `signal` aborts. Needs an app (`app.expose`).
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
 * Meta a proxy publish may set. The principal is not part of it (see `ProxyPrincipalOptions`), nor
 * is the agent: an event from outside is from none.
 */
export type ProxyEventMeta = Partial<Omit<EventMeta, 'principalId' | 'agent'>>;

export type ProxyPrincipalOptions = {
  /**
   * The principal the event is published for, as your own server code authenticated it. It is
   * the only source of a proxy-published event's `principalId`: one found on the event or its
   * meta is dropped, so a client relayed through a proxy cannot claim another principal. Without
   * it the event is anonymous, and an event for a run of another principal is refused.
   */
  principal?: Principal;
};

export type PublishInboundOptions = {
  target?: PublishTarget;
  meta?: ProxyEventMeta;
} & ProxyPrincipalOptions;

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
   * Publishes an event from outside: into the run `meta.runId` names, when it is going on in this
   * process, else (on an app only) as the first event of that run. The payload is a value, as
   * `Event.make` and `makeBound` hold it; make an event of JSON with `Event.fromJson`. Resolves
   * `false` when nobody took it (the run is over, or belongs to another principal); rejects with
   * `InvalidEventError`, `ReservedEventNameError` or `NonJsonPayloadError`, publishing nothing.
   */
  publish(event: UnboundEvent | Envelope, opts?: PublishInboundOptions): Promise<boolean>;
  withMeta(meta: ProxyEventMeta, options?: ProxyPrincipalOptions): BoundProxyPublisher;
  /**
   * Answers an agent's `ask`: `to` is the `meta` of the event it asked with, as the client got it
   * over its stream. Resolves `false` when the run is not going on in this process or belongs to
   * somebody else; rejects with `InvalidEventError` for an event that does not match its schema. A
   * server-side call: you vouch for `principal`.
   */
  reply?(to: ReplyTarget, event: UnboundEvent, options?: ActingPrincipal): Promise<boolean>;
};

/**
 * The handle of `registerSSEStream()`: an `InteractiveProxyHandle` that can cancel runs and answer
 * their agents.
 */
export type SseProxyHandle = InteractiveProxyHandle &
  Required<Pick<InteractiveProxyHandle, 'authorize' | 'cancel' | 'reply'>>;

export type BoundProxyPublisher = {
  publish(event: UnboundEvent | Envelope, target?: PublishTarget): Promise<boolean>;
};

export function registerSSEStream<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
>(options: SseProxyConsumerOptions<TDeps> = {}): SseProxyConsumer<TDeps> {
  return { _tag: 'BuiltinProxyConsumer', kind: 'sse', options };
}

export const ProxyConsumer = {
  sse: registerSSEStream,
};

export function defineProxyKind<const K extends string>(
  kind: K,
  defaults?: { direction?: ProxyDirection },
) {
  return {
    onChannel: (config: unknown = {}) =>
      ChannelProxy.custom(kind, config, defaults?.direction ?? 'outbound'),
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

export function registerCustomProxy<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TOptions extends { channel?: ChannelNameType | string } = { channel?: ChannelNameType | string },
>(input: {
  kind: string;
  options: TOptions;
  expose: (ctx: ProxyExposeContext<TDeps, TOptions>) => InteractiveProxyHandle;
}): CustomProxyConsumer<TDeps, TOptions> {
  return { _tag: 'CustomProxyConsumer', ...input };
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

  const client = channels.get('client' as ChannelNameType);
  if (client) return [client.name];
  const first = channels.values().next().value;
  return first ? [first.name] : [];
}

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
    throw new Error(`expose: channel "${name}" does not declare Proxy kind "${kind}"`);
  }
}

export function createInboundPublisher(ctx: {
  plane?: EventPlane;
  network: AgentNetwork;
  channels: ChannelNameType[];
}): Pick<InteractiveProxyHandle, 'publish' | 'withMeta'> {
  const publish = async (
    event: UnboundEvent | Envelope,
    opts?: PublishInboundOptions,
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
      return publishAsPrincipal({
        plane,
        network: ctx.network,
        channel,
        event: envelope,
        meta: envelope.meta,
        principal: options?.principal,
        accept: acceptWire,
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
 * Publishes `event` with `meta` for `principal` (anonymously without one): a `principalId` in
 * `meta` is dropped, never trusted. It goes into the run `meta.runId` where that one is going on,
 * else to `plane`, where it may start one. `accept` says what form the payload has: a value
 * (`acceptPublish`) or JSON (`acceptWire`). Rejects, before it claims the run and publishing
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
  readonly accept?: typeof acceptPublish;
}): Promise<boolean> {
  const { network, plane, channel, event, principal, accept = acceptPublish } = input;
  if (principal !== undefined) assertPrincipal(principal, 'proxy.publish');
  if (isReservedEventName(event.name)) throw new ReservedEventNameError(event.name);
  const { principalId: _untrusted, runId, contextId, ...meta } = input.meta;
  if (runId === undefined && !plane) {
    throw new Error(
      'proxy.publish: say which run the event goes into, publish(event, { meta: { runId } }). ' +
        'Only a handle of app.expose() can start one this way',
    );
  }
  if (runId !== undefined) {
    const running = network
      .getRunRegistry()
      .find(runId, principal?.id)
      .filter((run) => contextId === undefined || run.meta.contextId === contextId);
    if (running.length > 0) return publishIntoRuns(running, channel, event, meta, accept);
  }
  if (!plane) return false;

  const run = {
    runId: runId ?? crypto.randomUUID(),
    contextId: contextId ?? crypto.randomUUID(),
  };
  const accepted = accept(plane, {
    name: event.name,
    meta: { ...meta, ...run, ...(principal !== undefined && { principalId: principal.id }) },
    payload: event.payload,
  });
  if (Result.isFailure(accepted)) throw accepted.failure;
  // The run's end is its last event: nothing is added to one that is over. (Somebody else's run is
  // refused below, or by the plane, which reports it.)
  const known = inspectRun(plane, run.runId);
  if (known?.outcome && known.principalId === principal?.id) return false;
  // The full principal reaches the run's agents when this event starts the run.
  if (principal !== undefined && !claimRun(plane, run, principal)) return false;
  return Effect.runPromise(plane.publish(channel, accepted.success));
}

function isEnvelope(event: UnboundEvent | Envelope): event is Envelope {
  return 'meta' in event && typeof event.meta === 'object' && event.meta != null;
}

/** Succeeds once `signal` aborts; never without one. */
const untilAborted = (signal: AbortSignal | undefined): Effect.Effect<undefined> =>
  Effect.callback((resume) => {
    const abort = (): void => resume(Effect.succeed(undefined));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    return Effect.sync(() => signal?.removeEventListener('abort', abort));
  });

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
      Effect.gen(function* () {
        const dequeue = yield* plane.subscribe(channel);
        const close = runStreams(plane).open();
        yield* Effect.addFinalizer(() => Effect.sync(close));
        while (true) {
          const next = Effect.promise(() => takeWireEvent(plane, dequeue, true));
          const envelope = yield* Effect.raceFirst(untilAborted(signal), next);
          if (!envelope) return;
          yield* Effect.promise(() => Promise.resolve(input.handler(envelope)));
        }
      }),
    ),
  );
}
