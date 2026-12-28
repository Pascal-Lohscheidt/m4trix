import type { Schema as S } from 'effect';
import { assertAgentName } from '../agent-name.js';
import type { AnyContextFold } from '../context/context-fold.js';
import {
  addFolds,
  createFoldReader,
  type FoldReadAccessors,
  type FoldReader,
  foldAccessors,
  type UniqueFolds,
} from '../context/fold-reader.js';
import { type EmitValidationError, guardEmit } from '../validation.js';
import type { AgentNetworkEventDef, EventMeta } from './agent-network-event.js';
import { type EventHistory, emptyEventHistory } from './history.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

type EventEnvelope<E extends EventDef> =
  E extends AgentNetworkEventDef<infer N, infer PS>
    ? { name: N; meta: EventMeta; payload: S.Schema.Type<PS> }
    : never;

type EmitPayload<E extends EventDef> =
  E extends AgentNetworkEventDef<infer N, infer PS>
    ? { name: N; payload: S.Schema.Type<PS> }
    : never;

type EmitWhenFn<TTriggerEvent, TFolds extends AnyContextFold = never> = (ctx: {
  triggerEvent: TTriggerEvent;
  /** Durable event history of the run and its context (see `EventHistory`). */
  history: EventHistory;
  /** The `.folds([...])` folds, by name, read-only (see `AgentFactory.folds`; no `compact`). */
  folds: FoldReadAccessors<TFolds>;
}) => boolean | Promise<boolean>;

type MapToEmitFn<TTriggerEvent, TEmitEvent, TFolds extends AnyContextFold = never> = (ctx: {
  triggerEvent: TTriggerEvent;
  emit: (event: TEmitEvent) => void;
  /** Durable event history of the run and its context (see `EventHistory`). */
  history: EventHistory;
  /** The `.folds([...])` folds, by name, read-only (see `AgentFactory.folds`; no `compact`). */
  folds: FoldReadAccessors<TFolds>;
}) => void | Promise<void>;

type ConstructorParams<TListensTo extends EventDef, TEmits extends EventDef> = {
  name?: string;
  listensTo?: ReadonlyArray<TListensTo>;
  emits?: ReadonlyArray<TEmits>;
  // Declared for fewer folds than later `.folds()` calls add: its ctx then has extra accessors.
  emitWhen?: EmitWhenFn<EventEnvelope<TListensTo>, never>;
  folds?: ReadonlyArray<AnyContextFold>;
};

export class EventAggregator<
  TListensTo extends EventDef = never,
  TEmits extends EventDef = never,
  TFolds extends AnyContextFold = never,
> {
  private _name: string | undefined;
  private _listensTo: ReadonlyArray<TListensTo>;
  private _emits: ReadonlyArray<TEmits>;
  private _emitWhen: EmitWhenFn<EventEnvelope<TListensTo>, never> | undefined;
  private _folds: ReadonlyArray<AnyContextFold>;

  private constructor({
    name,
    listensTo = [],
    emits = [],
    emitWhen,
    folds = [],
  }: ConstructorParams<TListensTo, TEmits>) {
    this._name = name;
    this._listensTo = listensTo;
    this._emits = emits;
    this._emitWhen = emitWhen;
    this._folds = folds;
  }

  private state(): ConstructorParams<TListensTo, TEmits> {
    return {
      name: this._name,
      listensTo: this._listensTo,
      emits: this._emits,
      emitWhen: this._emitWhen,
      folds: this._folds,
    };
  }

  /**
   * Starts an aggregator named `name`, its id wherever one is reported (see `Agent.of`, whose rules
   * for names apply): `EventAggregator.of('summarizer').listensTo([...])`.
   */
  static of(name: string): EventAggregator<never, never, never> {
    assertAgentName(name, 'EventAggregator.of');
    return new EventAggregator<never, never, never>({ name });
  }

  /** Starts an aggregator without a name, whose id is then random. Prefer `EventAggregator.of`. */
  static listensTo<E extends EventDef>(events: Array<E>): EventAggregator<E, never, never> {
    return new EventAggregator<E, never, never>({ listensTo: [...events] });
  }

  /** Adds events the aggregator listens to. Accumulates over calls. */
  listensTo<E extends EventDef>(events: Array<E>): EventAggregator<TListensTo | E, TEmits, TFolds> {
    return new EventAggregator<TListensTo | E, TEmits, TFolds>({
      ...(this.state() as unknown as ConstructorParams<TListensTo | E, TEmits>),
      listensTo: [...this._listensTo, ...events],
    });
  }

  emits<E extends EventDef>(events: Array<E>): EventAggregator<TListensTo, TEmits | E, TFolds> {
    return new EventAggregator<TListensTo, TEmits | E, TFolds>({
      ...this.state(),
      emits: [...this._emits, ...events] as ReadonlyArray<TEmits | E>,
    });
  }

  /**
   * Adds context folds that `emitWhen` and `mapToEmit` read through `ctx.folds`, by name.
   * Accumulates; rejects what `AgentFactory.folds` rejects (views included).
   */
  folds<const Folds extends ReadonlyArray<AnyContextFold>>(
    folds: Folds & UniqueFolds<Folds, TFolds['name']>,
  ): EventAggregator<TListensTo, TEmits, TFolds | Folds[number]> {
    return new EventAggregator<TListensTo, TEmits, TFolds | Folds[number]>({
      ...this.state(),
      folds: addFolds(this._folds, folds, 'EventAggregator.folds'),
    });
  }

  emitWhen(
    fn: EmitWhenFn<EventEnvelope<TListensTo>, TFolds>,
  ): EventAggregator<TListensTo, TEmits, TFolds> {
    return new EventAggregator<TListensTo, TEmits, TFolds>({
      ...this.state(),
      emitWhen: fn as EmitWhenFn<EventEnvelope<TListensTo>, never>,
    });
  }

  mapToEmit(
    fn: MapToEmitFn<EventEnvelope<TListensTo>, EmitPayload<TEmits>, TFolds>,
  ): EventAggregatorInstance<EventEnvelope<TListensTo>, EmitPayload<TEmits>, TFolds> {
    const transientEvents = [...this._listensTo, ...this._emits]
      .filter((eventDef) => eventDef.transient)
      .map((eventDef) => eventDef.name);
    return new EventAggregatorInstance<EventEnvelope<TListensTo>, EmitPayload<TEmits>, TFolds>({
      name: this._name,
      listensTo: this._listensTo.map((eventDef) => eventDef.name),
      listensToEvents: this._listensTo,
      emits: this._emits,
      transientEvents: [...new Set(transientEvents)],
      emitWhen: this._emitWhen ?? (() => true),
      mapToEmit: fn,
      folds: this._folds,
    });
  }
}

