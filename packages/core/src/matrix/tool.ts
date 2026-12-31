import { Result, Schema as S, SchemaGetter } from 'effect';
import type * as Duration from 'effect/Duration';
import type { EmitPayload, EmitsOptions } from './agent-builder.js';
import type { AnyAgent } from './agent-network/agent-network.js';
import type { AgentNetworkEventDef } from './agent-network/agent-network-event.js';
import { beginCallWith, type PlacedCall } from './agent-network/place.js';
import type { AskFn, AskHandler } from './agent-network/replies.js';
import type { RunFn, RunHandler, StartFn, StartHandler } from './agent-network/run-options.js';
import { storedJsonOf } from './agent-network/stored-payload.js';
import { createCallScope } from './call-scope.js';
import {
  assertUniqueLayerNames,
  type DependencyLayerDef,
  type LayerArgs,
  type LayersFromDeps,
  type LayersIn,
  layersIn,
  ONE_PER_NAME,
} from './dependency-layer.js';
import { LONGEST_TIMER, toMillis } from './duration.js';
import { linkOf, madeFrom } from './invocation-link.js';
import type { ItemArgs, ItemsIn } from './item-args.js';
import { decodeWire, jsonCodecOf } from './json-codec.js';
import type { ModelMessage, ModelToolContent } from './model/chat-model.js';
import { createOnce, type OnceFn } from './once.js';
import { createPausableTimer } from './pausable-timer.js';
import type { Principal } from './principal.js';
import {
  describeCause,
  ToolApprovalError,
  ToolDefinitionError,
  ToolExecutionError,
  ToolInputError,
  type ToolModelResult,
  ToolOutputError,
  ToolTimeoutError,
  toToolModelError,
} from './tool-errors.js';
import {
  type AiSdkHelpers,
  type AiSdkTool,
  type AnthropicTool,
  deriveToolJsonSchema,
  type OpenAIFunctionTool,
  type ToolJsonSchema,
  toAiSdkTools,
  toAnthropicTools,
  toOpenAITools,
} from './tool-formatters.js';
import {
  modelContentOf,
  partsOfReturn,
  type ToolContent,
  ToolResult,
  type ToolReturn,
} from './tool-result.js';
import type { ToolSource, ToolSourceContext } from './tool-source.js';
import {
  givenJsonSchema,
  inputSchemaOf,
  type JsonSchemaToolOptions,
} from './tool-sources/json-schema-tool.js';
import type { RunSpan, RunTraceScope } from './tracing/network-tracer.js';
import type { UsageReport, UsageReporter } from './usage.js';
import {
  type EmitValidationError,
  guardAsk,
  guardEmit,
  guardRun,
  guardStart,
  handled,
  isEmitValidationError,
  type RawAsk,
  type RawRun,
  type RawStart,
} from './validation.js';
import { toValidationIssues, type ValidationIssue } from './validation-issue.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

export type ToolSchema<TInput = unknown, TOutput = unknown> = {
  readonly name: string;
  readonly description: string;
  readonly input: S.Schema<TInput>;
  readonly output: S.Schema<TOutput>;
};

export type ToolEmitFn<TEvent = never> = (event: TEvent) => void;

/**
 * What a tool gets for a call.
 *
 * It has no `inbox`: what waits is the agent's, which knows what to make of it. If a tool took a
 * message, the model that called it would never see it. Let the agent look between two calls, and
 * give the tool what it needs as `input`.
 */
export type ToolExecutionContext<TInput, TLayers, TEmits extends EventDef = never> = {
  readonly input: TInput;
  readonly layers: TLayers;
  /**
   * Publishes one of the tool's declared `emits`: `emit(Progress.make({ done: 1 }))`. Throws
   * `EmitValidationError` for anything else; inside an agent that fails the agent's invocation.
   */
  readonly emit: ToolEmitFn<EmitPayload<TEmits>>;
  /**
   * Emits a request and waits for the answer: `await ask(Request.make(...), Reply)` resolves with
   * the reply's payload (see `AskFn`).
   */
  readonly ask: AskFn<EmitPayload<TEmits>>;
  /**
   * Runs one of the declared `emits` as a run of its own and waits for its answer (see `RunFn`). It
   * ends with this attempt of the call: at its timeout as well.
   */
  readonly run: RunFn<EmitPayload<TEmits>>;
  /**
   * Starts a run of its own without waiting for its end (see `StartFn`): it goes on when the call
   * is over, until the calling agent's run ends.
   */
  readonly start: StartFn<EmitPayload<TEmits>>;
  /**
   * Takes a step that must not be taken twice, such as a payment, and stores its result (see
   * `OnceFn`). Its keys are those of this call. When the tool is tried again (`.retry`), a step that
   * had worked gives its result.
   */
  readonly once: OnceFn;
  readonly toolCallId: string;
  /**
   * The calling agent's signal: aborted when its run ends. Never aborts for unbound use. After a
   * cancel, the tool may finish and emit what is left to say, as the agent may (see
   * `AgentRunControls.signal`), for as long as the agent waits for it.
   */
  readonly signal: AbortSignal;
  /** Ends the calling agent's run as completed (e.g. a `final_answer` tool). No-op outside a run. */
  readonly complete: () => void;
  /**
   * Records what a model call made by the tool used on the calling agent's run (see the agent's
   * `reportUsage`), attributed to this tool call. No-op outside a run.
   */
  readonly reportUsage: (usage: UsageReport) => void;
  /** Who the calling agent's run acts for (from `auth`); `undefined` for anonymous runs. */
  readonly principal: Principal | undefined;
};

/** Run lifecycle controls an agent hands to the tools it binds. */
export type ToolRunControls = {
  readonly signal?: AbortSignal;
  readonly complete?: () => void;
  /** The invocation's trace scope: every tool call opens a `tool` span in it. */
  readonly tracing?: RunTraceScope;
  /** Records usage on the invocation's run. */
  readonly reportUsage?: UsageReporter;
  /** The run's principal, handed to every tool call. */
  readonly principal?: Principal;
  /** The calling agent, named on `EmitValidationError`s of the tools' emits. */
  readonly agentId?: string;
  /** Told about every invalid emit of the tools, so it fails the agent's invocation. */
  readonly onInvalidEmit?: (error: EmitValidationError) => void;
  /** The run and the conversation the tools work for. */
  readonly runId?: string;
  readonly contextId?: string;
  /** Names of the events the agent declares: tools added with `with()` may emit no others. */
  readonly emits?: ReadonlyArray<string>;
  /** The layers the agent declares: tools added with `with()` may need no others. */
  readonly dependencyLayers?: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;
  /** Whether the network has an agent that a tool brings; without it, every one is taken. */
  readonly hasAgent?: (agent: AnyAgent) => boolean;
  /** Begin runs in the invocation's. */
  readonly run?: RunHandler<{ name: string; payload: unknown }>;
  readonly start?: StartHandler<{ name: string; payload: unknown }>;
};

