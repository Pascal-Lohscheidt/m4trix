import type { Schema as S } from 'effect';
import type { AfterCrash } from './after-crash.js';
// A cycle (the builder makes agents), but only used when `Agent.of` is called.
import { AgentBuilder } from './agent-builder.js';
import { assertAgentName } from './agent-name.js';
import type { AnyAgent } from './agent-network/agent-network.js';
import type { AgentNetworkEventDef } from './agent-network/agent-network-event.js';
import { type EventHistory, emptyEventHistory } from './agent-network/history.js';
import type { AskFn, AskHandler } from './agent-network/replies.js';
import type { RunFn, RunHandler, StartFn, StartHandler } from './agent-network/run-options.js';
import { createCallScope } from './call-scope.js';
import type { AnyContextFold } from './context/context-fold.js';
import {
  createFoldReader,
  type FoldAccessors,
  type FoldReader,
  foldAccessors,
} from './context/fold-reader.js';
import type { DependencyLayerDef, LayersFromDeps } from './dependency-layer.js';
import { type AgentInbox, inboxFrom } from './inbox.js';
import { linkOf, madeFrom } from './invocation-link.js';
import { createOnce, type OnceFn } from './once.js';
import type { Principal } from './principal.js';
import { AgentToolCollection, type AnyToolDefinition } from './tool.js';
import { noopRunTraceScope, type RunTraceScope } from './tracing/network-tracer.js';
import type { UsageReport, UsageReporter } from './usage.js';
import {
  type EmitValidationError,
  guardAsk,
  guardEmit,
  guardRun,
  guardStart,
  type RawAsk,
  type RawRun,
  type RawStart,
} from './validation.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** What an agent's `.logic(...)` gets for every event it handles. */
export type AgentContext<
  TParams = unknown,
  TTriggerEvent = never,
  TEmitEvent = never,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TTools extends AnyToolDefinition = never,
  TFolds extends AnyContextFold = never,
> = {
  /** What the agent was produced with (`.produce(params)`). */
  params: TParams;
  /** The event being handled: one the agent listens to, its payload decoded. */
  triggerEvent: TTriggerEvent;
  /**
   * Publishes one of the agent's declared `emits`: `emit(Answer.make({ text }))`. The payload is a
   * value of the event's type. A durable event is stored encoded with its schema, as JSON,
   * captured at the call (changing the payload afterwards changes nothing stored). Throws
   * `EmitValidationError` for an undeclared event, an invalid payload (also one that does not
   * encode to JSON, e.g. a `Date` under `S.instanceOf(Date)`) or an event none of its channels
   * accepts; the invocation then fails even if the error is caught.
   */
  emit: (event: TEmitEvent) => void;
  /**
   * Emits a request and waits for the answer: `await ask(Request.make(...), Reply)` resolves with
   * the reply's payload (see `AskFn`).
   */
  ask: AskFn<TEmitEvent>;
  /**
   * Runs one of the declared `emits` as a run of its own and waits for its answer:
   * `await run(Research.make({ topic }), { until: ResearchDone })` (see `RunFn`).
   */
  run: RunFn<TEmitEvent>;
  /** Starts a run of its own without waiting for its end (see `StartFn`). */
  start: StartFn<TEmitEvent>;
  /** The dependency layers declared with `.dependsOn(...)`, by name. */
  layers: LayersFromDeps<TDeps>;
  /**
   * The agent's `.tools(...)`, ready to use: they have its layers, `signal`, principal and trace.
   * `tools.get(searchDocs).execute(input)` calls one yourself, `tools.toTools()` gives all of them
   * for the calls of a model, and `tools.with(more)` adds others for this invocation. Describe them
   * to a model with `toJsonSchemas()`, `toOpenAI()`, `toAnthropic()` or `toAiSdk(...)`.
   */
  tools: AgentToolCollection<TTools, TDeps, TEmitEvent>;
  /**
   * Durable event history of the run and its context, read on demand (see `EventHistory`):
   * stored events, read-only, payloads encoded with their event's schema.
   */
  history: EventHistory;
  /**
   * The `.folds([...])` folds, by name: `await folds.conversation()` folds the context's
   * events into the fold's state (cached in a network, so only new events are folded) and
   * returns it, read-only and frozen (`FoldReadStateOf`: it may be the cached state, shared by
   * every reader); pass it to a view (`ContextView.of`) to trim it to a budget. Every call reads
   * again, so a read after `ask` sees the events published meanwhile. In a network, a read also
   * includes every event this invocation emitted before it (it waits until they are stored), and
   * rejects with `AgentAbortedError` when one of them never will be because the run is over.
   * `folds.<name>.compact(...)` replaces a fold's state for good (see `FoldCompact`).
   */
  folds: FoldAccessors<TFolds>;
  /**
   * What waits for the agent in the run while it is at work: `inbox.take()` takes it, so that the
   * agent need not be done first to read it (see `AgentInbox`).
   */
  inbox: AgentInbox<TTriggerEvent>;
  /** Who the run acts for (from `auth`); `undefined` for anonymous runs. */
  principal: Principal | undefined;
  /**
   * Which process has begun with this event: 1, or more when the one before was gone in the middle of
   * it. The logic then begins at its top again (see `AgentBuilder.afterCrash`).
   */
  attempt: number;
  /** Takes a step that must not be taken twice, such as a payment, and stores its result (see `OnceFn`). */
  once: OnceFn;
  /** The trace of this invocation: open a span of your own in it, around a model call for example. */
  tracing: RunTraceScope;
} & AgentRunControls;

