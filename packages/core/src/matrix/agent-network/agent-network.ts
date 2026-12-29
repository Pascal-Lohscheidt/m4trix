import type { Schema as S } from 'effect';
import { Effect, type Layer, type Scope } from 'effect';
import type * as Duration from 'effect/Duration';
import type { AfterCrash } from '../after-crash.js';
import type { EventEnvelope } from '../agent-builder.js';
import { consoleTracerLayer } from '../console-tracer.js';
import type { AnyContextFold } from '../context/context-fold.js';
import { type FoldCacheOptions, resolveFoldCacheOptions } from '../context/fold-cache.js';
import {
  assertDependencyMatch,
  assertUniqueLayerNames,
  type DependencyLayerDef,
  type LayerArgs,
  type LayersIn,
  layersIn,
} from '../dependency-layer.js';
import { someMillisOf } from '../duration.js';
import { expose } from '../io/expose.js';
import type {
  InteractiveProxyHandle,
  ProxyConsumer,
  SseProxyConsumer,
  SseProxyHandle,
} from '../io/proxy-consumer.js';
import { consoleNetworkLogger, type NetworkLogger, resolveLogger } from '../logger.js';
import { guardMetricHandler, type NetworkMetric, type NetworkMetricHandler } from '../metrics.js';
import {
  consoleNetworkTracer,
  type NetworkTracer,
  noopNetworkTracer,
} from '../tracing/network-tracer.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import { ChannelName, type ChannelProxies, ConfiguredChannel, channelProxies } from './channel.js';
import type { Envelope } from './envelope.js';
import type { EventTransport } from './event-transport.js';
import { assertId } from './given-ids.js';
import {
  type AgentErrorPolicy,
  pickRunLimits,
  type ResolvedRunLimits,
  type RunLimitOptions,
  resolveRunLimits,
} from './run-lifecycle.js';
import { createRunPlaces, type RunPlaces } from './run-places.js';
import { createRunRegistry, type RunRegistry } from './run-registry.js';
import { type NetworkStartOptions, type RunningNetwork, startNetwork } from './running-network.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { boundStore, DEFAULT_STORE_TIMEOUT } from './stores/bounded-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { createProcessRunLedger } from './stores/process-run-ledger.js';
import type { RunLedger } from './stores/run-ledger.js';
import { pickWhenBusy, type WhenBusy } from './when-busy.js';
import {
  assertWiring,
  type NetworkValidationResult,
  type NetworkWiringOptions,
  validateWiring,
} from './wiring.js';

export { consoleNetworkLogger, type LoggedFailure, type NetworkLogger } from '../logger.js';

/* ─── Helper Types ─── */

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Structural interface for any Agent – avoids variance issues with private fields. */
export interface AnyAgent {
  /** Identifies the agent: unique in a network, and what errors, metrics and traces report. */
  getId(): string;
  // biome-ignore lint/suspicious/noExplicitAny: needed for builder pattern
  invoke(options?: any): Promise<void>;
  /** Definitions of the events this agent listens to. Absent or empty = every event. */
  getListensTo?(): ReadonlyArray<EventDef>;
  /** Dependency layer definitions declared by this agent */
  getDependencyLayers?(): ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;
  /** Max concurrent invocations across runs. Absent or `Infinity` = uncapped. */
  getConcurrency?(): number;
  /** How many events of one run the agent handles at once. Absent = one after the other. */
  getParallel?(): number;
  /** What becomes of it when its process crashes while it is at work. Absent = `rerun`. */
  getAfterCrash?(): AfterCrash;
  /** @internal Names of transient events this agent listens to or emits. */
  getTransientEvents?(): readonly string[];
  /**
   * Events this agent (and its tools) may emit. Used by the network's wiring check
   * (`network.validate()`); agents without it are left out of the emit-related checks.
   */
  getEmits?(): ReadonlyArray<EventDef>;
  /**
   * @internal Emitted events that only answer an `ask` or a `run` (`.emits([...], { reply: true })`):
   * the wiring check does not report them as unconsumed.
   */
  getReplyEvents?(): readonly string[];
  /** The folds the agent reads (`.folds([...])`); the wiring check looks at their events. */
  getFolds?(): ReadonlyArray<AnyContextFold>;
  /** @internal The agents its tools bring (`ToolDefinition.agents`). The network adds them too. */
  getAgents?(): ReadonlyArray<AnyAgent>;
}

