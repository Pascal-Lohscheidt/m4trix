import type { Schema as S } from 'effect';
import type { AgentNetworkEventDef } from '../agent-network/agent-network-event.js';
import type { ConversationState } from '../chat/conversation.js';
import type { ModelMessagesOptions } from '../chat/model-messages.js';
import type { DependencyLayerDef, LayersFromDeps } from '../dependency-layer.js';
import type { ChatModel, ModelAssistantMessage, ModelRequest } from '../model/chat-model.js';
import type { ModelRetryOptions } from '../model/retry.js';
import type { Principal } from '../principal.js';
import type { AnyToolDefinition, ToolDeps, ToolSchema } from '../tool.js';
import type { ToolContent } from '../tool-result.js';
import type { ToolSource } from '../tool-source.js';
import type { BackgroundTools } from './background.js';

export type AnyLayer = DependencyLayerDef<string, unknown, S.Constraint>;
type MaybePromise<T> = T | Promise<T>;

/** What the functions among the options of a `LoopAgent` get: who asks, and in which chat. */
export type LoopAgentContext<TLayers = Readonly<Record<string, unknown>>> = {
  /** The conversation as the model gets it. A summary may have replaced its older part. */
  readonly conversation: ConversationState;
  /** The layers of `dependsOn` and of the tools. */
  readonly layers: TLayers;
  /** Who the run acts for (from `auth`); `undefined` for anonymous runs. */
  readonly principal: Principal | undefined;
  readonly runId: string;
  /** The id of the chat. */
  readonly contextId: string;
  /** Aborted when the run ends. */
  readonly signal: AbortSignal;
};

/** A tool the model wants to call, as the hooks see it. */
export type LoopToolCall = {
  /** No other call has it, so it is good as an idempotency key. The tool gets the same. */
  readonly toolCallId: string;
  readonly toolName: string;
  /** What the model wrote: JSON. */
  readonly input: unknown;
  /**
   * The input, typed, when this is a call of `tool`. `undefined` for a call of another tool, and
   * for an input the tool does not take.
   */
  inputOf<TInput>(tool: { readonly schema: ToolSchema<TInput, unknown> }): TInput | undefined;
};

/** A tool call that ran, as `afterTool` sees it. */
export type LoopFinishedToolCall = LoopToolCall & {
  /**
   * What the tool returned, typed, when this is a call of `tool`. `undefined` for a call of
   * another tool, and for one that failed.
   */
  outputOf<TOutput>(tool: { readonly schema: ToolSchema<unknown, TOutput> }): TOutput | undefined;
};

/** The result of a tool call as the model gets it: JSON. With `isError`, `output` says what failed. */
export type LoopToolResult = {
  readonly output: unknown;
  readonly isError?: boolean;
  /**
   * What the model gets in place of `output`, when the tool returned a `Tool.result`: texts and
   * files. Not with `isError`, nor for a task in the background.
   */
  readonly content?: ToolContent;
};

/** What `beforeTool` may say about a call. Nothing: it may run. */
export type LoopToolDecision =
  /** Run it with this input instead. */
  | { readonly input: unknown }
  /** Do not run it, and tell the model why. */
  | { readonly block: string }
  /** Ask the user first, and tell them why. */
  | { readonly needsApproval: string };

// biome-ignore lint/suspicious/noConfusingVoidType: an async hook without a return gives a Promise<void>
type Nothing = undefined | void;

/**
 * Functions around the model and the tools: guardrails, logging, limits of your own. All may be
 * async. One that throws fails the run.
 *
 * They are for this agent alone. A sub-agent (`subAgentTool`) has its own: give it those that have
 * to hold for what it does, too.
 *
 * When a server dies in the middle of a turn and another one goes on with it, they run again for
 * what is done again: the model call that was cut off, and each tool that runs again (see
 * `Tool#rerunAfterCrash`). They do not run again for what is stored.
 */
export type LoopAgentHooks<TLayers = Readonly<Record<string, unknown>>> = {
  /**
   * Before every model call of a turn (not before the summaries of `contextTokens`). Return a
   * changed request, or `{ answer }` to end the turn with that text, without the model.
   */
  readonly beforeModel?: (
    request: ModelRequest,
    ctx: LoopAgentContext<TLayers>,
  ) => MaybePromise<ModelRequest | { readonly answer: string } | Nothing>;
  /**
   * Gets what the model answered before anything of it is stored or run. Return a changed answer to
   * replace it: `{ ...answer, content }`. What the model thought goes with a change, because it led
   * to something else. The user may have seen the text already, while it was written: it is replaced.
   *
   * It also gets half an answer, when the turn is stopped in the middle of one: `ctx.signal` is
   * aborted then. If it throws, the half is not stored.
   */
  readonly afterModel?: (
    answer: ModelAssistantMessage,
    ctx: LoopAgentContext<TLayers>,
  ) => MaybePromise<ModelAssistantMessage | Nothing>;
  /**
   * Before a tool runs. Return nothing to allow the call, or a `LoopToolDecision`. Not asked about a
   * call that someone approved already, or that cannot run anyway.
   *
   * With `toolSearch` and `codeTool` it is asked about the tools behind them, by their own names.
   * Code cannot wait for a person, so a call from code with `needsApproval` is refused. About a
   * sub-agent it is asked once per task, and not about the tools that one uses.
   */
  readonly beforeTool?: (
    call: LoopToolCall,
    ctx: LoopAgentContext<TLayers>,
  ) => MaybePromise<LoopToolDecision | Nothing>;
  /**
   * Gets the result of a tool before it is stored, or before code gets it that called the tool.
   * Return a changed one to replace it: all of it, so one without `content` has none.
   *
   * When there is `content`, that is what the model reads, and `output` is not. So look at both. After
   * `{ ...result, output }` the model still gets the `content` as it was.
   *
   * Everyone who may read the chat gets the results. Take out here what is not for them. A trace has
   * what the tool returned. The message of an error that a tool threw is for the model: a page gets a
   * general sentence, unless you return another text here, or `errorMessage` of the endpoint does.
   * What a tool of a sub-agent returned only goes through the hooks of that one.
   */
  readonly afterTool?: (
    call: LoopFinishedToolCall,
    result: LoopToolResult,
    ctx: LoopAgentContext<TLayers>,
  ) => MaybePromise<LoopToolResult | Nothing>;
};

