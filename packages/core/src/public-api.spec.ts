/**
 * The public surface of `@m4trix/core` (`.`, `./testing`): what users need is
 * exported, internal helpers and removed APIs are not. The full surface, with signatures, is
 * checked by the API report (`pnpm --filter @m4trix/core api:check`).
 */
import { describe, expect, expectTypeOf, test } from 'vitest';
import type {
  AgentNetworkSetupContext,
  AgentNetworkStore,
  AgentNetworkStoreKey,
  AuthResult,
  DependencyLayerDef,
  DependencyLayerInstance,
  DependencyLayerValue,
  Envelope,
  EventHistory,
  EventPlane,
  EventTransport,
  NetworkLogger,
  NetworkMetric,
  NetworkTracer,
  NetworkTraceStatus,
  Principal,
  RunMeta,
  RunOutcome,
  StoredEvent,
  WiringErrorCode,
} from './index.js';
import * as root from './index.js';
import * as matrix from './matrix/index.js';
import * as testing from './testing/index.js';

/** Runtime exports of the root entry point that users rely on. */
const expectedValues = [
  'Agent',
  'AgentNetwork',
  'AgentNetworkEvent',
  'AgentAbortedError',
  'AgentParamsError',
  'AskFailedError',
  'AskTimeoutError',
  'ChannelName',
  'ChildRunEnded',
  'ContextFold',
  'ContextFoldDefinitionError',
  'ContextStrategy',
  'ContextView',
  'DependencyLayer',
  'EmitValidationError',
  'EventAggregator',
  'ExposeAuthError',
  'ExposeConversationNotFoundError',
  'ExposeCrossOriginError',
  'ExposeNotAcceptableError',
  'ExposePayloadTooLargeError',
  'ExposeRunNotFoundError',
  'ExposeValidationError',
  'ExpressEndpoint',
  'FetchEndpoint',
  'InvalidEventError',
  'ModelError',
  'NetworkStoppedError',
  'NetworkStoreError',
  'NetworkWiringError',
  'NoListenerError',
  'NonJsonPayloadError',
  'PositionNotFoundError',
  'ReservedEventNameError',
  'RunCancelledError',
  'RunEndedError',
  'RunFencedError',
  'RunIdInUseError',
  'RunAbandonedError',
  'RunLifecycleEvent',
  'RunLimitExceededError',
  'RunTimeoutError',
  'RunUnavailableError',
  'S',
  'SegmentedFold',
  'SlowReaderError',
  'StoreTimeoutError',
  'ApprovalDecided',
  'ApprovalRequested',
  'AssistantMessage',
  'AssistantStep',
  'Conversation',
  'ConversationSummarized',
  'LoopAgent',
  'LoopAgentOutputError',
  'MessageDiscarded',
  'ModelRetried',
  'ReasoningDelta',
  'TextDelta',
  'ToolFinished',
  'ToolStarted',
  'UserMessage',
  'applyChatEvent',
  'chatEndpoint',
  'chatMessages',
  'inputOf',
  'modelMessages',
  'outputOf',
  'subAgentTool',
  'Tool',
  'ToolApprovalError',
  'ToolDefinitionError',
  'ToolExecutionError',
  'ToolInputError',
  'ToolOutputError',
  'ToolTimeoutError',
  'aiSdkModel',
  'codeTool',
  'completeModel',
  'consoleNetworkLogger',
  'consoleNetworkTracer',
  'childContextPrefix',
  'createInMemoryNetworkStore',
  'createInMemoryTransport',
  'createPostgresStore',
  'defineProxyKind',
  'isRunEndEnvelope',
  'isRunLifecycleEnvelope',
  'isRetryableError',
  'mcpTools',
  'FoldCompactionError',
  'isFoldCheckpointEvent',
  'noopNetworkTracer',
  'noopRunTraceScope',
  'postgresStoreSchema',
  'registerSSEStream',
  'skills',
  'skillsFromDirectory',
  'approxTokenCount',
  'toAiSdkTools',
  'toAnthropicTools',
  'toOpenAITools',
  'toolSearch',
  'withFallback',
  'withRetry',
];