/* ─── Agent Binding (returned by registerAgent) ─── */

export type AgentBinding = {
  /** Gives the agent the events of `channel` that it listens to. Once for each channel. */
  subscribe(channel: ConfiguredChannel): AgentBinding;
  /** Where the events go that the agent emits. Once for each channel. */
  publishTo(channel: ConfiguredChannel): AgentBinding;
};

/* ─── Setup Options ─── */

export type AgentNetworkSetupOptions = {
  /** Log network runs, events, and agent invocations to stdout. Off by default. */
  consoleTracing?: boolean;
  /** Custom NetworkTracer for agent network lifecycle hooks. */
  networkTracer?: NetworkTracer;
  /** Effect layer for event plane span logging. */
  tracingLayer?: Layer.Layer<never>;
  /**
   * What happens to a run when one of its agents throws. `'fail'` (default) ends the run with
   * `m4trix:run.failed` and aborts its other agents; `'continue'` publishes `m4trix:agent.error`
   * and keeps the run going. An agent that throws while it handles an `ask` ends nothing either
   * way: the ask rejects (`AskFailedError`), and only if its asker does not catch that is it the
   * asker that failed.
   */
  onAgentError?: AgentErrorPolicy;
  /**
   * Where the network keeps event history (`ctx.history`). Shared by every plane of the network
   * (`start()`, `expose()`). Defaults to a bounded in-memory store (`createInMemoryNetworkStore`).
   */
  store?: AgentNetworkStore;
  /**
   * Names the network in a store that several processes share, such as `createPostgresStore`, and is
   * required with one: setup throws without it. Give every process of this network the same name, and
   * every other network on the same database another one. By the name its processes know which runs
   * they have together: one run at a time in a conversation, one run for a request that comes twice.
   * It has 1 to 255 characters. Another name later is another network: no run may be going on then.
   */
  name?: string;
  /**
   * How long a process may be silent, in a store that several processes share, until the others take
   * it for gone: more than 0, default `'30 seconds'`. While it has a run it says every 2 seconds that
   * it is there (every fifth of the lease, if that is less). Once it was silent for longer, because it
   * crashed, was paused or did not reach the store, its runs are not its own any more: a started
   * network carries them on (see `recovery` of `network.start`), and what the first process still
   * does in them is dropped. Where no network is started, or with `recovery: false`, they end with
   * `m4trix:run.failed`, kind `abandoned`, as soon as somebody asks for them or for their
   * conversation. A shorter lease finds a dead process sooner. It must be longer than your process
   * ever stands still. Nothing happens without a store that several processes share.
   */
  lease?: Duration.Input;
  /**
   * How long the network waits for one answer of the store: more than 0, default `'10 seconds'`,
   * `Infinity` for as long as it takes. A read that takes longer rejects with a `StoreTimeoutError`.
   * A write counts as failed: it is tried three times, then the run fails with kind `store-error`.
   * The store is not told, so it may still do what it was asked.
   */
  storeTimeout?: Duration.Input;
  /**
   * Receives what your code is not told otherwise: wiring warnings, refused publishes, store and
   * tracer failures, stream errors, failures of runs that nobody waits for (see `NetworkLogger`).
   * Defaults to `console`.
   */
  logger?: NetworkLogger;
  /**
   * Carries channel events and `ask` replies between the network's planes (see
   * `EventTransport`). Without it each plane gets its own in-memory transport. One
   * `createInMemoryTransport()` connects all planes of the network in this process; a
   * distributed transport would connect several instances.
   */
  transport?: EventTransport;
  /**
   * Receives the network's metrics: run durations and outcomes, agent invocation latencies,
   * mailbox depths, events per run, store writes and usage (see `NetworkMetric`). A throwing
   * handler never breaks the network.
   */
  onMetric?: (metric: NetworkMetric) => void;
  /**
   * What happens to a run that is started in a conversation (`contextId`) in which another one is
   * going on: by default it waits its turn. `app.start`, `ctx.run` and `registerSSEStream` can say
   * otherwise for theirs (see `WhenBusy`).
   */
  whenBusy?: WhenBusy;
  /** Options of the wiring check run at setup (see `network.validate()`). */
  wiring?: NetworkWiringOptions;
  /**
   * Bounds of the cache of folded state behind `ctx.folds` (one per event plane): default 1000
   * states, each kept 30 minutes after its last read (see `FoldCacheOptions`). Only memory depends
   * on them: a dropped state is rebuilt on its next read. Invalid values throw here.
   */
  foldCache?: FoldCacheOptions;
} & RunLimitOptions;