type EventAggregatorInstanceCtor<TTriggerEvent, TEmitEvent, TFolds extends AnyContextFold> = {
  /** The aggregator's name, which is then its id. Default: unnamed, a random id. */
  name?: string;
  listensTo: ReadonlyArray<string>;
  /** Definitions of the events the aggregator listens to. */
  listensToEvents?: ReadonlyArray<EventDef>;
  /** The events the aggregator may emit; its emits are checked against them. */
  emits?: ReadonlyArray<EventDef>;
  /** Names of the transient events the aggregator listens to or emits. */
  transientEvents?: ReadonlyArray<string>;
  emitWhen: EmitWhenFn<TTriggerEvent, TFolds>;
  mapToEmit: MapToEmitFn<TTriggerEvent, TEmitEvent, TFolds>;
  /** The `.folds([...])` folds, read through `ctx.folds`. */
  folds?: ReadonlyArray<AnyContextFold>;
};

export class EventAggregatorInstance<
  TTriggerEvent,
  TEmitEvent,
  TFolds extends AnyContextFold = never,
> {
  #id: string;
  #name: string | undefined;
  #listensTo: ReadonlyArray<string>;
  #listensToEvents: ReadonlyArray<EventDef>;
  #emits: ReadonlyArray<EventDef>;
  #transientEvents: ReadonlyArray<string>;
  #emitWhen: EmitWhenFn<TTriggerEvent, TFolds>;
  #mapToEmit: MapToEmitFn<TTriggerEvent, TEmitEvent, TFolds>;
  #folds: ReadonlyArray<AnyContextFold>;

  constructor({
    name,
    listensTo,
    listensToEvents = [],
    emits = [],
    transientEvents = [],
    emitWhen,
    mapToEmit,
    folds = [],
  }: EventAggregatorInstanceCtor<TTriggerEvent, TEmitEvent, TFolds>) {
    if (name !== undefined) assertAgentName(name, 'EventAggregatorInstance');
    this.#name = name;
    this.#id = name ?? `event-aggregator-${crypto.randomUUID()}`;
    this.#listensTo = listensTo;
    this.#listensToEvents = listensToEvents;
    this.#emits = emits;
    this.#transientEvents = transientEvents;
    this.#emitWhen = emitWhen;
    this.#mapToEmit = mapToEmit;
    this.#folds = folds;
  }

  /** The folds `ctx.folds` reads (`.folds([...])`), in declaration order. */
  getFolds(): ReadonlyArray<AnyContextFold> {
    return this.#folds;
  }

  /** What identifies the aggregator in its network, errors, metrics and traces. */
  getId(): string {
    return this.#id;
  }

  /** The name given with `EventAggregator.of(name)`; `undefined` without one. */
  getName(): string | undefined {
    return this.#name;
  }

  getListensTo(): readonly string[] {
    return this.#listensTo;
  }

  /** Definitions of the events this aggregator listens to. */
  getListensToEvents(): ReadonlyArray<EventDef> {
    return this.#listensToEvents;
  }

  /** Events this aggregator may emit (its declared `emits`). */
  getEmits(): ReadonlyArray<EventDef> {
    return this.#emits;
  }

  /** Names of the transient events this aggregator listens to or emits. */
  getTransientEvents(): readonly string[] {
    return this.#transientEvents;
  }

  async invoke(options?: {
    triggerEvent?: TTriggerEvent;
    emit?: (event: TEmitEvent) => void;
    history?: EventHistory;
    /** Reads `ctx.folds`; a network passes a cached one. Without it, reads fold `history`. */
    foldReader?: FoldReader;
  }): Promise<void> {
    const { triggerEvent, emit } = options ?? {};
    const history = options?.history ?? emptyEventHistory;
    const folds = foldAccessors(
      this.#folds as ReadonlyArray<TFolds>,
      options?.foldReader ?? createFoldReader({ history }),
      { compact: false },
    );

    if (triggerEvent == null) {
      return;
    }

    // An invalid emit fails the invocation even when `mapToEmit` catches it.
    let invalidEmit: EmitValidationError | undefined;
    const emitFn = guardEmit(
      emit ??
        ((_event: TEmitEvent): void => {
          // no-op – will be wired by the network at runtime
        }),
      {
        emits: this.#emits,
        source: { agentId: this.#id },
        onInvalidEmit: (error) => {
          invalidEmit ??= error;
        },
      },
    );

    const shouldEmit = await this.#emitWhen({ triggerEvent, history, folds });

    if (!shouldEmit) {
      return;
    }

    try {
      await this.#mapToEmit({ triggerEvent, emit: emitFn, history, folds });
    } catch (error) {
      throw invalidEmit ?? error;
    }
    if (invalidEmit) throw invalidEmit;
  }
}
