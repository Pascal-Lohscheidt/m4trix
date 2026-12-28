import type { Schema as S } from 'effect';
import type { Agent, AgentContext } from '../agent.js';
import {
  AgentBuilder,
  type EmitPayload,
  type EmitsOptions,
  type TriggerEventOf,
} from '../agent-builder.js';
import type { AnyContextFold } from '../context/context-fold.js';
import type { UniqueFolds } from '../context/fold-reader.js';
import type { DependencyLayerDef, LayerArgs, LayersIn } from '../dependency-layer.js';
import type { AnyToolDefinition, ToolArgs, ToolDeps, ToolsIn } from '../tool.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

type AggregatorContext<
  TListensTo extends EventDef,
  TEmits extends EventDef,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
  TTools extends AnyToolDefinition,
  TFolds extends AnyContextFold,
> = AgentContext<unknown, TriggerEventOf<TListensTo>, EmitPayload<TEmits>, TDeps, TTools, TFolds>;

/** `.emitWhen(...)`, whatever the context had when it was called. */
// biome-ignore lint/suspicious/noExplicitAny: each `emitWhen` has a context type of its own
type AnyEmitWhen = (ctx: any) => boolean | Promise<boolean>;

/**
 * An agent that waits for enough events before it acts: `emitWhen` decides on every event it
 * listens to (usually from the run's history or a fold), `mapToEmit` acts once it says yes. Both
 * get the context any agent's logic gets, and the result is an ordinary agent.
 *
 * ```ts
 * const collector = EventAggregator.of('collector')
 *   .listensTo([PartDone])
 *   .emits([AllDone])
 *   .emitWhen(async ({ history, triggerEvent }) => {
 *     const parts = (await history.run()).filter(PartDone.is);
 *     return parts[2]?.meta.eventId === triggerEvent.meta.eventId; // this one is the third
 *   })
 *   .mapToEmit(({ emit }) => emit(AllDone.make({})));
 * ```
 *
 * Ask whether *this* event completes the set, not whether the set is complete: events are stored
 * before they are delivered, so all three may be in the history when the aggregator gets the first.
 * It would say yes to each of them.
 *
 * When one agent hands out the work, it needs no aggregator to collect it:
 * `await Promise.all(parts.map((part) => ask(PartWanted.make(part), PartDone)))`.
 */
export class EventAggregator<
  TListensTo extends EventDef = never,
  TEmits extends EventDef = never,
  TFolds extends AnyContextFold = never,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TTools extends AnyToolDefinition = never,
> {
  readonly #agent: AgentBuilder<unknown, TListensTo, TEmits, TDeps, TTools, TFolds>;
  readonly #emitWhen: AnyEmitWhen;

  private constructor(
    agent: AgentBuilder<unknown, TListensTo, TEmits, TDeps, TTools, TFolds>,
    emitWhen: AnyEmitWhen,
  ) {
    this.#agent = agent;
    this.#emitWhen = emitWhen;
  }

  /**
   * Starts an aggregator named `name` (see `Agent.of`, whose rules for names apply):
   * `EventAggregator.of('summarizer').listensTo([...])`.
   */
  static of(name: string): EventAggregator {
    return new EventAggregator(AgentBuilder.named(name, 'EventAggregator.of'), () => true);
  }

  /** Adds events the aggregator listens to. Accumulates over calls. */
  listensTo<E extends EventDef>(
    events: Array<E>,
  ): EventAggregator<TListensTo | E, TEmits, TFolds, TDeps, TTools> {
    return new EventAggregator(this.#agent.listensTo(events), this.#emitWhen);
  }

  /** Declares events the aggregator may emit (see `AgentBuilder.emits`). */
  emits<E extends EventDef>(
    events: Array<E>,
    options?: EmitsOptions,
  ): EventAggregator<TListensTo, TEmits | E, TFolds, TDeps, TTools> {
    return new EventAggregator(this.#agent.emits(events, options), this.#emitWhen);
  }

  /** Declares the dependency layers the callbacks get as `layers` (see `AgentBuilder.dependsOn`). */
  dependsOn<const L extends LayerArgs>(
    ...layers: L
  ): EventAggregator<TListensTo, TEmits, TFolds, TDeps | LayersIn<L>, TTools> {
    return new EventAggregator(this.#agent.dependsOn(...layers), this.#emitWhen);
  }

  /** Gives the callbacks tools (see `AgentBuilder.tools`). */
  tools<const T extends ToolArgs>(
    ...tools: T
  ): EventAggregator<
    TListensTo,
    TEmits,
    TFolds,
    TDeps | ToolDeps<ToolsIn<T>>,
    TTools | ToolsIn<T>
  > {
    return new EventAggregator(this.#agent.tools(...tools), this.#emitWhen);
  }

  /**
   * Adds context folds that `emitWhen` and `mapToEmit` read through `ctx.folds`, by name.
   * Accumulates; rejects what `AgentBuilder.folds` rejects (views included).
   */
  folds<const Folds extends ReadonlyArray<AnyContextFold>>(
    folds: Folds & UniqueFolds<Folds, TFolds['name']>,
  ): EventAggregator<TListensTo, TEmits, TFolds | Folds[number], TDeps, TTools> {
    return new EventAggregator(this.#agent.folds(folds), this.#emitWhen);
  }

  /** Decides on each event whether to act. Without it, every event is acted on. */
  emitWhen(
    fn: (
      ctx: AggregatorContext<TListensTo, TEmits, TDeps, TTools, TFolds>,
    ) => boolean | Promise<boolean>,
  ): EventAggregator<TListensTo, TEmits, TFolds, TDeps, TTools> {
    return new EventAggregator(this.#agent, fn);
  }

  /** What to do once `emitWhen` said yes, usually to emit one event. Returns the finished agent. */
  mapToEmit(
    fn: (ctx: AggregatorContext<TListensTo, TEmits, TDeps, TTools, TFolds>) => void | Promise<void>,
  ): Agent<unknown, TriggerEventOf<TListensTo>, EmitPayload<TEmits>, TDeps, TTools, TFolds> {
    return this.#agent
      .logic(async (ctx) => {
        if (await this.#emitWhen(ctx)) await fn(ctx);
      })
      .produce();
  }
}
