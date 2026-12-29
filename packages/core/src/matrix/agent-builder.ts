import { Result, type Schema as S } from 'effect';
import { type AfterCrash, assertAfterCrash } from './after-crash.js';
import { Agent, type AgentInvokeOptions, type AgentLogic } from './agent.js';
import { assertAgentName } from './agent-name.js';
import type { AgentNetworkEventDef, EventMeta } from './agent-network/agent-network-event.js';
import type { Envelope } from './agent-network/envelope.js';
import type { AnyContextFold } from './context/context-fold.js';
import { addFolds, type UniqueFolds } from './context/fold-reader.js';
import {
  assertUniqueLayerNames,
  type DependencyLayerDef,
  type LayerArgs,
  type LayersIn,
  layersIn,
  mergeDependencyLayers,
} from './dependency-layer.js';
import type { AnyToolDefinition, ToolArgs, ToolDeps, ToolsIn } from './tool.js';
import { toolsIn } from './tool.js';
import type { BaseSchemaDefinition } from './types.js';
import { AgentParamsError, decodeOrAccept } from './validation.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Extracts the envelope type (name, meta, payload) from an event definition */
export type EventEnvelope<E extends EventDef> =
  E extends AgentNetworkEventDef<infer N, infer PS>
    ? { name: N; meta: EventMeta; payload: S.Schema.Type<PS> }
    : never;

/** The event an agent handles: one it listens to, or any event if it does not say which. */
export type TriggerEventOf<TListensTo extends EventDef> = [TListensTo] extends [never]
  ? Envelope
  : EventEnvelope<TListensTo>;

/** What the user passes to emit() – no meta required */
export type EmitPayload<E extends EventDef> =
  E extends AgentNetworkEventDef<infer N, infer PS>
    ? { name: N; payload: S.Schema.Type<PS> }
    : never;

/** Options of `.emits([...], options)`. */
export type EmitsOptions = {
  /**
   * The events only answer an `ask`, or are what the `until` of a `run` or `start` names: they reach
   * the agent that waits, not a listener. The wiring check does not report them as unconsumed.
   */
  readonly reply?: boolean;
};

/**
 * Arguments of `.produce()`: `params` first, which an agent does not need without
 * `.params(schema)`, or when its schema takes `undefined`.
 */
type ProduceArgs<TParams> = undefined extends TParams
  ? [params?: TParams, options?: { name?: string }]
  : [params: TParams, options?: { name?: string }];

/** The builder, when its agent can be made without params; else what to call, as a type error. */
type WithoutParams<TParams, TBuilder> = undefined extends TParams
  ? TBuilder
  : 'This agent takes params: call agent.produce(params).invoke(...)';

type AnyLayer = DependencyLayerDef<string, unknown, S.Constraint>;

type BuilderState<
  TParams,
  TListensTo extends EventDef,
  TEmits extends EventDef,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
  TTools extends AnyToolDefinition,
  TFolds extends AnyContextFold,
> = {
  readonly name: string;
  readonly logic?: AgentLogic<
    TParams,
    TriggerEventOf<TListensTo>,
    EmitPayload<TEmits>,
    TDeps,
    TTools,
    TFolds
  >;
  readonly paramsSchema?: BaseSchemaDefinition;
  readonly listensTo: ReadonlyArray<TListensTo>;
  readonly emits: ReadonlyArray<TEmits>;
  /** Names of the `emits` declared with `{ reply: true }`. */
  readonly replyEvents: ReadonlyArray<string>;
  readonly dependencyLayers: ReadonlyArray<TDeps>;
  readonly tools: ReadonlyArray<TTools>;
  readonly concurrency: number;
  readonly parallel: number;
  readonly afterCrash: AfterCrash;
  readonly folds: ReadonlyArray<AnyContextFold>;
};

/**
 * What `Agent.of(name)` returns: each call returns a new builder and leaves this one as it is.
 * Register it (`registerAgent(builder)`), or `.produce(params)` an agent when it takes params.
 *
 * To write down the type of a finished agent, use `RegistrableAgent`. A builder that still gets its
 * `.logic(...)` is typed by its params (`unknown` for none), the events it listens to and those it
 * emits: `AgentBuilder<unknown, typeof Question, typeof Answer>`.
 */
export class AgentBuilder<
  TParams,
  TListensTo extends EventDef,
  TEmits extends EventDef = never,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TTools extends AnyToolDefinition = never,
  TFolds extends AnyContextFold = never,