/** Names that are internal (or removed) and must not be part of the public surface. */
const hiddenValues = [
  // removed APIs
  'AgentFactory',
  'DepedencyLayer',
  'Done',
  'EventAggregatorInstance',
  'NextEndpoint',
  'PublishAndAwaitTimeoutError',
  'Skill',
  'SocketIoFactory',
  'Proxy',
  'registerCustomProxy',
  // types only: `Agent.of(name)`, `AgentNetwork.setup` and `network.start()` make them
  'AgentBuilder',
  'AgentNetworkBuilder',
  'AgentToolCollection',
  'ConfiguredChannel',
  'LayerName',
  'ProxyConsumer',
  'startNetwork',
  // generic names kept off the root: the strategies live on ContextStrategy
  'approxTokens',
  'dropOldest',
  'elide',
  'fromNewest',
  // internal helpers
  'ANSWER_TOOL_NAME',
  'ChatEventName',
  'DEFAULT_FOLD_CACHE_MAX_ENTRIES',
  'DEFAULT_FOLD_CACHE_TTL',
  'DEFAULT_IN_MEMORY_STORE_MAX_CONTEXTS',
  'DEFAULT_IN_MEMORY_STORE_TTL',
  'DEFAULT_POSTGRES_SCHEMA',
  'DEFAULT_RECONNECT_WINDOW',
  'DEFAULT_RUN_IDLE_TIMEOUT',
  'DEFAULT_RUN_LIMITS',
  'DEFAULT_RUN_MAX_DEPTH',
  'DEFAULT_RUN_MAX_DURATION',
  'DEFAULT_RUN_MAX_EVENTS',
  'DEFAULT_RUN_MAX_RUNS',
  'DEFAULT_STORE_TIMEOUT',
  'DependencyLayerInstanceTypeId',
  'EventMetaSchema',
  'RESERVED_EVENT_PREFIX',
  'ModelConversation',
  'renderMessages',
  'ContextFoldImpl',
  'SegmentedFoldImpl',
  'abortable',
  'addFoldSources',
  'addFolds',
  'assertCompactable',
  'compactor',
  'consoleTracer',
  'consoleTracerLayer',
  'encodeFoldCheckpointState',
  'restoreFoldCheckpoint',
  'agentFailureOutcome',
  'assertDependencyMatch',
  'assertLayersProvided',
  'assertUniqueLayerNames',
  'channelAcceptsEvent',
  'channelHasProxy',
  'createFoldCache',
  'createFoldReader',
  'createInboundPublisher',
  'createInMemoryRunLedger',
  'createInteractiveStream',
  'createProxyExposeContext',
  'createView',
  'foldAccessors',
  'foldCheckpointEventName',
  'foldDefinitionError',
  'givenJsonSchema',
  'guardNetworkTracer',
  'inputSchemaOf',
  'inspectEventPlane',
  'isDependencyLayerInstance',
  'isEventDefinition',
  'isReservedEventName',
  'isSegmentedFold',
  'isSegmentedState',
  'keepFromIndex',
  'limitExceededOutcome',
  'mergeDependencyLayers',
  'outcomeError',
  'outcomeTraceStatus',
  'partsOf',
  'pickRunLimits',
  'postgresSetupStatement',
  'postgresTables',
  'quietSettings',
  'readParts',
  'resolveChannelsForProxyKind',
  'resolveFoldCacheOptions',
  'resolveFoldOptions',
  'resolveRunLimits',
  'retryAfterMs',
  'runEndEnvelope',
  'runUnavailableEnvelope',
  'serializeAgentError',
  'serializeError',
  'signaturesOf',
  'storeErrorOutcome',
  'streamFailedEnvelope',
  'layersIn',
  'listedTools',
  'makeLoopAgent',
  'sourceOver',
  'taskConversation',
  'toolsIn',
  'toolOutputOf',
  'toolOverTools',
  'toolsOf',
  'traceEndStatus',
  'tracerFailureLogger',
  'untilAborted',
  'usageOf',
  'wellFormed',
  'withPlainRoot',
  'withRunUsage',
];