/** An event that completes the run it is published in (see `endsOn`). */
export type RunTerminalEvent = {
  readonly name: string;
  readonly when?: (envelope: Envelope) => boolean;
};

/** Arguments of `start()`: the options are required when the network depends on layers. */
type StartArgs<TDeps extends DependencyLayerDef<string, unknown, S.Constraint>> = [TDeps] extends [
  never,
]
  ? [options?: NetworkStartOptions<TDeps>]
  : [options: NetworkStartOptions<TDeps>];

/**
 * Any agent `registerAgent` takes, whatever it listens to, emits and depends on: the type to write
 * down for one, or for a list of them. An agent with params is one once it is produced.
 *
 * ```ts
 * const agents: RegistrableAgent[] = [
 *   Agent.of('clock').listensTo([Tick]).logic(({ triggerEvent }) => { … }),
 *   assistant.produce({ model: 'small' }),
 * ];
 * for (const agent of agents) registerAgent(agent).subscribe(mainChannel);
 * ```
 */
export type RegistrableAgent = AnyAgent | { produce(): AnyAgent };

/** `RegistrableAgent`, or a builder that `registerAgent` refuses in words. */
type AgentOrBuilder = AnyAgent | { produce(...args: never): AnyAgent };

/** Those of `TAgent` that cannot be produced without params; none (`never`) for all others. */
type WithParams<TAgent> = TAgent extends { produce(...args: never): AnyAgent }
  ? TAgent extends { produce(): AnyAgent }
    ? never
    : TAgent
  : never;

/** `unknown` for what `registerAgent` takes as it is; else what to do instead, as a type error. */
type ParamsProvided<TAgent> = [WithParams<TAgent>] extends [never]
  ? unknown
  : 'This agent takes params: pass agent.produce(params) to registerAgent';

/**
 * How `options` name the network. Throws for one that has to have a name and has none: two networks on
 * one database would end each other's runs, and nobody would know why.
 */
function pickName(
  options: AgentNetworkSetupOptions | undefined,
  runs: RunLedger | undefined,
): string | undefined {
  const name = options?.name;
  if (name !== undefined) assertId(name, 'AgentNetwork.setup: name');
  else if (runs?.durable) {
    throw new Error(
      'AgentNetwork.setup: the store is shared by several processes, so the network needs a name: ' +
        "AgentNetwork.setup(callback, { store, name: 'support-chat' }). Give every process of this " +
        'network the same name, and every other network on the same database another one.',
    );
  }
  return name;
}

/** The `lease` in milliseconds; throws for none that ends some day. */
function pickLease(lease: Duration.Input = '30 seconds'): number {
  const millis = someMillisOf(lease, 'AgentNetwork.setup: lease');
  if (Number.isFinite(millis)) return millis;
  throw new Error(
    "AgentNetwork.setup: lease must end some day, such as '30 seconds': without that nobody would " +
      'ever go on in a conversation whose process is gone',
  );
}

function resolveSetupTracing(options?: AgentNetworkSetupOptions): {
  networkTracer: NetworkTracer;
  tracingLayer: Layer.Layer<never> | undefined;
} {
  const consoleTracing = options?.consoleTracing ?? false;
  return {
    networkTracer:
      options?.networkTracer ?? (consoleTracing ? consoleNetworkTracer : noopNetworkTracer),
    tracingLayer: options?.tracingLayer ?? (consoleTracing ? consoleTracerLayer : undefined),
  };
}

/* ─── Setup Context ─── */

