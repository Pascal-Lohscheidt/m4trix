/**
 * The public API of `@m4trix/core`. Every export is listed by name: internal helpers stay out, and
 * `api/*.api.md` records the surface (see the README).
 */
export type { AfterCrash } from './after-crash.js';
export { Agent, type AgentContext, type AgentRunControls } from './agent.js';
export type { AgentBuilder, EmitPayload, EmitsOptions, EventEnvelope } from './agent-builder.js';
export {
  type AgentBinding,
  AgentNetwork,
  AgentNetworkBuilder,
  type AgentNetworkSetupContext,
  type AgentNetworkSetupOptions,
  type AnyAgent,
  type RegistrableAgent,
  type RunTerminalEvent,
} from './agent-network/agent-network.js';
export {
  AgentNetworkEvent,
  type AgentNetworkEventDef,
  type AgentNetworkEventOptions,
  type EnvelopeLike,
  type EventMeta,
  EventMetaSchema,
  S,
} from './agent-network/agent-network-event.js';
export {
  ChannelName,
  ConfiguredChannel,
  Proxy,
  type ProxyDef,
  type ProxyDirection,
} from './agent-network/channel.js';
export { childContextPrefix } from './agent-network/child-context.js';
export { ChildRunEnded } from './agent-network/child-run-ended.js';
export type { ConversationScope, FollowOptions } from './agent-network/conversation-events.js';
export { EventAggregator } from './agent-network/event-aggregator.js';
export type {
  Envelope,
  EventPlane,
  PublishError,
  RunMeta,
} from './agent-network/event-plane.js';
export { createInMemoryTransport, type EventTransport } from './agent-network/event-transport.js';
export type { EventHistory, HistoryScope, StoredEventOf } from './agent-network/history.js';
export type { RecoveryOptions } from './agent-network/recovery.js';
export {
  AskFailedError,
  type AskFn,
  type AskHandler,
  type AskOptions,
  AskTimeoutError,
  type AwaitedEvents,
  type AwaitedResult,
} from './agent-network/replies.js';
export type { ActingPrincipal, ReplyTarget, UnboundEvent } from './agent-network/run-control.js';
export {
  ConversationBusyError,
  NetworkStoppedError,
  NoListenerError,
  PositionNotFoundError,
  RunEndedError,
  RunIdInUseError,
  SlowReaderError,
} from './agent-network/run-errors.js';
export {
  AgentAbortedError,
  type AgentErrorEnvelope,
  type AgentErrorPayload,
  type AgentErrorPolicy,
  type ChildEndedEnvelope,
  type ChildEndedPayload,
  type ChildRunResult,
  type ChildStartedEnvelope,
  type ChildStartedPayload,
  DEFAULT_RECONNECT_WINDOW,
  DEFAULT_RUN_IDLE_TIMEOUT,
  DEFAULT_RUN_LIMITS,
  DEFAULT_RUN_MAX_DEPTH,
  DEFAULT_RUN_MAX_DURATION,
  DEFAULT_RUN_MAX_EVENTS,
  DEFAULT_RUN_MAX_RUNS,
  isReservedEventName,
  isRunEndEnvelope,
  isRunLifecycleEnvelope,
  NetworkStoreError,
  RESERVED_EVENT_PREFIX,
  ReservedEventNameError,
  type ResolvedRunLimits,
  RunAbandonedError,
  type RunCancelledEnvelope,
  RunCancelledError,
  type RunCancelledPayload,
  type RunCompletedEnvelope,
  type RunCompletedPayload,
  type RunEndEnvelope,
  type RunEndUsage,
  type RunErrorKind,
  type RunFailedEnvelope,
  type RunFailedPayload,
  type RunLifecycleEnvelope,
  RunLifecycleEvent,
  type RunLifecycleEventName,
  RunLimitExceededError,
  type RunLimitName,
  type RunLimitOptions,
  type RunOutcome,
  type RunQueuedEnvelope,
  type RunQueuedPayload,
  type RunRecoveredEnvelope,
  type RunRecoveredPayload,
  RunTimeoutError,
  RunUnavailableError,
  type SerializedRunError,
} from './agent-network/run-lifecycle.js';
export type {
  ChildRunOptions,
  ChildRunUntilOptions,
  RunEventsOptions,
  RunFn,
  RunHandle,
  RunHandler,
  RunTimeouts,
  RunUntilOptions,
  StartFn,
  StartHandler,
  StartRunOptions,
} from './agent-network/run-options.js';
export type {
  ConversationHistory,
  NetworkStartOptions,
  RunningNetwork,
} from './agent-network/running-network.js';
export { NonJsonPayloadError } from './agent-network/stored-payload.js';
export {
  type AgentNetworkStore,
  type AgentNetworkStoreKey,
  ANONYMOUS_NAMESPACE,
  type EventPage,
  principalNamespace,
  type ReadContextOptions,
  type StoredEvent,
} from './agent-network/stores/agent-network-store.js';
export {
  DEFAULT_STORE_TIMEOUT,
  StoreTimeoutError,
} from './agent-network/stores/bounded-store.js';
export {
  createInMemoryNetworkStore,
  DEFAULT_IN_MEMORY_STORE_MAX_CONTEXTS,
  DEFAULT_IN_MEMORY_STORE_TTL,
  type InMemoryNetworkStoreOptions,
} from './agent-network/stores/inmemory-network-store.js';
export {
  DEFAULT_POSTGRES_SCHEMA,
  postgresStoreSchema,
} from './agent-network/stores/postgres-schema.js';
export {
  createPostgresStore,
  type PostgresQuery,
  type PostgresStore,
  type PostgresStoreAge,
  type PostgresStoreOptions,
} from './agent-network/stores/postgres-store.js';
export {
  type CloseRun,
  type OpenRun,
  type OpenRunResult,
  RunFencedError,
  type RunGuard,
  type RunLedger,
  type RunMessage,
  type RunMessageRef,
  type RunRecord,
  type RunRef,
  type RunSlot,
} from './agent-network/stores/run-ledger.js';
export type { BusyPolicy, WhenBusy } from './agent-network/when-busy.js';
export {
  type NetworkValidationResult,
  NetworkWiringError,
  type NetworkWiringOptions,
  type WiringErrorCode,
  type WiringIssue,
  type WiringWarningCode,
} from './agent-network/wiring.js';
export { applyChatEvent, type ChatEventLike } from './chat/apply-chat-event.js';
export {
  type ChatAuthResult,
  type ChatEndpoint,
  type ChatEndpointOptions,
  chatEndpoint,
} from './chat/chat-endpoint.js';
export type {
  ChatAssistantMessage,
  ChatFilePart,
  ChatMessage,
  ChatReasoningPart,
  ChatTextPart,
  ChatToolPart,
  ChatUserMessage,
} from './chat/chat-message.js';
export { type ChatMessagesOptions, chatMessages } from './chat/chat-messages.js';
export {
  Conversation,
  type ConversationEntry,
  type ConversationState,
} from './chat/conversation.js';
export {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ConversationSummarized,
  MessageDiscarded,
  ModelRetried,
  ReasoningDelta,
  TaskFinished,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from './chat/events.js';
export { type ModelMessagesOptions, modelMessages } from './chat/model-messages.js';
export type { StoredChat } from './chat/stored-chat.js';
export { inputOf } from './chat/typed-parts.js';
export { consoleTracer, consoleTracerLayer } from './console-tracer.js';
export {
  type AnyContextFold,
  ContextFold,
  type ContextFoldBase,
  type ContextFoldBuilder,
  ContextFoldDefinitionError,
  type ContextFoldOptions,
  type DeepReadonly,
  type DuplicateFoldHandler,
  type FoldReadStateOf,
  type FoldScope,
  type FoldStateOf,
  type InvalidFoldName,
  type UnhandledFoldEvent,
  type ValidFoldName,
} from './context/context-fold.js';
export {
  DEFAULT_FOLD_CACHE_MAX_ENTRIES,
  DEFAULT_FOLD_CACHE_TTL,
  type FoldCacheOptions,
} from './context/fold-cache.js';
export {
  type FoldCheckpointEnvelope,
  type FoldCheckpointEventName,
  type FoldCheckpointPayload,
  FoldCompactionError,
  type FoldCompactionErrorReason,
  foldCheckpointEventName,
  isFoldCheckpointEvent,
} from './context/fold-checkpoint.js';
export type {
  FoldAccessor,
  FoldCannotCompact,
  FoldCompact,
  FoldCompactFn,
  SegmentedCompactInput,
  SegmentedCompaction,
  SegmentedCompactOptions,
  SegmentedFoldCompact,
} from './context/fold-compaction.js';
export type {
  DuplicateFoldName,
  FoldAccessors,
  FoldReader,
  UniqueFolds,
} from './context/fold-reader.js';
export {
  type AnySegmentedFold,
  type AnySegmentedState,
  type InvalidSegmentTag,
  type KindNeedsSegmentTag,
  type Segment,
  type SegmentAttachOptions,
  type SegmentDataOf,
  type SegmentDataOfKind,
  SegmentedFold,
  type SegmentedFoldOptions,
  type SegmentedState,
  type SegmentKindOf,
  type SegmentOf,
  type SegmentTagOf,
  type SummaryOf,
  type ValidSegmentTag,
} from './context/segmented-fold.js';
export {
  ContextStrategy,
  type ContextStrategyBudget,
  type CountUnitOf,
  type DropOldestOptions,
  type ElideOptions,
  type KeepFrom,
  type SegmentContextStrategy,
} from './context/strategies.js';
export {
  approxTokenCount,
  ContextView,
  type ContextViewBuilder,
  type SegmentedContextView,
  type SegmentedViewOptions,
  type StateViewOptions,
  type ViewNeedsMeasure,
  type ViewReadOptions,
  type ViewResult,
  type ViewSplit,
  type ViewSplitOptions,
} from './context/view.js';
export {
  DependencyLayer,
  type DependencyLayerDef,
  type DependencyLayerInstance,
  DependencyLayerInstanceTypeId,
  type DependencyLayerValue,
  isDependencyLayerInstance,
  type LayerInstancesFromDeps,
  LayerName,
  type LayersFromDeps,
} from './dependency-layer.js';
export type { AgentInbox } from './inbox.js';
export {
  type AcceptedRun,
  type AuthContext,
  type AuthResult,
  type BoundProxyPublisher,
  type ClientFailure,
  type CustomProxyConsumer,
  defineProxyKind,
  ExposeAuthError,
  ExposeConversationNotFoundError,
  type ExposeConversationNotFoundErrorBody,
  ExposeCrossOriginError,
  type ExposeCrossOriginErrorBody,
  type ExposedAPI,
  type ExposedAPISource,
  type ExposedStream,
  ExposeNotAcceptableError,
  type ExposeNotAcceptableErrorBody,
  ExposePayloadTooLargeError,
  type ExposePayloadTooLargeErrorBody,
  type ExposeRequest,
  ExposeRunNotFoundError,
  type ExposeRunNotFoundErrorBody,
  ExposeValidationError,
  type ExposeValidationErrorBody,
  ExpressEndpoint,
  type ExpressEndpointOptions,
  type ExpressHandler,
  type ExpressRequest,
  type ExpressResponse,
  FetchEndpoint,
  type FetchEndpointOptions,
  type FetchHandler,
  type FormatSSEOptions,
  formatSSE,
  type InteractiveProxyHandle,
  type OnRequestContext,
  ProxyConsumer,
  type ProxyEventMeta,
  type ProxyExposeContext,
  type ProxyPrincipalOptions,
  type PublishInboundOptions,
  type PublishTarget,
  registerCustomProxy,
  registerSSEStream,
  type SentEvent,
  SSE_HEARTBEAT,
  type SseProxyConsumer,
  type SseProxyConsumerOptions,
  type SseProxyHandle,
  type StreamFactory,
  sseEventId,
  type TriggerEvents,
  toSSEStream,
} from './io/index.js';
export { consoleNetworkLogger, type LoggedFailure, type NetworkLogger } from './logger.js';
export { LoopAgent } from './loop-agent/loop-agent.js';
export type {
  LoopAgentContext,
  LoopAgentHooks,
  LoopAgentOptions,
  LoopAgentTools,
  LoopFinishedToolCall,
  LoopToolCall,
  LoopToolDecision,
  LoopToolResult,
} from './loop-agent/options.js';
export {
  type SubAgentOptions,
  type SubAgentTool,
  subAgentTool,
} from './loop-agent/sub-agent-tool.js';
export { LoopAgentOutputError, outputOf } from './loop-agent/typed-answer.js';
export type {
  NetworkMetric,
  NetworkMetricHandler,
  NetworkMetricName,
  RunMetricStatus,
} from './metrics.js';
export { type AiSdkModelOptions, type AiSdkStreamText, aiSdkModel } from './model/ai-sdk-model.js';
export type { AiSdkStreamResult } from './model/ai-sdk-versions.js';
export type {
  ChatModel,
  ModelAssistantMessage,
  ModelCallOptions,
  ModelFile,
  ModelFinish,
  ModelFinishReason,
  ModelMessage,
  ModelPart,
  ModelReasoning,
  ModelReasoningDelta,
  ModelRequest,
  ModelText,
  ModelTextDelta,
  ModelToolCall,
  ModelToolChoice,
  ModelToolMessage,
  ModelToolResult,
  ModelUserMessage,
  ProviderData,
} from './model/chat-model.js';
export { type CompleteOptions, complete, type ModelCompletion } from './model/complete.js';
export { ModelError } from './model/model-error.js';
export { isRetryableError } from './model/provider-errors.js';
export { type ModelRetry, type RetryOptions, withFallback, withRetry } from './model/retry.js';
export type { OnceControls, OnceFn } from './once.js';
export type { Principal } from './principal.js';
export {
  AgentToolCollection,
  type AnyToolDefinition,
  type BoundTool,
  type CallableTool,
  TOOL_NAME_PATTERN,
  Tool,
  type ToolApprovalContext,
  type ToolBindOptions,
  type ToolDefinition,
  type ToolDeps,
  type ToolEmitFn,
  type ToolExecuteOptions,
  type ToolExecutionContext,
  type ToolRetryOptions,
  type ToolRunControls,
  type ToolSchema,
} from './tool.js';
export {
  ToolApprovalError,
  ToolDefinitionError,
  ToolExecutionError,
  ToolInputError,
  type ToolModelError,
  type ToolModelErrorKind,
  type ToolModelResult,
  ToolOutputError,
  ToolTimeoutError,
  toToolModelError,
} from './tool-errors.js';
export {
  type AiSdkHelpers,
  type AiSdkTool,
  type AiSdkToolCallOptions,
  type AnthropicTool,
  type OpenAIFunctionTool,
  type ToolJsonSchema,
  type ToolParametersJsonSchema,
  toAiSdkTools,
  toAnthropicTools,
  toOpenAITools,
} from './tool-formatters.js';
export type { ToolSource, ToolSourceContext } from './tool-source.js';
export {
  type CodeSandbox,
  type CodeSandboxOptions,
  type CodeToolOptions,
  codeTool,
} from './tool-sources/code-tool.js';
export type { JsonSchemaToolOptions } from './tool-sources/json-schema-tool.js';
export {
  type McpCallOptions,
  type McpClient,
  type McpRequestOptions,
  type McpToolSource,
  type McpToolsOptions,
  mcpTools,
} from './tool-sources/mcp-tools.js';
export {
  type SkillFiles,
  type SkillSummary,
  type SkillsDirectoryEntry,
  type SkillsDirectoryOptions,
  skills,
  skillsFromDirectory,
} from './tool-sources/skills.js';
export { type ToolSearchOptions, toolSearch } from './tool-sources/tool-search.js';
export {
  consoleNetworkTracer,
  type NetworkRunStart,
  type NetworkTraceEndOptions,
  type NetworkTracer,
  type NetworkTraceStatus,
  type NetworkUsageEvent,
  noopNetworkTracer,
  noopRunTraceScope,
  type RunSpan,
  type RunTraceScope,
  type TracedToolCall,
  type TraceRunType,
} from './tracing/network-tracer.js';
export type {
  RunUsage,
  UsageReport,
  UsageReporter,
  UsageSource,
  UsageTotals,
} from './usage.js';
export {
  AgentParamsError,
  EmitValidationError,
  type EmitViolation,
  InvalidEventError,
  isEmitValidationError,
  type ValidationIssue,
} from './validation.js';