type ToolExecuteFn<TInput, TOutput, TLayers, TEmits extends EventDef> = (
  ctx: ToolExecutionContext<TInput, TLayers, TEmits>,
) => ToolReturn<TOutput> | Promise<ToolReturn<TOutput>>;

/** The output of a tool: the declared one, or what its function returns where none is declared. */
type OutputOf<TDeclared, TReturned> = unknown extends TDeclared ? TReturned : TDeclared;

/** What came of a call: the output, checked, and what the model gets to see in place of it. */
type Returned<TOutput> = { readonly output: TOutput; readonly content?: ModelToolContent };

/** What a `needsApproval` function may go by, besides the input of the call. */
export type ToolApprovalContext<TLayers> = Pick<
  ToolExecutionContext<unknown, TLayers>,
  'layers' | 'principal' | 'toolCallId' | 'signal'
>;

type ApprovalRule<TInput, TLayers> = (
  input: TInput,
  ctx: ToolApprovalContext<TLayers>,
) => boolean | Promise<boolean>;

type ConstructorParams<
  TInput,
  TOutput,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint>,
  TEmits extends EventDef,
> = {
  name: string;
  description: string;
  inputSchema: S.Schema<TInput>;
  /** Without it, the output is whatever the function returns, as long as JSON can hold it. */
  outputSchema?: S.Schema<TOutput>;
  layers: ReadonlyArray<TDeps>;
  emits: ReadonlyArray<TEmits>;
  /** Names of the `emits` declared with `{ reply: true }`. */
  replyEvents?: ReadonlyArray<string>;
  timeoutMs?: number;
  retry?: RetryPolicy;
  /** Told to models instead of what the input schema gives. */
  jsonSchema?: ToolJsonSchema;
  approvalRule?: ApprovalRule<TInput, LayersFromDeps<TDeps>>;
  /** What `.rerunAfterCrash()` was told. */
  rerunAfterCrash?: boolean;
};

/** Opt-in retries for a tool's execution errors (see `Tool#retry`). */
export type ToolRetryOptions = {
  /** Extra attempts after the first one fails. `0` disables retries. */
  readonly times: number;
  /**
   * Wait before retry `n` (1-based): `base * factor^(n - 1)`, capped at `max`. Without it,
   * retries start immediately.
   */
  readonly backoff?: {
    readonly base: Duration.Input;
    /** Growth per retry; `1` waits `base` every time. Defaults to `2`. */
    readonly factor?: number;
    readonly max?: Duration.Input;
  };
};

type RetryPolicy = { times: number; baseMs: number; factor: number; maxMs: number };

type AnyLayers = LayersFromDeps<DependencyLayerDef<string, unknown, S.Constraint>>;
type AnyToolEmitFn = ToolEmitFn<unknown>;

/** The `ask`, `run` or `start` of a tool used without a network: nobody could answer. */
const outsideNetwork = (what: string) => async (): Promise<never> => {
  throw new Error(
    `${what} is only available to a tool of an agent running in a network: ` +
      `in a test, pass \`${what}\` to \`bind\``,
  );
};

/** What a call has in place of a run and an event when there are none. */
const noRun = () => ({ runId: crypto.randomUUID(), eventId: crypto.randomUUID() });

type BindableTool = {
  bind(options: RuntimeBindOptions<AnyLayers, EventDef>): BoundTool;
};

/** Per-call options for a bound tool, e.g. from a provider's tool call. */
export type ToolExecuteOptions = {
  /**
   * The provider's tool call id. When omitted, the call gets one of its own: after a crash, the call
   * with the same input has the same one.
   */
  readonly toolCallId?: string;
  /** Aborts this call only, in addition to the signal the tool was bound with. */
  readonly signal?: AbortSignal;
  /** Someone allowed this call: runs it although it needs an approval. */
  readonly approved?: boolean;
};

export type BoundTool<TInput = unknown, TOutput = unknown> = {
  readonly schema: ToolSchema<TInput, TOutput>;
  /** Provider-neutral JSON Schema of the tool (name, description, input parameters). */
  toJsonSchema(): ToolJsonSchema;
  /**
   * Whether this call runs only with `{ approved: true }` (see `Tool#needsApproval`). `false` for
   * an input the tool does not take: the call then fails with `ToolInputError`.
   */
  needsApproval(input: unknown, options?: ToolExecuteOptions): Promise<boolean>;
  /** See `ToolDefinition`. */
  readonly rerunAfterCrash?: boolean;
  /**
   * Runs the tool. Rejects with `ToolInputError`, `ToolExecutionError`, `ToolOutputError` or
   * `ToolTimeoutError`; when the call is cancelled (bound or per-call signal aborted) it rejects
   * with the signal's reason instead. An invalid emit of the tool rejects with the
   * `EmitValidationError` itself (never retried, never a model result). A call that needs an
   * approval rejects with `ToolApprovalError` unless you pass `{ approved: true }`.
   *
   * Wait for it, or handle its rejection: nobody else tells you of a failure. One that nobody
   * handles does not end the process, as the calls that an agent leaves open reject with its run.
   *
   * Of a `Tool.result` it gives the `output`. What the model is shown is in `executeForModel`.
   */
  execute(input: unknown, options?: ToolExecuteOptions): Promise<TOutput>;
  /**
   * Runs the tool and resolves with a result to hand back to the model, so it can correct its
   * arguments or try something else. Never rejects for tool failures; cancellation still
   * rejects with the signal's reason so the run stops, and a missing approval with
   * `ToolApprovalError`: ask `needsApproval` first.
   */
  executeForModel(input: unknown, options?: ToolExecuteOptions): Promise<ToolModelResult<TOutput>>;
};

/** The arguments of a call: the input may be left out where the tool does not need one. */
type ToolCallArgs<TInput> =
  Record<never, never> extends TInput
    ? [input?: TInput, options?: ToolExecuteOptions]
    : [input: TInput, options?: ToolExecuteOptions];

/** A tool of an agent, to call from its logic: what `tools.get(definition)` returns. */
export type CallableTool<TInput = unknown, TOutput = unknown> = {
  /**
   * Runs the tool with a value of its input type. Rejects as `BoundTool.execute` does: with
   * `ToolApprovalError` too, for a call that needs an approval and has no `{ approved: true }`.
   */
  execute(...args: ToolCallArgs<TInput>): Promise<TOutput>;
  /** Whether this call runs only with `{ approved: true }` (see `Tool#needsApproval`). */
  needsApproval(...args: ToolCallArgs<TInput>): Promise<boolean>;
};