export type AgentNetworkSetupContext = {
  /** The channel `main`, to which the event goes that begins a run. */
  mainChannel: ConfiguredChannel;
  /**
   * Another channel, or the same one when it is called again with that name. For events that not
   * everybody is to get: `createChannel('client').proxy(proxy.sse())` is one that clients read.
   */
  createChannel: (name: string) => ConfiguredChannel;
  /** What `.proxy(…)` of a channel takes: `proxy.sse()` lets clients read it. */
  proxy: ChannelProxies;
  /**
   * Adds an agent; chain `.subscribe(channel)` and `.publishTo(channel)` on what it returns. An
   * agent with `.params(schema)` is registered as `agent.produce(params)`. Throws for a name the
   * network already has, and for the same agent registered twice. Agents that its tools bring
   * (`subAgentTool`) are added with it.
   */
  registerAgent: <TAgent extends AgentOrBuilder>(
    agent: TAgent & ParamsProvided<TAgent>,
  ) => AgentBinding;
  /**
   * Declares a terminal event: when it is published in a run (and `when` accepts it, if given),
   * the run completes with `m4trix:run.completed`, its in-flight agents are aborted and its
   * stream closes. So no agent begins with it. Call it once per terminal event. A run then waits for
   * one of them; without any it is complete once nothing is left to do in it (see `RunTimeouts`).
   */
  endsOn: <E extends EventDef>(event: E, when?: (envelope: EventEnvelope<E>) => boolean) => void;
};

/* ─── Internal Registration Records ─── */

type AgentRegistration = {
  /** What `registerAgent` was given: the agent, or the builder it was produced from. */
  source: RegistrableAgent;
  agent: AnyAgent;
  subscribedTo: ConfiguredChannel[];
  publishesTo: ConfiguredChannel[];
  /**
   * It came with a tool (`ToolDefinition.agents`): it is on no channel, gets its work from the tool,
   * and publishes where the agent does that this works for.
   */
  isBrought: boolean;
};

/* ─── AgentNetworkBuilder ─── */

/** What `AgentNetwork.dependsOn(…)` returns: the layers are named, `.setup(…)` adds the agents. */
export class AgentNetworkBuilder<
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
> {
  private _dependencyLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;

  private constructor(
    dependencyLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>,
  ) {
    this._dependencyLayers = dependencyLayers;
  }

  /** @internal What `AgentNetwork.setup` builds with. */
  static empty(): AgentNetworkBuilder<never> {
    return new AgentNetworkBuilder([]);
  }

  /** @internal What `AgentNetwork.dependsOn` returns. */
  static fromLayers<D extends DependencyLayerDef<string, unknown, S.Constraint>>(
    layers: ReadonlyArray<D>,
  ): AgentNetworkBuilder<D> {
    assertUniqueLayerNames(layers);
    return new AgentNetworkBuilder(layers);
  }

  /** Adds more layers to those of `AgentNetwork.dependsOn(…)`. */
  dependsOn<const L extends LayerArgs>(...layers: L): AgentNetworkBuilder<TDeps | LayersIn<L>> {
    const allLayers = [...this._dependencyLayers, ...layersIn(layers)];
    assertUniqueLayerNames(allLayers);
    return new AgentNetworkBuilder<TDeps | LayersIn<L>>(allLayers);
  }

  /**
   * Builds the network with `callback`, then checks its wiring (see `network.validate()`): throws
   * `NetworkWiringError` listing every contradiction, and logs smells as warnings.
   */
  setup(
    callback: (ctx: AgentNetworkSetupContext) => void,
    options?: AgentNetworkSetupOptions,
  ): AgentNetwork<TDeps> {
    const network = AgentNetwork.create<TDeps>(options, this._dependencyLayers);
    const ctx = network.createSetupContext();

    callback(ctx);
    network.registerAgentsOfTools();
    // Registrations only happen in the callback, so the wiring is final here.
    assertWiring(network);

    return network;
  }
}

/* ─── AgentNetwork ─── */

/**
 * Agents, and the channels over which their events go: `AgentNetwork.setup(…)`. It runs nothing by
 * itself. `start()` makes an app of it, and `expose(…)` a route without one.
 */
export class AgentNetwork<TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never> {
  private _mainChannel: ConfiguredChannel | undefined;
  private channels: Map<ChannelName, ConfiguredChannel> = new Map();
  private agentRegistrations: Map<string, AgentRegistration> = new Map();
  private _store: AgentNetworkStore;
  private readonly _boundedStore: AgentNetworkStore;
  private _networkTracer: NetworkTracer;
  private _tracingLayer: Layer.Layer<never> | undefined;
  private _dependencyLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;
  private _terminalEvents: RunTerminalEvent[] = [];
  private _agentErrorPolicy: AgentErrorPolicy;
  private _runLimits: ResolvedRunLimits;
  private _logger: Required<NetworkLogger>;
  private _transport: EventTransport | undefined;
  private _metricHandler: NetworkMetricHandler | undefined;
  private _wiring: NetworkWiringOptions;
  private _foldCache: FoldCacheOptions;
  private readonly _runRegistry: RunRegistry = createRunRegistry();
  private readonly _runPlaces = new WeakMap<AgentNetworkStore, RunPlaces>();
  /** How the ledger knows it: made up with the first run when it was given none. */
  private _name: string | undefined;
  private readonly _whenBusy: WhenBusy;
  /** The `lease`, in milliseconds. */
  private readonly _leaseMs: number;