/** An agent's `.logic(...)`: what it returns is not looked at, so it may return nothing. */
export type AgentLogic<
  TParams,
  TTriggerEvent,
  TEmitEvent,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
  TTools extends AnyToolDefinition,
  TFolds extends AnyContextFold,
> = (
  ctx: AgentContext<TParams, TTriggerEvent, TEmitEvent, TDeps, TTools, TFolds>,
) => void | Promise<void>;

/** Run lifecycle controls every agent invocation receives. */
export type AgentRunControls = {
  /**
   * Aborted when the invocation's run ends (completed, failed, cancelled, timed out) or the
   * network shuts down. Pass it to fetch/LLM calls so they stop with the run.
   *
   * When the run was cancelled, this is the moment to finish: keep what was said so far, give back
   * what was reserved. The durable events that the agent emits until it returns are still stored and
   * streamed, before the end of the run, which waits up to 5 seconds for that. No agent gets them,
   * and they answer no `ask`. After any other end of the run nothing it emits is kept.
   *
   * Return soon after it aborts. The end of the run does not wait for an agent that never reads its
   * `signal`.
   */
  signal: AbortSignal;
  /**
   * Ends the run as completed, after this invocation's earlier emits are published. Agents that are
   * still at work in it are stopped, also with an event that was sent into the run just before
   * (`whenBusy: 'steer'`). With `endsOn` such an event waits for the end of the run instead.
   */
  complete: () => void;
  /** Ends the run as failed with `error`, whatever the network's `onAgentError` policy. */
  fail: (error: unknown) => void;
  /**
   * Records what a model call used (tokens, cost) on the run: summed per run and model, passed
   * to the tracer's `onUsage`, included in the run-end event, and checked against the run's
   * `maxTokens` / `maxCostUsd`. A no-op outside a network.
   *
   * A run that is over its budget fails, and no agent begins in it any more. What you emit right
   * after the report, before you wait for anything, still gets out: if that is the answer the run
   * ends with, the run is completed.
   */
  reportUsage: (usage: UsageReport) => void;
};

/** What `.produce()` makes an agent of. */
export type AgentDefinition<
  TParams,
  TTriggerEvent,
  TEmitEvent,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
  TTools extends AnyToolDefinition,
  TFolds extends AnyContextFold,
> = {
  readonly name: string;
  readonly params: TParams;
  readonly logic: AgentLogic<TParams, TTriggerEvent, TEmitEvent, TDeps, TTools, TFolds>;
  readonly listensTo: ReadonlyArray<EventDef>;
  readonly emits: ReadonlyArray<EventDef>;
  /** Names of the `emits` declared with `{ reply: true }` (see `EmitsOptions.reply`). */
  readonly replyEvents: ReadonlyArray<string>;
  readonly dependencyLayers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;
  readonly tools: ReadonlyArray<TTools>;
  readonly concurrency: number;
  readonly parallel: number;
  readonly afterCrash: AfterCrash;
  readonly folds: ReadonlyArray<AnyContextFold>;
};

/**
 * What `.invoke(…)` takes in place of a network: the event, and stand-ins for what the logic uses.
 * Give an agent what its logic reads, and leave out the rest.
 */