/** Tools, and sources that say which ones to use now (see `ToolSource`). */
export type LoopAgentTools = ReadonlyArray<AnyToolDefinition | ToolSource>;

/** The layers an agent with these options works with. */
export type LoopAgentDeps<TLayer extends AnyLayer, TTools extends LoopAgentTools> =
  | TLayer
  | ToolDeps<TTools[number]>;

/** A model, or a function that picks one. */
type PickedModel<TLayers> =
  | ChatModel
  | ((ctx: LoopAgentContext<TLayers>) => MaybePromise<ChatModel>);

type Settings<TLayers, TOutput extends S.Constraint> = Pick<
  ModelMessagesOptions,
  'allowFileUrl'
> & {
  /**
   * The model that answers, or a function that picks one, e.g. by `ctx.principal`. A function is
   * asked once per turn.
   */
  readonly model: PickedModel<TLayers>;
  /**
   * The system prompt. A function is asked once per turn. Let it say the same during a whole chat
   * (no time of day, that is for the message of the user or a tool): after a change the provider
   * reads all of the conversation anew instead of from its cache, and Claude loses what it thought.
   */
  readonly system?: string | ((ctx: LoopAgentContext<TLayers>) => MaybePromise<string>);
  /**
   * How many times the model may be called for a message of the user. In the last call it has to
   * answer. When it tells later what came of a task in the background, that counts on. Default 50.
   */
  readonly maxSteps?: number;
  /**
   * How many tokens a request may take, by the provider's count. Default 100,000. In a longer
   * conversation, old tool outputs are shortened, then its older half is replaced by a summary; one
   * tool output never takes more than a quarter. Only the model gets less: the stored conversation
   * stays whole. `Infinity` turns it off.
   *
   * The message that a turn is about goes out whole, with its files, whatever that takes. For
   * questions about documents set this higher, or a long one is gone after the first answer: a page
   * of a PDF takes 3,000 tokens and more.
   */
  readonly contextTokens?: number;
  /**
   * Writes the summaries. Default: `model`. A small, fast one will do. It can be a function like
   * `model`, which is asked once per turn.
   */
  readonly summaryModel?: PickedModel<TLayers>;
  /**
   * How often a failed model call is tried again (see `withRetry`). `false` for never, other than
   * once without the reasoning when the provider refuses that.
   */
  readonly retry?: ModelRetryOptions | false;
  /**
   * The answer is a value of this schema (an `S.Struct`) instead of text. Read it with `outputOf`.
   * The model has three tries, then the run fails with a `LoopAgentOutputError`.
   */
  readonly output?: TOutput;
} & LoopAgentHooks<TLayers>;

/** What a `LoopAgent` is made of. Only `model` is needed. */
export type LoopAgentOptions<
  TLayer extends AnyLayer = never,
  TTools extends LoopAgentTools = [],
  TOutput extends S.Constraint = never,
> = Settings<LayersFromDeps<LoopAgentDeps<TLayer, TTools>>, TOutput> & {
  /**
   * What the model may call: tools, `ToolSource`s, or a function that returns both. Sources and the
   * function are asked before every model call.
   */
  readonly tools?:
    | TTools
    | ((ctx: LoopAgentContext<LayersFromDeps<TLayer>>) => MaybePromise<LoopAgentTools>);
  /**
   * Layers for your functions, for your sources, and for the tools these return. Those of the tools
   * in `tools` are there anyway.
   */
  readonly dependsOn?: ReadonlyArray<TLayer>;
  /**
   * Events that tools of a source or of a function emit. An agent declares what it may emit, and
   * what those tools do is not known before they are asked for. Those of the tools in `tools` are
   * declared anyway, and so are those of a list that `toolSearch` or `codeTool` got.
   */
  readonly emits?: ReadonlyArray<AgentNetworkEventDef<string, S.Constraint>>;
};

/** The options as the loop works with them. */
export type LoopConfig = Settings<never, S.Constraint> & {
  readonly name: string;
  readonly maxSteps: number;
  readonly contextTokens: number;
  readonly retry: ModelRetryOptions | false;
  /** What to ask before every model call. The other tools belong to the agent. */
  readonly sources:
    | LoopAgentTools
    | ((ctx: LoopAgentContext<never>) => MaybePromise<LoopAgentTools>);
  /** It works on a task of another agent, so there is nobody who could approve a call. */
  readonly isSubAgent: boolean;
  /** Those whose calls begin a task, and do not wait for it. */
  readonly background: BackgroundTools;
  /** The tool the model answers with, when `output` is set. */
  readonly answerTool: AnyToolDefinition | undefined;
};