/** What `tool.bind(…)` takes in place of an agent: give the tool what its function uses. */
export type ToolBindOptions<TLayers, TEmits extends EventDef = never> = {
  /** What the tool gets as `layers`; `{}` for one that needs none. */
  readonly layers: TLayers;
  /** Gets each event the tool emits, once it is checked. Without it, they go nowhere. */
  readonly emit?: ToolEmitFn<EmitPayload<TEmits>>;
  /** Answers the tool's `ask` with the payload of the reply. Without it, `ask` rejects. */
  readonly ask?: AskHandler<EmitPayload<TEmits>>;
  /** Answers the tool's `run` with the payload it waits for. Without it, `run` rejects. */
  readonly run?: RunHandler<EmitPayload<TEmits>>;
  /** Stands in for the tool's `start`. Without it, `start` rejects. */
  readonly start?: StartHandler<EmitPayload<TEmits>>;
  /** Aborts every call. Without it, only the signal of a call does. */
  readonly signal?: AbortSignal;
  /** Called when the tool calls `complete()`. Without it, that does nothing. */
  readonly complete?: () => void;
  /** When set, every call opens a `tool` span (raw input) and ends it with the output or error. */
  readonly tracing?: RunTraceScope;
  /** Receives the tool's `reportUsage()` calls, with the tool call as their source. */
  readonly reportUsage?: UsageReporter;
  /** The calling run's principal (`ctx.principal` of every call). */
  readonly principal?: Principal;
};

/** What the tools of an agent are bound with besides. */
type RuntimeBindOptions<TLayers, TEmits extends EventDef = never> = ToolBindOptions<
  TLayers,
  TEmits
> & {
  /** The calling agent, named on `EmitValidationError`s of the tool's emits. */
  readonly agentId?: string;
  /**
   * Told about every invalid emit of the tool (`EmitValidationError`) before it is thrown, even
   * when the tool or its caller catches it.
   */
  readonly onInvalidEmit?: (error: EmitValidationError) => void;
};

export type ToolDefinition<
  TInput = unknown,
  TOutput = unknown,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TEmits extends EventDef = never,
> = {
  readonly schema: ToolSchema<TInput, TOutput>;
  readonly dependencyLayers: ReadonlyArray<TDeps>;
  readonly emitEvents: ReadonlyArray<TEmits>;
  /** Names of the `emitEvents` declared with `{ reply: true }` (see `EmitsOptions.reply`). */
  readonly replyEvents?: ReadonlyArray<string>;
  /**
   * Agents that the tool gives work to: what it begins a run with (`run`, `start`) goes to those of
   * them that listen to it, and to nobody else. A network that gets an agent with this tool adds them,
   * so nobody has to register them. They are on no channel, and publish where the agent does that the
   * tool works for, as far as its channels take the event. See `subAgentTool`.
   */
  readonly agents?: ReadonlyArray<AnyAgent>;
  /**
   * Whether a call runs again that was at work when its server died (see `Tool#rerunAfterCrash`).
   * Not set: yes, unless somebody has approved the call.
   */
  readonly rerunAfterCrash?: boolean;
  /** Provider-neutral JSON Schema of the tool (name, description, input parameters). */
  toJsonSchema(): ToolJsonSchema;
  bind(options: ToolBindOptions<LayersFromDeps<TDeps>, TEmits>): BoundTool<TInput, TOutput>;
};

export type AnyToolDefinition = ToolDefinition<
  S.Schema.Type<S.Constraint>,
  S.Schema.Type<S.Constraint>,
  DependencyLayerDef<string, unknown, S.Constraint>,
  EventDef
>;

export type ToolDeps<T> =
  T extends ToolDefinition<
    S.Schema.Type<S.Constraint>,
    S.Schema.Type<S.Constraint>,
    infer D,
    EventDef
  >
    ? D
    : never;

/**
 * Tool names every supported provider accepts: OpenAI allows `^[a-zA-Z0-9_-]{1,64}$`, Anthropic
 * the same characters up to 128, so the intersection is enforced.
 */
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function assertValidToolName(name: string): void {
  if (!TOOL_NAME_PATTERN.test(name)) {
    throw new ToolDefinitionError(
      name,
      `Invalid tool name ${JSON.stringify(name)}: tool names must match ^[a-zA-Z0-9_-]{1,64}$ ` +
        '(letters, digits, underscores and dashes) so every LLM provider accepts them.',
    );
  }
}

/** A controller aborted (with the same reason) as soon as any of `signals` aborts. */
function followSignals(signals: ReadonlyArray<AbortSignal>): {
  controller: AbortController;
  dispose: () => void;
} {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const source of signals) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    const onAbort = (): void => controller.abort(source.reason);
    source.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => source.removeEventListener('abort', onAbort));
  }
  const dispose = (): void => {
    for (const cleanup of cleanups) cleanup();
  };
  return { controller, dispose };
}

/**
 * One signal aborted as soon as any of `signals` aborts; a single defined signal is returned
 * unchanged. `dispose()` detaches the listeners once the call is over.
 */
function linkAbortSignals(signals: ReadonlyArray<AbortSignal | undefined>): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const defined = signals.filter((s): s is AbortSignal => s !== undefined);
  if (defined.length === 1) return { signal: defined[0] as AbortSignal, dispose: () => {} };
  const { controller, dispose } = followSignals(defined);
  return { signal: controller.signal, dispose };
}

/** Tracing must never fail a tool: a throwing tracer just means no span. */
function startToolSpan(
  tracing: RunTraceScope | undefined,
  toolName: string,
  input: unknown,
): RunSpan | undefined {
  try {
    return tracing?.startRun('tool', toolName, input);
  } catch {
    return undefined;
  }
}

async function endToolSpan(span: RunSpan | undefined, output: unknown, error?: unknown) {
  if (!span) return;
  try {
    await span.end(
      output,
      error === undefined || error instanceof Error ? error : new Error(describeCause(error)),
    );
  } catch {
    // A failing tracer must not fail the tool.
  }
}

/** Resolves after `ms`, or rejects with the signal's reason as soon as it aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.min(ms, LONGEST_TIMER),
    );
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Settles `call` only once the agent it works for has its place again (`.concurrency(n)`), however
 * it ends: what the agent does next is not to come on top of what others do.
 */
async function settleInPlace<T>(
  placed: PlacedCall,
  call: Promise<T>,
  signals: ReadonlyArray<AbortSignal | undefined>,
): Promise<T> {
  try {
    return await call;
  } finally {
    const turn = placed.end();
    if (turn) {
      await turn;
      for (const signal of signals) signal?.throwIfAborted();
    }
  }
}

/**
 * Runs one attempt of a tool. Rejects with the run's abort reason when cancelled, with
 * `ToolTimeoutError` when `timeoutMs` elapses (aborting the attempt's own signal), and with
 * `ToolExecutionError` when the tool throws. No time passes while `placed` waits for a place.
 */