describe('public API', () => {
  test('the root entry point exports what users need', () => {
    for (const name of expectedValues) expect(root, name).toHaveProperty(name);
  });

  test('internal helpers and removed APIs are not exported', () => {
    const exported = Object.keys(root);
    expect(exported.filter((name) => hiddenValues.includes(name))).toEqual([]);
  });

  test('the root exports what the modules under matrix/ export, all of it', () => {
    expect(Object.keys(matrix).sort()).toEqual(Object.keys(root).sort());
  });

  test('./testing exports the contract suites and the scripted model only', () => {
    expect(Object.keys(testing).sort()).toEqual([
      'runStoreContract',
      'runTransportContract',
      'scriptedModel',
    ]);
  });

  test('the setup context has no spawner', () => {
    expectTypeOf<AgentNetworkSetupContext>().not.toHaveProperty('spawner');
    expectTypeOf<'spawner-listen-not-accepted'>().not.toMatchTypeOf<WiringErrorCode>();
  });

  test('types users need are exported', () => {
    expectTypeOf<Envelope>().toHaveProperty('meta');
    expectTypeOf<RunMeta>().toEqualTypeOf<{ runId: string; contextId: string }>();
    expectTypeOf<EventPlane>().toHaveProperty('publish');
    expectTypeOf<EventTransport>().toBeObject();
    expectTypeOf<AgentNetworkStore>().toHaveProperty('append');
    expectTypeOf<AgentNetworkStoreKey>().toHaveProperty('namespace');
    expectTypeOf<StoredEvent>().toHaveProperty('name');
    expectTypeOf<EventHistory>().toBeObject();
    expectTypeOf<NetworkLogger>().toBeObject();
    expectTypeOf<NetworkMetric>().toHaveProperty('name');
    expectTypeOf<NetworkTracer>().toHaveProperty('onRunStart');
    expectTypeOf<NetworkTraceStatus>().toEqualTypeOf<'ok' | 'error' | 'cancelled'>();
    expectTypeOf<Principal>().toHaveProperty('id');
    expectTypeOf<AuthResult>().toBeObject();
    expectTypeOf<RunOutcome>().toBeObject();
    expectTypeOf<DependencyLayerDef<'Db', { query: () => void }, typeof root.S.String>>()
      .toHaveProperty('_tag')
      .toEqualTypeOf<'DependencyLayerDef'>();
    expectTypeOf<
      DependencyLayerValue<{ q: number }, typeof root.S.String>['config']
    >().toBeString();
    expectTypeOf<DependencyLayerValue<{ q: number }, typeof root.S.String>['q']>().toBeNumber();
    expectTypeOf<DependencyLayerInstance<'Db', object, typeof root.S.String>>().toHaveProperty(
      'config',
    );
  });

  test('removed types stay removed', () => {
    // Inline type imports rather than named imports, so sorting imports can't separate the
    // directives from the names they cover. If a name comes back, the directive goes unused.
    // @ts-expect-error the spawner API was removed
    expectTypeOf<import('./index.js').SpawnerBuilder>().toBeAny();
    // @ts-expect-error the socket.io helpers were removed
    expectTypeOf<import('./index.js').SocketEventName>().toBeAny();
  });

  test('internal and generic type names are not exported', () => {
    // @ts-expect-error the runtime's view options are internal
    expectTypeOf<import('./index.js').RuntimeViewOptions>().toBeAny();
    // @ts-expect-error strategies are typed as ContextStrategy, not a generic Strategy
    expectTypeOf<import('./index.js').Strategy<string>>().toBeAny();
    // @ts-expect-error the segment strategy type is SegmentContextStrategy
    expectTypeOf<import('./index.js').SegmentStrategy<string>>().toBeAny();
    // @ts-expect-error a strategy's second argument is ContextStrategyBudget
    expectTypeOf<import('./index.js').StrategyContext<string>>().toBeAny();
  });
});