  private constructor(
    options: AgentNetworkSetupOptions | undefined,
    dependencyLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>,
  ) {
    this._store = options?.store ?? createInMemoryNetworkStore();
    this._boundedStore = boundStore(this._store, options?.storeTimeout ?? DEFAULT_STORE_TIMEOUT);
    this._name = pickName(options, this._store.runs);
    this._leaseMs = pickLease(options?.lease);
    const tracing = resolveSetupTracing(options);
    this._networkTracer = tracing.networkTracer;
    this._tracingLayer = tracing.tracingLayer;
    this._dependencyLayers = dependencyLayers;
    this._agentErrorPolicy = options?.onAgentError ?? 'fail';
    this._runLimits = resolveRunLimits(pickRunLimits(options, 'AgentNetwork.setup'));
    this._logger = resolveLogger(options?.logger ?? consoleNetworkLogger);
    this._transport = options?.transport;
    this._metricHandler = guardMetricHandler(options?.onMetric, this._logger);
    this._wiring = options?.wiring ?? {};
    this._foldCache = options?.foldCache ?? {};
    this._whenBusy = pickWhenBusy(options?.whenBusy, 'AgentNetwork.setup') ?? 'queue';
    // Throws on invalid values now rather than when the first plane starts.
    resolveFoldCacheOptions(this._foldCache);
  }

  /* ─── Public Static Factory ─── */

  /**
   * The layers the network is started with, for its agents and their tools (see `DependencyLayer`):
   * `AgentNetwork.dependsOn(Db, Mail).setup(…)`.
   */
  static dependsOn<const L extends LayerArgs>(...layers: L): AgentNetworkBuilder<LayersIn<L>> {
    return AgentNetworkBuilder.fromLayers(layersIn(layers));
  }

  /**
   * Makes a network of agents: `callback` puts them on channels. Nothing runs yet: that is for
   * `network.start()`, or for the requests to `network.expose(…)`.
   *
   * ```ts
   * const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
   *   registerAgent(answerer).subscribe(mainChannel).publishTo(mainChannel);
   * });
   * ```
   *
   * Agents that need layers: `AgentNetwork.dependsOn(Db).setup(…)`. Throws `NetworkWiringError` when
   * channels and agents contradict each other, and warns of what looks wrong (see `validate()`).
   */
  static setup(
    callback: (ctx: AgentNetworkSetupContext) => void,
    options?: AgentNetworkSetupOptions,
  ): AgentNetwork<never> {
    return AgentNetworkBuilder.empty().setup(callback, options);
  }

  /* ─── Internal Builders ─── */

  /** @internal A network without channels and agents, for `AgentNetworkBuilder.setup`. */
  static create<TDeps extends DependencyLayerDef<string, unknown, S.Constraint>>(
    options: AgentNetworkSetupOptions | undefined,
    dependencyLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>,
  ): AgentNetwork<TDeps> {
    return new AgentNetwork<TDeps>(options, dependencyLayers);
  }

  /** @internal Creates the typed setup context used by AgentNetworkBuilder. */
  createSetupContext(): AgentNetworkSetupContext {
    const mainChannel = this.addChannel('main');

    return {
      mainChannel,
      createChannel: (name: string) => this.addChannel(name),
      proxy: channelProxies,
      registerAgent: (agent) => this.registerAgentInternal(agent),
      endsOn: (event, when) => {
        this._terminalEvents.push({
          name: event.name,
          ...(when && { when: when as (envelope: Envelope) => boolean }),
        });
      },
    };
  }

  private addChannel(name: string): ConfiguredChannel {
    const channelName = ChannelName(name);
    const existing = this.channels.get(channelName);
    if (existing) {
      return existing;
    }
    const channel = new ConfiguredChannel(channelName);
    this.channels.set(channelName, channel);
    if (channelName === 'main' && !this._mainChannel) {
      this._mainChannel = channel;
    }
    return channel;
  }