export type AgentInvokeOptions<
  TTriggerEvent,
  TEmitEvent,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
> = {
  /**
   * The event to handle: `Question.makeBound({}, { text })`. Needed when the logic reads
   * `triggerEvent`: without one, that throws. Only logic that never does can go without.
   */
  triggerEvent?: TTriggerEvent;
  /** Gets each event the agent emits, once it is checked. Without it, they go nowhere. */
  emit?: (event: TEmitEvent) => void;
  /**
   * Answers `ask` with the payload of the reply (for a list of replies: with the event). Without it,
   * `ask` rejects.
   */
  ask?: AskHandler<TEmitEvent>;
  /**
   * Answers `run` with the payload of the event it waits for (for a list of them: with the event).
   * Without it, `run` rejects.
   */
  run?: RunHandler<TEmitEvent>;
  /** Stands in for `start`: resolves with the handle that the logic uses. Without it, `start` rejects. */
  start?: StartHandler<TEmitEvent>;
  /** What the logic gets as `layers`: `{ Db: Db.make(fakeDb) }`. Without it, there are none. */
  layers?: LayersFromDeps<TDeps>;
  /** What the logic reads as `history`, and as `folds`. Empty without it. */
  history?: EventHistory;
  /**
   * The events that wait for the agent (`ctx.inbox`). It takes them out of the list, to which you may
   * add some while it is at work. Without it, nothing waits.
   */
  inbox?: TTriggerEvent[] | AgentInbox<TTriggerEvent>;
  /** Who the run acts for (`ctx.principal`). Without it, nobody: the run is anonymous. */
  principal?: Principal;
  /** The `ctx.attempt` that the logic gets. Default 1. */
  attempt?: number;
  /** Gets the spans that the logic and its tools open. Without it, they are dropped. */
  tracing?: RunTraceScope;
  /** Aborts the invocation. Without one, the logic gets a signal that never aborts. */
  signal?: AbortSignal;
  /** Called when the logic calls `complete()`. Without it, that does nothing. */
  complete?: () => void;
  /** Called when the logic calls `fail(error)`. Without it, `invoke` rejects with the error. */
  fail?: (error: unknown) => void;
  /** Gets what the logic and its tools report with `reportUsage()`. Without it, that is dropped. */
  reportUsage?: UsageReporter;
};

/** What a network passes besides: nobody else can make these. */
export type RuntimeInvokeOptions<
  TTriggerEvent,
  TEmitEvent,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
> = AgentInvokeOptions<TTriggerEvent, TEmitEvent, TDeps> & {
  /** Reads `ctx.folds` with the fold cache. Without it, every read folds `history` from scratch. */
  foldReader?: FoldReader;
  /**
   * Whether an agent that a tool of `tools.with(…)` brings is there. Without it, every such tool is
   * taken.
   */
  hasAgent?: (agent: AnyAgent) => boolean;
};

/** Reading the event that `invoke` did not get throws. A copy of the context leaves it out. */
const tellOfMissingEvent = (context: object, agentId: string) =>
  Object.defineProperty(context, 'triggerEvent', {
    enumerable: false,
    get() {
      throw new Error(
        `Agent "${agentId}" was invoked without a triggerEvent, which its logic reads: ` +
          'pass one, such as invoke({ triggerEvent: MyEvent.makeBound({}, payload) })',
      );
    },
  });

/** An agent ready to register: `Agent.of(name)…logic(…)`, then `.produce(params)`. */
export class Agent<
  TParams = unknown,
  TTriggerEvent = never,
  TEmitEvent = never,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TTools extends AnyToolDefinition = never,
  TFolds extends AnyContextFold = never,