async function runAttempt<TOutput>(
  toolName: string,
  run: (signal: AbortSignal) => TOutput | Promise<TOutput>,
  outer: AbortSignal,
  timeoutMs: number | undefined,
  attemptNumber: number,
  placed: PlacedCall | undefined,
): Promise<TOutput> {
  if (timeoutMs === undefined) {
    try {
      return await run(outer);
    } catch (cause) {
      // Cancellation is not a tool failure: let it stop the caller.
      if (outer.aborted) throw outer.reason;
      // An invalid emit is a contract violation of the agent's run, not a retryable tool error.
      if (isEmitValidationError(cause)) throw cause;
      throw new ToolExecutionError(toolName, cause, attemptNumber);
    }
  }
  // The attempt gets its own signal so a timeout aborts the tool without aborting the run.
  const attempt = followSignals([outer]);
  let onTimeout = (_error: ToolTimeoutError): void => {};
  let timedOut: ToolTimeoutError | undefined;
  const timer = createPausableTimer(timeoutMs, () => {
    timedOut = new ToolTimeoutError(toolName, timeoutMs);
    attempt.controller.abort(timedOut);
    onTimeout(timedOut);
  });
  attempt.controller.signal.addEventListener('abort', timer.letGo, { once: true });
  try {
    const timeout = new Promise<never>((_, reject) => {
      onTimeout = reject;
    });
    if (placed) placed.keepTime(timer);
    else timer.run(true);
    return await Promise.race([
      Promise.resolve().then(() => run(attempt.controller.signal)),
      timeout,
    ]);
  } catch (cause) {
    if (outer.aborted) throw outer.reason;
    if (timedOut) throw timedOut;
    if (isEmitValidationError(cause)) throw cause;
    throw new ToolExecutionError(toolName, cause, attemptNumber);
  } finally {
    timer.stop();
    attempt.dispose();
  }
}

/** What `.tools()` takes: `.tools(search, refund)` or `.tools([search, refund])`. */
export type ToolArgs = ItemArgs<AnyToolDefinition>;

/** The tools in the arguments of `.tools()`, as a union. */
export type ToolsIn<TArgs extends ToolArgs> = ItemsIn<TArgs, AnyToolDefinition>;

/** The tools in the arguments of `.tools()`, in order. */
export const toolsIn = <TArgs extends ToolArgs>(args: TArgs): ReadonlyArray<ToolsIn<TArgs>> =>
  args.flat() as unknown as ReadonlyArray<ToolsIn<TArgs>>;

/** What `tools.get` takes besides the definition: nothing, or why it does not take that one. */
type ToolOfAgent<T, TTools> = [T] extends [TTools]
  ? unknown
  : 'The agent does not have this tool: add it with .tools()';

/** The tools of an agent, ready to use: `ctx.tools`. */
export class AgentToolCollection<
  TTools extends AnyToolDefinition = never,
  TAgentDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TAgentEmit = never,