  private registerAgentInternal(source: RegistrableAgent, isBrought = false): AgentBinding {
    const agent = 'produce' in source ? source.produce() : source;
    const id = agent.getId();
    const registered = this.agentRegistrations.get(id);
    if (registered) {
      throw new Error(
        registered.source === source
          ? `AgentNetwork.setup: agent "${id}" is registered twice. Register it once, with all ` +
              'its channels: registerAgent(agent).subscribe(a).subscribe(b)'
          : `AgentNetwork.setup: two agents are named "${id}", but names are unique in a ` +
              'network. Give each its own: Agent.of(name), or for a second instance of one agent ' +
              `.produce(params, { name: '${id}-2' })`,
      );
    }
    assertDependencyMatch({
      agentId: id,
      agentLayers: agent.getDependencyLayers?.() ?? [],
      networkLayers: this._dependencyLayers,
    });

    const registration: AgentRegistration = {
      source,
      agent,
      subscribedTo: [],
      publishesTo: [],
      isBrought,
    };
    this.agentRegistrations.set(id, registration);

    const binding: AgentBinding = {
      subscribe(channel: ConfiguredChannel) {
        registration.subscribedTo.push(channel);
        return binding;
      },
      publishTo(channel: ConfiguredChannel) {
        registration.publishesTo.push(channel);
        return binding;
      },
    };

    return binding;
  }

  /**
   * @internal Adds the agents that tools bring, and those that their tools bring, each once. One that
   * was registered by hand stays as it is.
   */
  registerAgentsOfTools(): void {
    // Those added here have their turn as well.
    for (const { agent: owner } of this.agentRegistrations.values()) {
      for (const agent of owner.getAgents?.() ?? []) {
        const id = agent.getId();
        const known = this.agentRegistrations.get(id);
        if (!known) {
          this.registerAgentInternal(agent, true);
        } else if (known.agent !== agent) {
          throw new Error(
            `AgentNetwork.setup: the tools of agent "${owner.getId()}" bring an agent "${id}", ` +
              'but the network has another one of that name. Names are unique in a network: rename ' +
              'one of them, or give both agents the same tool if it is meant to be one.',
          );
        }
      }
    }
  }

  /* ─── Accessors ─── */

  /** The channels by name, `main` among them. */
  getChannels(): Map<string, ConfiguredChannel> {
    return this.channels;
  }

  /** The channel `main`, to which the event goes that begins a run. */
  getMainChannel(): ConfiguredChannel | undefined {
    return this._mainChannel;
  }

  /** The agents by name, each with the channels it listens to and publishes to. */
  getAgentRegistrations(): Map<string, AgentRegistration> {
    return this.agentRegistrations;
  }

  /** The layers of `AgentNetwork.dependsOn(…)`. */
  getDependencyLayers(): ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>> {
    return this._dependencyLayers;
  }

  /** Store defined at network setup time. Shared across all event planes created for this network. */
  getStore(): AgentNetworkStore {
    return this._store;
  }

  /** @internal The store as the runtime uses it: no call takes longer than `storeTimeout`. */
  getBoundedStore(): AgentNetworkStore {
    return this._boundedStore;
  }

  /** @internal The `lease`, in milliseconds. */
  getLeaseMillis(): number {
    return this._leaseMs;
  }

  /** @internal Options of the wiring check configured at setup time (`wiring`). */
  getWiringOptions(): NetworkWiringOptions {
    return this._wiring;
  }

  /** @internal Bounds of each plane's fold cache, as configured at setup (`foldCache`). */
  getFoldCacheOptions(): FoldCacheOptions {
    return this._foldCache;
  }

  /** @internal The network's runs going on in this process, on any of its planes. */
  getRunRegistry(): RunRegistry {
    return this._runRegistry;
  }

  /**
   * @internal Who is in which conversation of the network, on any of its planes, and who waits. One
   * for each store its planes write to, which is that of the network but for planes made by hand.
   */
  getRunPlaces(store: AgentNetworkStore = this._store): RunPlaces {
    const bounded = store === this._store ? this._boundedStore : store;
    let places = this._runPlaces.get(bounded);
    if (!places) {
      places = createRunPlaces({
        ledger: bounded.runs ?? createProcessRunLedger(bounded),
        leaseMs: this._leaseMs,
        store: bounded,
        logger: this._logger,
        registry: this._runRegistry,
        channels: () => [...this.channels.keys()],
        network: () => {
          // Without a name it is a network of its own, whoever else has the store.
          this._name ??= crypto.randomUUID();
          return this._name;
        },
      });
      this._runPlaces.set(bounded, places);
    }
    return places;
  }