> {
  readonly #state: BuilderState<TParams, TListensTo, TEmits, TDeps, TTools, TFolds>;

  private constructor(state: BuilderState<TParams, TListensTo, TEmits, TDeps, TTools, TFolds>) {
    this.#state = state;
  }

  /** @internal The builder behind `Agent.of(name)` and `EventAggregator.of(name)` (`where`). */
  static named(name: string, where = 'Agent.of'): AgentBuilder<unknown, never> {
    assertAgentName(name, where);
    return new AgentBuilder({
      name,
      listensTo: [],
      emits: [],
      replyEvents: [],
      dependencyLayers: [],
      tools: [],
      concurrency: Number.POSITIVE_INFINITY,
      parallel: 1,
      afterCrash: 'rerun',
      folds: [],
    });
  }

  /**
   * A builder with `changes`. The logic set so far stays: it was written for a context with fewer
   * folds, tools, layers or events than the new one has, which TypeScript cannot follow.
   */
  #with<
    P = TParams,
    L extends EventDef = TListensTo,
    E extends EventDef = TEmits,
    D extends DependencyLayerDef<string, unknown, S.Constraint> = TDeps,
    T extends AnyToolDefinition = TTools,
    F extends AnyContextFold = TFolds,
  >(changes: Partial<BuilderState<P, L, E, D, T, F>>): AgentBuilder<P, L, E, D, T, F> {
    const state = this.#state as unknown as BuilderState<P, L, E, D, T, F>;
    return new AgentBuilder<P, L, E, D, T, F>({ ...state, ...changes });
  }

  /** The definitions of the events the agent listens to. */
  getListensTo(): ReadonlyArray<TListensTo> {
    return this.#state.listensTo;
  }

  /** The definitions of the events the agent itself may emit (its tools' are not included). */
  getEmits(): ReadonlyArray<TEmits> {
    return this.#state.emits;
  }

  /** The layers of `.dependsOn(…)` and those that its tools need. */
  getDependencyLayers(): ReadonlyArray<TDeps> {
    return this.#state.dependencyLayers;
  }

  /** The tools of `.tools(…)`. */
  getTools(): ReadonlyArray<TTools> {
    return this.#state.tools;
  }

  /** What `.logic(…)` was given; `undefined` before that. */
  getLogic():
    | AgentLogic<TParams, TriggerEventOf<TListensTo>, EmitPayload<TEmits>, TDeps, TTools, TFolds>
    | undefined {
    return this.#state.logic;
  }

  /** The folds declared with `.folds([...])`, in order. */
  getFolds(): ReadonlyArray<TFolds> {
    return this.#state.folds as ReadonlyArray<TFolds>;
  }

  /**
   * Gives the agent params, checked by `schema` when it is produced: `.produce(params)`, once per
   * instance. The logic gets them as `params`.
   */
  params<TSchema extends BaseSchemaDefinition>(
    params: TSchema,
  ): AgentBuilder<TSchema['Type'], TListensTo, TEmits, TDeps, TTools, TFolds> {
    return this.#with<TSchema['Type']>({ paramsSchema: params });
  }

  /**
   * Declares the events the agent handles: those of a run one at a time, in order, unless
   * `.parallel(n)` says otherwise. Accumulates over calls.
   */
  listensTo<E extends EventDef>(
    events: Array<E>,
  ): AgentBuilder<TParams, TListensTo | E, TEmits, TDeps, TTools, TFolds> {
    return this.#with<TParams, TListensTo | E>({
      listensTo: [...this.#state.listensTo, ...events],
    });
  }

  /**
   * Declares events the agent may emit. With `{ reply: true }` they only answer an `ask` or a
   * `run`, so the wiring check does not expect a listener for them.
   */
  emits<E extends EventDef>(
    events: Array<E>,
    options?: EmitsOptions,
  ): AgentBuilder<TParams, TListensTo, TEmits | E, TDeps, TTools, TFolds> {
    const { emits, replyEvents } = this.#state;
    return this.#with<TParams, TListensTo, TEmits | E>({
      emits: [...emits, ...events],
      replyEvents: options?.reply ? [...replyEvents, ...events.map((e) => e.name)] : replyEvents,
    });
  }

  #merged<D extends AnyLayer>(layers: ReadonlyArray<D>): ReadonlyArray<D> {
    return mergeDependencyLayers(layers, `Agent "${this.#state.name}" and its tools`);
  }

  /** Declares the dependency layers the logic gets as `layers`. Accumulates over calls. */
  dependsOn<const L extends LayerArgs>(
    ...layers: L
  ): AgentBuilder<TParams, TListensTo, TEmits, TDeps | LayersIn<L>, TTools, TFolds> {
    const { tools, dependencyLayers: declared } = this.#state;
    const added = layersIn(layers);
    // The agent may name a layer that one of its tools has brought already.
    const ofTools = new Set<AnyLayer>(tools.flatMap((tool) => tool.dependencyLayers));
    assertUniqueLayerNames([...declared.filter((layer) => !ofTools.has(layer)), ...added]);
    const dependencyLayers = this.#merged<TDeps | LayersIn<L>>([...declared, ...added]);
    return this.#with<TParams, TListensTo, TEmits, TDeps | LayersIn<L>>({ dependencyLayers });
  }

  /** Gives the agent tools, bound to its run as `ctx.tools`. Accumulates over calls. */
  tools<const T extends ToolArgs>(
    ...tools: T
  ): AgentBuilder<
    TParams,
    TListensTo,
    TEmits,
    TDeps | ToolDeps<ToolsIn<T>>,
    TTools | ToolsIn<T>,
    TFolds
  > {
    type Deps = TDeps | ToolDeps<ToolsIn<T>>;
    const added = toolsIn(tools);
    const dependencyLayers = this.#merged<AnyLayer>([
      ...this.#state.dependencyLayers,
      ...added.flatMap((tool) => tool.dependencyLayers),
    ]);
    return this.#with<TParams, TListensTo, TEmits, Deps, TTools | ToolsIn<T>>({
      dependencyLayers: dependencyLayers as ReadonlyArray<Deps>,
      tools: [...this.#state.tools, ...added],
    });
  }

  /**
   * Caps how many invocations of the agent run at once across all runs of a network, e.g. to stay
   * within a provider's rate limit: every started app and every exposed request of the network
   * share the cap. It holds per network object in one process, so several processes (or networks)
   * multiply it. Invocations over the cap wait their turn; the wait counts toward the run's
   * `maxDuration`, not its `idleTimeout`. How many events of one run are handled at once is another
   * matter: see `.parallel(n)`. Default: unbounded. `limit` must be a positive integer or
   * `Infinity`.
   *
   * An invocation keeps its place until it has returned and the calls of its tools are over, but for
   * the time it waits for a run it began with `run`, itself or in a tool: so an agent may run itself.
   * It goes on once it has a place again, before invocations that have not begun.
   *
   * - The end of its run takes the place away; after a cancel, once it has finished, and after 5
   *   seconds at the latest. Pass `signal` on to all that takes long, such as the call of a model:
   *   what goes on after that comes on top of `limit`.
   * - With a `run` still open, the invocation counts as one that waits. What it does all the same, it
   *   does without a place: a model call next to it, or what comes after
   *   `Promise.race([run(…), sleep(…)])`. Limit the run itself with its `maxDuration` instead.
   * - `ask` keeps the place. An agent `a` that asks `b`, which in turn runs an event that `a` handles,
   *   waits for itself when all places are taken like this: raise the cap, or use `run` instead of
   *   `ask`. An invocation that may be waiting like this is logged after ten seconds.
   */
  concurrency(limit: number): AgentBuilder<TParams, TListensTo, TEmits, TDeps, TTools, TFolds> {
    assertLimit(limit, 'concurrency');
    return this.#with({ concurrency: limit });
  }

  /**
   * Lets the agent handle up to `limit` events of one run at once, for work that is handed out in
   * pieces: `await Promise.all(sections.map((s) => ask(Draft.make(s), Text)))` has as many drafts
   * written at a time. The events are still begun in order, and what one invocation emits stays in
   * order; which one is done first is open. `.concurrency(n)`, the cap across all runs, holds as
   * well. Default: 1, one after the other. `limit` must be a positive integer or `Infinity`.
   */
  parallel(limit: number): AgentBuilder<TParams, TListensTo, TEmits, TDeps, TTools, TFolds> {
    assertLimit(limit, 'parallel');
    return this.#with({ parallel: limit });
  }

  /**
   * What becomes of this agent when the process crashes in which it is at work, and another one
   * carries the run on. That needs a store that several processes share (see `recovery` of
   * `network.start`).
   *
   * - `'rerun'` (default): its logic runs again, from its top, for the same event. What it had
   *   emitted, asked and begun is not done twice: the runtime finds the same event with the same
   *   payload in the store. `ask`, `run` and `start` give what came of the first time. The logic only
   *   has to take the same steps again, in any order. Put what may come out differently or must not
   *   happen twice, such as a model call or a payment, in `ctx.once`.
   * - `'continue'`: its logic runs again as well, but all that it emits, asks and begins is new. For
   *   logic that reads in a fold how far it had come, and goes on from there. What its tools do is
   *   found again by their `toolCallId`.
   * - `'fail'`: it never runs twice for an event. The run fails with the kind `abandoned`. What must not
   *   happen twice belongs in `ctx.once` here, too: a process that stood still for a while does not
   *   know yet that it has lost the run.
   */
  afterCrash(mode: AfterCrash): AgentBuilder<TParams, TListensTo, TEmits, TDeps, TTools, TFolds> {
    assertAfterCrash(mode);
    return this.#with({ afterCrash: mode });
  }

  /**
   * Adds context folds (`ContextFold`, `SegmentedFold`) the logic reads through `ctx.folds`, each
   * by its name: `.folds([Conversation])` → `await folds.conversation()`, the fold's state,
   * read-only. Accumulates over calls. In a network the folded state is cached, so a read only
   * folds the events published since the previous one; outside one, a read folds the `history`
   * passed to `invoke()`. Views are not declared here: call one with the state a read returns.
   * A context-scoped fold with a `state` schema can also be compacted in a network
   * (`await folds.conversation.compact(...)`, see `FoldCompact`). Give each fold in a network its
   * own name: different compactable folds of one name and version would share checkpoints, which
   * the wiring check rejects (`fold-checkpoint-shared`).
   *
   * Throws `ContextFoldDefinitionError` for anything that is not a fold (a view included) or a
   * fold that reads no events (no handler), and `Error` for a name used twice (also a type error).
   */
  folds<const Folds extends ReadonlyArray<AnyContextFold>>(
    folds: Folds & UniqueFolds<Folds, TFolds['name']>,
  ): AgentBuilder<TParams, TListensTo, TEmits, TDeps, TTools, TFolds | Folds[number]> {
    return this.#with<TParams, TListensTo, TEmits, TDeps, TTools, TFolds | Folds[number]>({
      folds: addFolds(this.#state.folds, folds, 'AgentBuilder.folds'),
    });
  }

  /** What the agent does with each event it listens to (see `AgentContext` for what it gets). */
  logic(
    fn: AgentLogic<TParams, TriggerEventOf<TListensTo>, EmitPayload<TEmits>, TDeps, TTools, TFolds>,
  ): AgentBuilder<TParams, TListensTo, TEmits, TDeps, TTools, TFolds> {
    return this.#with({ logic: fn });
  }

  #decodeParams(params: unknown): TParams {
    const { paramsSchema } = this.#state;
    if (!paramsSchema) return params as TParams;
    const decoded = decodeOrAccept(paramsSchema, params);
    if (Result.isFailure(decoded)) throw new AgentParamsError(decoded.failure);
    return decoded.success as TParams;
  }

  /**
   * Creates an agent with `params`; `registerAgent` does it for an agent that takes none. With a
   * `params()` schema they are validated (and decoded, so schema transformations apply) first;
   * invalid params throw `AgentParamsError`. `name` names this one instance, over the name of
   * `Agent.of(name)`: two instances in one network need two.
   */
  produce(
    ...[params, options]: ProduceArgs<TParams>
  ): Agent<TParams, TriggerEventOf<TListensTo>, EmitPayload<TEmits>, TDeps, TTools, TFolds> {
    const { logic, paramsSchema: _paramsSchema, ...state } = this.#state;
    if (!logic) {
      throw new Error(`Agent "${state.name}" has no logic: call .logic(...) before it is used`);
    }
    return Agent.create({
      ...state,
      name: options?.name ?? state.name,
      logic,
      params: this.#decodeParams(params),
    });
  }

  /**
   * Runs the logic once, without a network, usually in a test. For an agent with params, see
   * `.produce(params)`, whose agent has the same method.
   *
   * ```ts
   * const emit = vi.fn();
   * await answerer.invoke({ triggerEvent: Question.makeBound({}, { text: 'Hi' }), emit });
   * expect(emit).toHaveBeenCalledWith(Answer.make({ text: 'You asked: Hi' }));
   * ```
   *
   * Rejects with what the logic throws, with the error of `fail(error)`, and with the
   * `EmitValidationError` of an invalid emit.
   */
  async invoke(
    this: WithoutParams<TParams, this>,
    options?: AgentInvokeOptions<TriggerEventOf<TListensTo>, EmitPayload<TEmits>, TDeps>,
  ): Promise<void> {
    const builder = this as unknown as AgentBuilder<
      undefined,
      TListensTo,
      TEmits,
      TDeps,
      TTools,
      TFolds
    >;
    await builder.produce().invoke(options);
  }
}

function assertLimit(limit: number, method: 'concurrency' | 'parallel'): void {
  if (limit === Number.POSITIVE_INFINITY || (Number.isInteger(limit) && limit > 0)) return;
  throw new Error(
    `AgentBuilder.${method}: limit must be a positive integer or Infinity, got ${limit}`,
  );
}