> {
  readonly #definitions: ReadonlyArray<TTools>;
  readonly #layers: LayersFromDeps<TAgentDeps>;
  readonly #emit: ToolEmitFn<TAgentEmit>;
  readonly #ask: RawAsk;
  readonly #runControls: ToolRunControls;

  /** @internal The runtime makes one per invocation (`ctx.tools`). */
  constructor(
    definitions: ReadonlyArray<TTools>,
    layers: LayersFromDeps<TAgentDeps>,
    emit: ToolEmitFn<TAgentEmit>,
    ask: RawAsk = outsideNetwork('ask'),
    runControls: ToolRunControls = {},
  ) {
    this.#definitions = definitions;
    this.#layers = layers;
    this.#emit = emit;
    this.#ask = ask;
    this.#runControls = runControls;
  }

  toToolSchemas(): ReadonlyArray<TTools['schema']> {
    return this.#definitions.map((tool) => tool.schema);
  }

  /** JSON Schema of every tool, derived from its Effect input schema. */
  toJsonSchemas(): ReadonlyArray<ToolJsonSchema> {
    return this.#definitions.map((tool) => tool.toJsonSchema());
  }

  /** Tools for OpenAI Chat Completions `tools` (`{ type: 'function', function }`). */
  toOpenAI(): Array<OpenAIFunctionTool> {
    return toOpenAITools(this.#definitions);
  }

  /** Tools for the Anthropic Messages API `tools` (`{ name, description, input_schema }`). */
  toAnthropic(): Array<AnthropicTool> {
    return toAnthropicTools(this.#definitions);
  }

  /**
   * Bound tools as a `ToolSet` of the AI SDK, version 5 to 7. Pass `{ jsonSchema }` from `ai`:
   * `generateText({ tools: tools.toAiSdk({ jsonSchema }) })`.
   */
  toAiSdk<TSchema>(helpers: AiSdkHelpers<TSchema>): Record<string, AiSdkTool<TSchema>> {
    return toAiSdkTools(this.toTools(), helpers);
  }

  /**
   * These tools and `more`: tools, and sources that say which ones to use now (see `ToolSource`).
   * All of them work alike, with the agent's layers, signal, principal and trace. Give the
   * conversation as `messages` to sources that go by it. This collection stays as it is.
   *
   * ```ts
   * const all = await tools.with([mcpTools(github)], { messages });
   * const answer = await completeModel(model, { messages, tools: all.toJsonSchemas() }, { signal });
   * ```
   *
   * Rejects with the error of a source, and with a `ToolDefinitionError` when two tools share a
   * name, or when one needs a layer or emits an event that the agent does not declare.
   */
  async with(
    more: ReadonlyArray<AnyToolDefinition | ToolSource>,
    options: { readonly messages?: ReadonlyArray<ModelMessage> } = {},
  ): Promise<AgentToolCollection<TTools | AnyToolDefinition, TAgentDeps, TAgentEmit>> {
    const { principal, emits, hasAgent, dependencyLayers: declared = [] } = this.#runControls;
    const layers = this.#layers as Readonly<Record<string, unknown>>;
    const ctx: ToolSourceContext = {
      messages: options.messages ?? [],
      principal,
      layers,
      runId: this.#runControls.runId ?? crypto.randomUUID(),
      contextId: this.#runControls.contextId ?? crypto.randomUUID(),
      signal: this.#runControls.signal ?? new AbortController().signal,
    };
    const added = await Promise.all(
      more.map(async (item) => (typeof item === 'function' ? item(ctx) : [item])),
    );
    const definitions = [...this.#definitions, ...added.flat()];
    const names = new Set<string>();
    for (const { schema, dependencyLayers, emitEvents, agents = [] } of definitions) {
      const { name } = schema;
      const refuse = (reason: string) => new ToolDefinitionError(name, reason);
      if (names.has(name)) {
        throw refuse(`Two tools are named "${name}": the model could not tell them apart`);
      }
      names.add(name);
      const layer = dependencyLayers.find((needed) => !(needed.name in layers));
      if (layer) {
        throw refuse(
          `Tool "${name}" needs the layer "${layer.name}": declare it on the agent with .dependsOn()`,
        );
      }
      const other = dependencyLayers.find((needed) =>
        declared.some((own) => own._name === needed._name && own !== needed),
      );
      if (other) {
        throw refuse(
          `Tool "${name}" needs a layer "${other.name}" that is not the one of the agent. ${ONE_PER_NAME}`,
        );
      }
      const agent = hasAgent && agents.find((one) => !hasAgent(one));
      if (agent) {
        throw refuse(
          `Tool "${name}" brings the agent "${agent.getId()}", which this network does not know. ` +
            'Put it into the .tools() of the agent, or into a list of tools (not a function) for ' +
            'toolSearch, codeTool or LoopAgent',
        );
      }
      const event = emits && emitEvents.find((emitted) => !emits.includes(emitted.name));
      if (event) {
        throw refuse(`Tool "${name}" emits "${event.name}": declare it on the agent with .emits()`);
      }
    }
    return new AgentToolCollection<TTools | AnyToolDefinition, TAgentDeps, TAgentEmit>(
      definitions,
      this.#layers,
      this.#emit,
      this.#ask,
      this.#runControls,
    );
  }

  /** All tools, ready for the calls of a model. For one that you know, see `get`. */
  toTools(): ReadonlyArray<BoundTool> {
    return this.#definitions.map((tool) => this.#bind(tool));
  }

  /**
   * One tool, to call it from the agent's own logic, with the input and the output typed by its
   * definition. It works as when a model calls it: with the agent's layers, signal, principal and
   * trace, and it asks for an approval if it needs one.
   *
   * ```ts
   * const hits = await tools.get(searchDocs).execute({ query: 'refunds' });
   * ```
   *
   * Pass the definition that `.tools()` or `with()` got: for any other, also one of the same name,
   * this throws a `ToolDefinitionError`.
   */
  get<T extends AnyToolDefinition>(
    definition: T & ToolOfAgent<T, TTools>,
  ): CallableTool<S.Schema.Type<T['schema']['input']>, S.Schema.Type<T['schema']['output']>> {
    const tool = this.#definitions.find((known) => (known as AnyToolDefinition) === definition);
    if (!tool) throw this.#noSuchTool(definition.schema.name);
    const bound = this.#bind(tool);
    const codec = jsonCodecOf(definition.schema.input);
    // A bound tool reads JSON, as a model sends it. What has no JSON form (a secret), or is not of
    // the type after all, it gets as it is.
    const toJson = (input: unknown = {}) => Result.getOrElse(codec.encode(input), () => input);
    return {
      execute: (input?: unknown, options?: ToolExecuteOptions) =>
        bound.execute(toJson(input), options),
      needsApproval: (input?: unknown, options?: ToolExecuteOptions) =>
        bound.needsApproval(toJson(input), options),
    } as CallableTool<S.Schema.Type<T['schema']['input']>, S.Schema.Type<T['schema']['output']>>;
  }

  #noSuchTool(name: string): ToolDefinitionError {
    const names = this.#definitions.map(({ schema }) => schema.name);
    return new ToolDefinitionError(
      name,
      names.includes(name)
        ? `The agent has another tool named "${name}": pass the definition that .tools() got`
        : `The agent has no tool "${name}": give it to the agent with .tools(). ` +
            `It has${names.length > 0 ? `: ${names.join(', ')}` : ' none'}`,
    );
  }

  #bind(tool: TTools): BoundTool {
    const bindable = tool as unknown as BindableTool;
    return bindable.bind({
      layers: this.#layers as unknown as AnyLayers,
      emit: this.#emit as AnyToolEmitFn,
      ask: this.#ask as AskHandler<unknown>,
      run: this.#runControls.run as RunHandler<unknown> | undefined,
      start: this.#runControls.start as StartHandler<unknown> | undefined,
      signal: this.#runControls.signal,
      complete: this.#runControls.complete,
      tracing: this.#runControls.tracing,
      reportUsage: this.#runControls.reportUsage,
      principal: this.#runControls.principal,
      agentId: this.#runControls.agentId,
      onInvalidEmit: this.#runControls.onInvalidEmit,
    });
  }
}

const none = SchemaGetter.transform(() => ({}));

/**
 * The input of a tool that declares none. Models are told that it takes no fields; whatever they
 * send for it all the same (nothing, `null`, a field they made up) is read as the empty object.
 */
const NoInput = S.Any.check(
  S.makeFilter(() => true, {
    toJsonSchema: () => ({ type: 'object', properties: {}, additionalProperties: false }),
  }),
).pipe(S.decodeTo(S.Struct({}), { decode: none, encode: none }));

/** Why JSON cannot hold what a tool without a declared output returned; none when it can. */
function notJson(output: unknown): ReadonlyArray<ValidationIssue> {
  const json = storedJsonOf(output);
  if (Result.isSuccess(json)) return [];
  const { path, what } = json.failure;
  const message = `${what} is not JSON: return plain data, or declare it with .output(schema)`;
  return [{ path, message }];
}

export class Tool<
  TInput = unknown,
  TOutput = unknown,
  TDeps extends DependencyLayerDef<string, unknown, S.Constraint> = never,
  TEmits extends EventDef = never,
> {
  private _name: string;
  private _description: string;
  private _inputSchema: S.Schema<TInput>;
  private _outputSchema: S.Schema<TOutput> | undefined;
  private _layers: ReadonlyArray<DependencyLayerDef<string, unknown, S.Constraint>>;
  private _emits: ReadonlyArray<EventDef>;
  private _replyEvents: ReadonlyArray<string>;
  private _timeoutMs: number | undefined;
  private _retry: RetryPolicy | undefined;
  private _jsonSchema: ToolJsonSchema | undefined;
  private _approvalRule: ApprovalRule<TInput, LayersFromDeps<TDeps>> | undefined;
  private _rerun: boolean | undefined;

  private constructor(params: ConstructorParams<TInput, TOutput, TDeps, TEmits>) {
    this._name = params.name;
    this._description = params.description;
    this._inputSchema = params.inputSchema;
    this._outputSchema = params.outputSchema;
    this._layers = params.layers as ReadonlyArray<
      DependencyLayerDef<string, unknown, S.Constraint>
    >;
    this._emits = params.emits;
    this._replyEvents = params.replyEvents ?? [];
    this._timeoutMs = params.timeoutMs;
    this._retry = params.retry;
    this._jsonSchema = params.jsonSchema;
    this._approvalRule = params.approvalRule;
    this._rerun = params.rerunAfterCrash;
  }

  private getState(): ConstructorParams<TInput, TOutput, TDeps, TEmits> {
    return {
      name: this._name,
      description: this._description,
      inputSchema: this._inputSchema,
      outputSchema: this._outputSchema,
      layers: this._layers as ReadonlyArray<TDeps>,
      emits: this._emits as ReadonlyArray<TEmits>,
      replyEvents: this._replyEvents,
      timeoutMs: this._timeoutMs,
      retry: this._retry,
      jsonSchema: this._jsonSchema,
      approvalRule: this._approvalRule,
      rerunAfterCrash: this._rerun,
    };
  }

  /**
   * Starts a tool: `.input(schema)` and `.output(schema)`, then `.define(run)`.
   *
   * ```ts
   * const orderStatus = Tool.of({ name: 'orderStatus', description: 'Status of an order' })
   *   .input(S.Struct({ id: S.String }))
   *   .define(({ input }) => db.orders.status(input.id));
   * ```
   *
   * A tool without `.input()` takes none: its function gets an empty object. Without `.output()`
   * the result is passed on as the function returned it, and typed so; a call fails with
   * `ToolOutputError` when JSON cannot hold it (a `Map`, an instance of a class).
   */
  static of(options: {
    name: string;
    description: string;
  }): Tool<typeof NoInput.Type, unknown, never, never> {
    assertValidToolName(options.name);
    return new Tool<typeof NoInput.Type, unknown, never, never>({
      name: options.name,
      description: options.description,
      inputSchema: NoInput,
      layers: [],
      emits: [],
    });
  }

  /**
   * A tool whose input is described by a JSON Schema instead of an Effect schema: one from an
   * OpenAPI document, a database, another tool library.
   *
   * ```ts
   * const weather = Tool.fromJsonSchema({
   *   name: 'weather',
   *   description: 'Weather of a city',
   *   parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
   *   execute: async ({ input, signal }) => fetchWeather(String(input.city), signal),
   * });
   * ```
   *
   * - The model gets the schema as you give it. Its root must be of `type: 'object'`, and some
   *   providers refuse `anyOf`, `oneOf` and `allOf` next to that (not further down).
   * - The input is checked first, as with any tool: a wrong one never reaches `execute`, and the
   *   error names the path of each mistake. **Not everything is checked:** `pattern` never is (one
   *   from elsewhere could block the process), nor are `format`, `not`, `if`, `contains`,
   *   `dependentRequired` and a few more that Effect cannot check. Of `oneOf` it checks that one
   *   branch matches, not that only one does. What your code relies on beyond types, required
   *   fields, `enum` and limits, check in `execute`.
   * - `input` is typed as a record, because a JSON Schema has no type at compile time. Use
   *   `Tool.of()` where you can write the schema yourself.
   */
  static fromJsonSchema<TOutput>(
    options: JsonSchemaToolOptions<TOutput>,
  ): ToolDefinition<Record<string, unknown>, TOutput> {
    assertValidToolName(options.name);
    const jsonSchema = givenJsonSchema(options);
    const { needsApproval, rerunAfterCrash } = options;
    return new Tool<Record<string, unknown>, TOutput>({
      name: options.name,
      description: options.description,
      inputSchema: inputSchemaOf(jsonSchema.parameters),
      layers: [],
      emits: [],
      jsonSchema,
      ...(needsApproval && { approvalRule: needsApproval === true ? () => true : needsApproval }),
      ...(rerunAfterCrash !== undefined && { rerunAfterCrash }),
    }).define(options.execute);
  }

  /**
   * A result that the model gets to see in another form than your code: with an image, a PDF or
   * another file. Return it from the function of a tool.
   *
   * ```ts
   * const screenshot = Tool.of({ name: 'screenshot', description: 'Takes a picture of a page' })
   *   .input(S.Struct({ url: S.String }))
   *   .output(S.Struct({ width: S.Number, height: S.Number }))
   *   .define(async ({ input }) => {
   *     const { png, width, height } = await takeScreenshot(input.url);
   *     return Tool.result({
   *       output: { width, height },
   *       content: [
   *         { type: 'text', text: `${width} × ${height}` },
   *         { type: 'file', mediaType: 'image/png', data: png },
   *       ],
   *     });
   *   });
   * ```
   *
   * - `output` is what `execute()` gives, what `.output()` checks, and what traces show.
   * - `content` is what the model reads, in this order. It does not get `output` then, so put into a
   *   text what it has to know of that. With an empty `content` it gets `output`.
   * - The files are stored with the chat. A page is told their type and size, not what is in them.
   *
   * `LoopAgent` does the rest, with a model that takes files in the results of tools. In a loop of
   * your own, `executeForModel` has the `content`: pass it on in the `ModelToolResult`.
   */
  static result<TOutput>(result: {
    readonly output: TOutput;
    readonly content: ToolContent;
  }): ToolResult<TOutput> {
    return new ToolResult(result.output, result.content);
  }

  /**
   * What the tool takes: an Effect schema of an object, such as `S.Struct({ city: S.String })`. Models
   * are told about it, and every call is checked. For a JSON Schema, also one that `z.toJSONSchema`
   * makes, there is {@link Tool.fromJsonSchema}.
   */
  input<ISchema extends S.Constraint>(
    schema: ISchema,
  ): Tool<S.Schema.Type<ISchema>, TOutput, TDeps, TEmits> {
    return new Tool({
      ...(this.getState() as unknown as ConstructorParams<
        S.Schema.Type<ISchema>,
        TOutput,
        TDeps,
        TEmits
      >),
      inputSchema: schema as unknown as S.Schema<S.Schema.Type<ISchema>>,
    });
  }

  /** What the function returns: checked, and written to JSON as the schema says. */
  output<OSchema extends S.Constraint>(
    schema: OSchema,
  ): Tool<TInput, S.Schema.Type<OSchema>, TDeps, TEmits> {
    return new Tool({
      ...(this.getState() as unknown as ConstructorParams<
        TInput,
        S.Schema.Type<OSchema>,
        TDeps,
        TEmits
      >),
      outputSchema: schema as unknown as S.Schema<S.Schema.Type<OSchema>>,
    });
  }

  /** Declares the dependency layers the tool gets as `layers`. Accumulates over calls. */
  dependsOn<const L extends LayerArgs>(
    ...layers: L
  ): Tool<TInput, TOutput, TDeps | LayersIn<L>, TEmits> {
    const all = [...this._layers, ...layersIn(layers)];
    assertUniqueLayerNames(all);
    return new Tool({
      ...(this.getState() as unknown as ConstructorParams<
        TInput,
        TOutput,
        TDeps | LayersIn<L>,
        TEmits
      >),
      layers: all as unknown as ReadonlyArray<TDeps | LayersIn<L>>,
    });
  }

  /**
   * Declares events the tool may emit. With `{ reply: true }` they only answer an `ask` or a
   * `run`, so the wiring check does not expect a listener for them.
   */
  emits<E extends EventDef>(
    events: Array<E>,
    options?: EmitsOptions,
  ): Tool<TInput, TOutput, TDeps, TEmits | E> {
    return new Tool({
      ...(this.getState() as unknown as ConstructorParams<TInput, TOutput, TDeps, TEmits | E>),
      emits: [...this._emits, ...events] as unknown as ReadonlyArray<TEmits | E>,
      replyEvents: options?.reply
        ? [...this._replyEvents, ...events.map((e) => e.name)]
        : this._replyEvents,
    });
  }

  /**
   * Fails a call with `ToolTimeoutError` when it runs longer than `duration` (per attempt with
   * `.retry()`). The tool's `signal` is aborted with that error so well-behaved tools stop;
   * the calling run's signal is left alone. A run that the tool waits for (`run`) is cancelled. The
   * time an agent with `.concurrency(n)` waits to get its place back after such a run is not the
   * tool's.
   */
  timeout(duration: Duration.Input): Tool<TInput, TOutput, TDeps, TEmits> {
    const ms = toMillis(duration);
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new ToolDefinitionError(
        this._name,
        `Tool "${this._name}": timeout must be a positive, finite duration; got ${String(duration)}.`,
      );
    }
    return new Tool({ ...this.getState(), timeoutMs: ms });
  }

  /**
   * Retries a call up to `times` more times when the tool throws (`ToolExecutionError`), with an
   * optional backoff. Invalid input, invalid output and timeouts are never retried, and no
   * attempt starts once the signal is aborted (an abort also cuts a backoff wait short).
   */
  retry(options: ToolRetryOptions): Tool<TInput, TOutput, TDeps, TEmits> {
    const fail = (detail: string): never => {
      throw new ToolDefinitionError(this._name, `Tool "${this._name}": ${detail}`);
    };
    const { times, backoff } = options;
    if (!Number.isInteger(times) || times < 0) {
      fail(`retry times must be a non-negative integer; got ${times}.`);
    }
    const baseMs = backoff ? toMillis(backoff.base) : 0;
    const factor = backoff?.factor ?? 2;
    const maxMs = backoff?.max === undefined ? Number.POSITIVE_INFINITY : toMillis(backoff.max);
    if (!Number.isFinite(baseMs) || baseMs < 0) {
      fail('retry backoff base must be a non-negative, finite duration.');
    }
    if (!Number.isFinite(factor) || factor < 1) fail('retry backoff factor must be >= 1.');
    if (Number.isNaN(maxMs) || maxMs < 0)
      fail('retry backoff max must be a non-negative duration.');
    return new Tool({ ...this.getState(), retry: { times, baseMs, factor, maxMs } });
  }

  /**
   * The tool runs only when someone says yes: always, or when `rule` returns `true` for the input.
   * `LoopAgent` then asks with an `ApprovalRequested`. A loop of your own asks
   * `boundTool.needsApproval(input)`, and runs the call with `{ approved: true }` once it is
   * allowed: without that it rejects with `ToolApprovalError`.
   *
   * A `rule` that throws means yes, an approval is needed. Call it after `.input()`, which types
   * its first argument.
   *
   * ```ts
   * .needsApproval((input, { principal }) => input.amount > 100 && principal?.id !== 'admin')
   * ```
   */
  needsApproval(
    rule: (
      input: TInput,
      ctx: ToolApprovalContext<LayersFromDeps<TDeps>>,
    ) => boolean | Promise<boolean> = () => true,
  ): Tool<TInput, TOutput, TDeps, TEmits> {
    return new Tool({ ...this.getState(), approvalRule: rule });
  }

  /**
   * Whether a call runs again when its server died in the middle of it. Nobody can know then how far
   * it came: it may have done all of its work. `LoopAgent` goes by this when another server goes on
   * with the turn.
   *
   * - `true`, the default: it runs again, with the same `toolCallId` and input. What it has done with
   *   `once`, `ask`, `run` and `start` it finds again. Everything else it does another time.
   * - `false`: it does not run again. The model is told that nobody knows whether the call took
   *   effect. Choose this for what must not happen twice, such as a payment, unless `once` and the
   *   `idempotencyKey` of the service see to that.
   *
   * With `.needsApproval()` the default is `false`: somebody has allowed the call once. The same goes
   * for a call that a hook had approved.
   *
   * A server that is stopped with `app.stop()` gives its calls 5 seconds first. What a tool returns in
   * that time counts, so let it throw when it stops because of its `signal`.
   *
   * ```ts
   * const pay = Tool.of({ name: 'pay', description: 'Pays an invoice' })
   *   .input(S.Struct({ invoice: S.String }))
   *   .rerunAfterCrash(false)
   *   .define(({ input }) => bank.pay(input.invoice));
   * ```
   */
  rerunAfterCrash(again: boolean): Tool<TInput, TOutput, TDeps, TEmits> {
    return new Tool({ ...this.getState(), rerunAfterCrash: again });
  }

  /** What the tool does. Without `.output()` its result has the type that `fn` returns. */
  define<TReturned = TOutput>(
    fn: ToolExecuteFn<TInput, OutputOf<TOutput, TReturned>, LayersFromDeps<TDeps>, TEmits>,
  ): ToolDefinition<TInput, OutputOf<TOutput, TReturned>, TDeps, TEmits>;
  define(
    fn: ToolExecuteFn<TInput, TOutput, LayersFromDeps<TDeps>, TEmits>,
  ): ToolDefinition<TInput, TOutput, TDeps, TEmits> {
    const state = this.getState();
    const { inputSchema } = state;
    const outputSchema = state.outputSchema ?? (S.Unknown as unknown as S.Schema<TOutput>);

    const schema: ToolSchema<TInput, TOutput> = {
      name: state.name,
      description: state.description,
      input: inputSchema,
      output: outputSchema,
    };
    const jsonSchema =
      state.jsonSchema ?? deriveToolJsonSchema(state.name, state.description, inputSchema);
    const dependencyLayers = state.layers;
    const emitEvents = state.emits;
    // A model sends JSON; a tool returns a value of its output type, or that value's JSON form.
    const decodeWith =
      <A>(from: S.Schema<A>) =>
      (value: unknown) =>
        decodeWire(from, value, { errors: 'all' }) as Result.Result<A, S.SchemaError>;
    const decodeInput = decodeWith(inputSchema);
    const decodeOutput = decodeWith(outputSchema);
    const { timeoutMs, approvalRule } = state;
    const retry = state.retry ?? { times: 0, baseMs: 0, factor: 1, maxMs: 0 };
    const isRunAgain = state.rerunAfterCrash ?? (approvalRule ? false : undefined);
    const rerunAfterCrash = isRunAgain === undefined ? {} : { rerunAfterCrash: isRunAgain };

    return {
      schema,
      dependencyLayers,
      emitEvents,
      replyEvents: state.replyEvents ?? [],
      ...rerunAfterCrash,
      toJsonSchema: () => structuredClone(jsonSchema),
      bind(options: ToolBindOptions<LayersFromDeps<TDeps>, TEmits>): BoundTool<TInput, TOutput> {
        const {
          agentId,
          onInvalidEmit,
        }: RuntimeBindOptions<LayersFromDeps<TDeps>, TEmits> = options;
        // Emits are checked against the tool's own declared events, wherever it is bound.
        const guard = {
          emits: emitEvents,
          source: { toolName: state.name, agentId },
          onInvalidEmit,
        };
        const rawEmit =
          options.emit ??
          ((_event: EmitPayload<TEmits>): void => {
            // no-op – tools can run outside an agent invoke
          });
        const rawAsk = (options.ask as RawAsk | undefined) ?? outsideNetwork('ask');
        const rawRun = (options.run as RawRun | undefined) ?? outsideNetwork('run');
        const rawStart = (options.start as RawStart | undefined) ?? outsideNetwork('start');
        const signal = options.signal ?? new AbortController().signal;
        const complete =
          options.complete ??
          ((): void => {
            // no-op – there is no run to end outside an agent invoke
          });
        const link = linkOf(options.emit);
        const isApprovalNeeded = async (
          input: TInput,
          toolCallId: string,
          signal: AbortSignal,
        ): Promise<boolean> => {
          if (!approvalRule) return false;
          const { layers, principal } = options;
          try {
            // Only a plain no lets the call run: a rule that forgot to return says nothing.
            return (await approvalRule(input, { layers, principal, toolCallId, signal })) !== false;
          } catch {
            return true;
          }
        };
        const executeUntraced = async (
          input: unknown,
          callOptions: ToolExecuteOptions | undefined,
          placed: PlacedCall | undefined,
          span: RunSpan | undefined,
        ): Promise<Returned<TOutput>> => {
          const toolCallId =
            callOptions?.toolCallId ?? link?.callIdOf(state.name, input) ?? crypto.randomUUID();
          const traced = { name: state.name, toolCallId, ...(span && { span }) };
          const once = link?.once ?? createOnce({ ...noRun(), agentId });
          const linked = linkAbortSignals([signal, callOptions?.signal]);
          let returned: ToolReturn<TOutput>;
          try {
            linked.signal.throwIfAborted();
            const decodedInput = decodeInput(input);
            if (Result.isFailure(decodedInput)) {
              throw new ToolInputError(state.name, toValidationIssues(decodedInput.failure));
            }
            // Tools without a rule start at once, as they always did.
            if (approvalRule && callOptions?.approved !== true) {
              const isRefused = await isApprovalNeeded(
                decodedInput.success,
                toolCallId,
                linked.signal,
              );
              linked.signal.throwIfAborted();
              if (isRefused) throw new ToolApprovalError(state.name);
            }
            const calling = { call: traced, agents: this.agents };
            const emit = guardEmit(rawEmit, guard, traced);
            const ask = guardAsk<EmitPayload<TEmits>>(rawAsk, guard, traced);
            const runOnce = async (attemptSignal: AbortSignal) => {
              const attempt = createCallScope(attemptSignal, placed, signal);
              try {
                return await fn({
                  input: decodedInput.success,
                  layers: options.layers,
                  emit,
                  ask,
                  run: madeFrom(options.emit, guardRun(rawRun, guard, attempt, calling)),
                  start: guardStart(rawStart, guard, calling),
                  once: once.within({ signal: attemptSignal, tool: traced }),
                  toolCallId,
                  // Who has it knows when the run is cancelled.
                  get signal() {
                    attempt.heed();
                    return attemptSignal;
                  },
                  complete,
                  reportUsage: (usage) => options.reportUsage?.(usage, { tool: traced }),
                  principal: options.principal,
                });
              } finally {
                attempt.end();
              }
            };
            for (let attempt = 1; ; attempt++) {
              try {
                const turn = placed?.turn();
                if (turn) {
                  await turn;
                  linked.signal.throwIfAborted();
                }
                returned = await runAttempt(
                  state.name,
                  runOnce,
                  linked.signal,
                  timeoutMs,
                  attempt,
                  placed,
                );
                break;
              } catch (error) {
                // Only the tool throwing is worth another try; cancellation already rethrew.
                if (!(error instanceof ToolExecutionError) || attempt > retry.times) throw error;
                const delayMs = Math.min(retry.baseMs * retry.factor ** (attempt - 1), retry.maxMs);
                await abortableDelay(delayMs, linked.signal);
              }
            }
          } finally {
            linked.dispose();
          }
          const { output, content } = partsOfReturn(returned);
          const decodedOutput = decodeOutput(output);
          if (Result.isFailure(decodedOutput)) {
            throw new ToolOutputError(state.name, toValidationIssues(decodedOutput.failure));
          }
          if (!state.outputSchema) {
            const issues = notJson(output);
            if (issues.length > 0) throw new ToolOutputError(state.name, issues);
          }
          const shown = modelContentOf(content);
          if (Result.isFailure(shown)) throw new ToolOutputError(state.name, shown.failure);
          return {
            output: decodedOutput.success,
            ...(shown.success && { content: shown.success }),
          };
        };
        const executeTraced = async (
          input: unknown,
          callOptions?: ToolExecuteOptions,
        ): Promise<Returned<TOutput>> => {
          const span = startToolSpan(options.tracing, state.name, input);
          try {
            const placed = beginCallWith(options.run);
            const call = executeUntraced(input, callOptions, placed, span);
            const returned = await (placed
              ? settleInPlace(placed, call, [signal, callOptions?.signal])
              : call);
            await endToolSpan(span, returned.output);
            return returned;
          } catch (error) {
            await endToolSpan(span, undefined, error);
            throw error;
          }
        };
        const execute = async (input: unknown, callOptions?: ToolExecuteOptions) =>
          (await executeTraced(input, callOptions)).output;
        const executeForModel = async (
          input: unknown,
          callOptions?: ToolExecuteOptions,
        ): Promise<ToolModelResult<TOutput>> => {
          try {
            return { ok: true, ...(await executeTraced(input, callOptions)) };
          } catch (error) {
            // A cancelled call stops the caller, whatever the abort reason looks like.
            const cancelled = signal.aborted || callOptions?.signal?.aborted === true;
            const modelError = cancelled ? undefined : toToolModelError(error);
            if (modelError === undefined) throw error;
            return { ok: false, error: modelError };
          }
        };
        return {
          schema,
          ...rerunAfterCrash,
          toJsonSchema: () => structuredClone(jsonSchema),
          needsApproval: async (input, callOptions) => {
            const decoded = decodeInput(input);
            if (Result.isFailure(decoded)) return false;
            const linked = linkAbortSignals([signal, callOptions?.signal]);
            const toolCallId = callOptions?.toolCallId ?? crypto.randomUUID();
            try {
              return await isApprovalNeeded(decoded.success, toolCallId, linked.signal);
            } finally {
              linked.dispose();
            }
          },
          execute: (input, callOptions) => handled(execute(input, callOptions)),
          executeForModel: (input, callOptions) => handled(executeForModel(input, callOptions)),
        };
      },
    };
  }
}