  /** @internal What happens to a run whose conversation is busy, as configured at setup (`whenBusy`). */
  getWhenBusy(): WhenBusy {
    return this._whenBusy;
  }

  /** @internal The `onMetric` handler, guarded; `undefined` without one. */
  getMetricHandler(): NetworkMetricHandler | undefined {
    return this._metricHandler;
  }

  /** @internal Transport configured at setup (`transport`); `undefined` for per-plane in-memory ones. */
  getTransport(): EventTransport | undefined {
    return this._transport;
  }

  /** @internal The `networkTracer` of the setup, which `expose` may replace for its runs. */
  getNetworkTracer(): NetworkTracer {
    return this._networkTracer;
  }

  /** Terminal events declared with `endsOn` at setup time. */
  getTerminalEvents(): ReadonlyArray<RunTerminalEvent> {
    return this._terminalEvents;
  }

  /** @internal Agent failure policy configured at setup time (`onAgentError`, default `'fail'`). */
  getAgentErrorPolicy(): AgentErrorPolicy {
    return this._agentErrorPolicy;
  }

  /** @internal Per-run limits configured at setup, defaults filled in (see `RunLimitOptions`). */
  getRunLimits(): ResolvedRunLimits {
    return { ...this._runLimits };
  }

  /**
   * Checks the network's wiring: which agents emit and listen to which events on which channels,
   * against what the channels accept (`channel.events([...])`). `errors` are contradictions
   * (setup throws `NetworkWiringError` on them); `warnings` are smells (logged at setup), minus
   * the codes in `wiring.ignore`.
   */
  validate(): NetworkValidationResult {
    return validateWiring(this);
  }

  /**
   * @internal Logger configured at setup time (`logger`, default `console`), with every level: `error`
   * falls back to `warn`, and a throwing logger is ignored.
   */
  getLogger(): Required<NetworkLogger> {
    return this._logger;
  }

  /** @internal The `tracingLayer` of the setup, which `expose` may replace for its requests. */
  getTracingLayer(): Layer.Layer<never> | undefined {
    return this._tracingLayer;
  }

  /**
   * Streams the network's runs to clients (SSE), each request with agents of its own that live as
   * long as it does: what serverless and Edge functions need. In a long-running server, start the
   * network once and use `app.expose`. Returns the handle that `FetchEndpoint` and
   * `ExpressEndpoint` make a route of, and whose `cancel`, `reply` and `publish` reach the runs
   * going on in this process, and in every other one that shares the store.
   *
   * @example
   * const api = network.expose(registerSSEStream({ channel: 'client', auth, triggerEvents: [Ask] }));
   * export const POST = FetchEndpoint.from(api).handler();
   */
  expose(consumer: SseProxyConsumer<TDeps>): SseProxyHandle;
  /** Exposes the network through a custom proxy, whose handle may not offer `cancel`. */
  expose(consumer: ProxyConsumer<TDeps>): InteractiveProxyHandle;
  expose(consumer: ProxyConsumer<TDeps>): InteractiveProxyHandle {
    return expose(this, consumer);
  }

  /**
   * Starts the network: its agents listen until `app.stop()`.
   *
   * ```ts
   * const app = await network.start();
   * const { text } = await app.run(Question.make({ text: 'Hi' }), { until: Answer });
   * await app.stop();
   * ```
   *
   * With `AgentNetwork.dependsOn(...)`, `options.layers` holds an instance of each layer. Limits
   * and timeouts in `options` hold for the app's runs.
   */
  async start(...[options]: StartArgs<TDeps>): Promise<RunningNetwork<TDeps>> {
    return Effect.runPromise(startNetwork(this, options, 'network.start'));
  }

  /** `start` for Effect code: the network runs until the scope closes, which stops it. */
  startScoped(
    ...[options]: StartArgs<TDeps>
  ): Effect.Effect<RunningNetwork<TDeps>, never, Scope.Scope> {
    return Effect.acquireRelease(startNetwork(this, options, 'network.startScoped'), (app) =>
      Effect.promise(() => app.stop()),
    );
  }
}