> {
  readonly #definition: AgentDefinition<TParams, TTriggerEvent, TEmitEvent, TDeps, TTools, TFolds>;
  /** Names of `getEmits()`, for the tools an invocation adds. */
  readonly #declaredEmits: readonly string[];

  /**
   * Starts building an agent named `name`: chain `.listensTo([...])`, `.emits([...])`,
   * `.logic(...)` and so on, then pass it to `registerAgent`. The name is what identifies the
   * agent everywhere one is reported: errors, wiring messages, metrics, traces, run failures and
   * the `meta.agentId` of its events, the same in every process. It has 1 to 64 letters, digits,
   * underscores or dashes (throws otherwise) and is unique in a network: name a second instance of
   * one agent with `.produce(params, { name })`.
   *
   * ```ts
   * const answerer = Agent.of('answerer')
   *   .listensTo([Question])
   *   .emits([Answer])
   *   .logic(async ({ triggerEvent, emit }) => {
   *     emit(Answer.make({ text: `You asked: ${triggerEvent.payload.text}` }));
   *   });
   * ```
   */
  static of(name: string): AgentBuilder<unknown, never> {
    return AgentBuilder.named(name);
  }

  private constructor(
    definition: AgentDefinition<TParams, TTriggerEvent, TEmitEvent, TDeps, TTools, TFolds>,
  ) {
    assertAgentName(definition.name, 'Agent');
    this.#definition = definition;
    this.#declaredEmits = this.getEmits().map((def) => def.name);
  }

  /** @internal The agent `.produce()` returns. */
  static create<
    TParams,
    TTriggerEvent,
    TEmitEvent,
    TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
    TTools extends AnyToolDefinition,
    TFolds extends AnyContextFold,
  >(
    definition: AgentDefinition<TParams, TTriggerEvent, TEmitEvent, TDeps, TTools, TFolds>,
  ): Agent<TParams, TTriggerEvent, TEmitEvent, TDeps, TTools, TFolds> {
    return new Agent(definition);
  }

  /** The folds `ctx.folds` reads (`.folds([...])`), in declaration order. */
  getFolds(): ReadonlyArray<AnyContextFold> {
    return this.#definition.folds;
  }

  /** @internal Emitted events (its own and its tools') that only answer an `ask`. */
  getReplyEvents(): readonly string[] {
    const { replyEvents, tools } = this.#definition;
    return [...new Set([...replyEvents, ...tools.flatMap((tool) => tool.replyEvents ?? [])])];
  }

  /** Events this agent and its tools may emit (their declared `emits`). */
  getEmits(): ReadonlyArray<EventDef> {
    const { emits, tools } = this.#definition;
    const all = [...emits, ...tools.flatMap((tool) => tool.emitEvents)];
    return all.filter((def, i) => all.findIndex((other) => other.name === def.name) === i);
  }

  /** The events this agent listens to. Empty: every event. */
  getListensTo(): ReadonlyArray<EventDef> {
    return this.#definition.listensTo;
  }

  /** Max concurrent invocations of this agent across runs; `Infinity` when uncapped. */
  getConcurrency(): number {
    return this.#definition.concurrency;
  }

  /** How many events of one run this agent handles at once; `Infinity` for all of them. */
  getParallel(): number {
    return this.#definition.parallel;
  }

  /** What becomes of what this agent had begun when its process crashed (see `AgentBuilder.afterCrash`). */
  getAfterCrash(): AfterCrash {
    return this.#definition.afterCrash;
  }

  /** @internal Names of the transient events it listens to or emits (its tools' emits included). */
  getTransientEvents(): readonly string[] {
    const { listensTo, emits, tools } = this.#definition;
    const all = [...listensTo, ...emits, ...tools.flatMap((tool) => tool.emitEvents)];
    return [...new Set(all.filter((event) => event.transient).map((event) => event.name))];
  }

  /** The layers of `.dependsOn(…)` and those that its tools need. */
  getDependencyLayers(): ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>> {
    return this.#definition.dependencyLayers;
  }

  /** The tools of `.tools(…)`. */
  getTools(): ReadonlyArray<TTools> {
    return this.#definition.tools;
  }

  /** @internal The agents its tools bring (`ToolDefinition.agents`), for the network to register. */
  getAgents(): ReadonlyArray<AnyAgent> {
    return [...new Set(this.#definition.tools.flatMap((tool) => tool.agents ?? []))];
  }

  /**
   * Runs the logic once, without a network: for a test, with an event and stand-ins for what it
   * uses. Rejects with what the logic throws, with the error of `fail(error)`, and with the
   * `EmitValidationError` of an invalid emit. In a test, `.invoke(…)` of the builder does the same.
   */
  async invoke(options?: AgentInvokeOptions<TTriggerEvent, TEmitEvent, TDeps>): Promise<void> {
    const { params, logic, emits, tools, folds } = this.#definition;
    const { triggerEvent, emit, ask, layers, history, principal, tracing } = options ?? {};
    const { foldReader, hasAgent }: RuntimeInvokeOptions<TTriggerEvent, TEmitEvent, TDeps> =
      options ?? {};
    const agentId = this.getId();
    const layersObj = (layers ?? {}) as LayersFromDeps<TDeps>;
    const signal = options?.signal ?? new AbortController().signal;
    const complete =
      options?.complete ??
      ((): void => {
        // no-op – there is no run to end outside a network
      });
    // Outside a network, `fail()` rejects the invocation once logic returns.
    let standaloneFailure: { error: unknown } | undefined;
    const fail =
      options?.fail ??
      ((error: unknown): void => {
        standaloneFailure ??= { error };
      });

    const reportUsage: UsageReporter =
      options?.reportUsage ??
      ((): void => {
        // no-op – there is no run to record usage on outside a network
      });

    const rawEmit =
      emit ??
      ((_event: TEmitEvent): void => {
        // no-op – will be wired by the network at runtime
      });
    const outsideNetwork = (what: string) => async () => {
      throw new Error(
        `${what} is only available to an agent running in a network: ` +
          `in a test, pass \`${what}\` to \`invoke\``,
      );
    };
    const rawAsk = (ask ?? outsideNetwork('ask')) as RawAsk;
    const rawRun = (options?.run ?? outsideNetwork('run')) as RawRun;
    const rawStart = (options?.start ?? outsideNetwork('start')) as RawStart;
    // An invalid emit fails the invocation even when the logic catches it.
    let invalidEmit: EmitValidationError | undefined;
    const onInvalidEmit = (error: EmitValidationError): void => {
      invalidEmit ??= error;
    };
    const guard = { emits, source: { agentId }, onInvalidEmit };

    const triggerMeta =
      triggerEvent &&
      typeof triggerEvent === 'object' &&
      'meta' in triggerEvent &&
      triggerEvent.meta &&
      typeof triggerEvent.meta === 'object'
        ? (triggerEvent.meta as { runId?: string; contextId?: string; eventId?: string })
        : undefined;

    const {
      runId = crypto.randomUUID(),
      contextId = crypto.randomUUID(),
      eventId = crypto.randomUUID(),
    } = triggerMeta ?? {};
    const once = linkOf(emit)?.once ?? createOnce({ runId, agentId, eventId });
    const tracingScope = tracing ?? noopRunTraceScope({ runId, contextId });
    const invocation = createCallScope(signal);
    const inbox = options?.inbox ?? [];
    try {
      const context: Parameters<typeof logic>[0] = {
        params,
        triggerEvent: triggerEvent as TTriggerEvent,
        emit: madeFrom(rawEmit, guardEmit(rawEmit, guard)),
        ask: guardAsk<TEmitEvent>(rawAsk, guard),
        run: guardRun<TEmitEvent>(rawRun, guard, invocation),
        start: guardStart<TEmitEvent>(rawStart, guard),
        layers: layersObj,
        // Tools check emits against their own declared events.
        tools: new AgentToolCollection(tools, layersObj, rawEmit, rawAsk, {
          agentId,
          onInvalidEmit,
          signal,
          complete,
          tracing: tracingScope,
          reportUsage,
          principal,
          runId,
          contextId,
          emits: this.#declaredEmits,
          dependencyLayers: this.#definition.dependencyLayers,
          hasAgent,
          run: rawRun,
          start: rawStart,
        }),
        history: history ?? emptyEventHistory,
        folds: foldAccessors(
          folds as ReadonlyArray<TFolds>,
          foldReader ?? createFoldReader({ history: history ?? emptyEventHistory }),
        ),
        inbox: Array.isArray(inbox) ? inboxFrom(inbox) : inbox,
        principal,
        attempt: options?.attempt ?? 1,
        once: once.within({ signal }),
        tracing: tracingScope,
        // Who has it knows when the run is cancelled.
        get signal() {
          invocation.heed();
          return signal;
        },
        complete,
        fail,
        reportUsage,
      };
      if (triggerEvent === undefined) tellOfMissingEvent(context, agentId);
      await logic(context);
    } catch (error) {
      throw invalidEmit ?? error;
    } finally {
      invocation.end();
    }
    if (invalidEmit) throw invalidEmit;
    if (standaloneFailure) throw standaloneFailure.error;
  }

  /**
   * What identifies the agent in its network, errors, metrics and traces: the name given with
   * `Agent.of(name)` or `.produce(params, { name })`.
   */
  getId(): string {
    return this.#definition.name;
  }
}
