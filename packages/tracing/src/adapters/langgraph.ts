import type { Tracer } from '../tracer.js';

/**
 * Callback surface passed to LangGraph / LangChain `callbacks` without importing those packages.
 */
export type LangGraphTracer = Pick<
  Tracer,
  | 'name'
  | 'awaitHandlers'
  | 'flush'
  | 'close'
  | 'traceparent'
  | 'traceparentFromConfig'
  | 'handleChainStart'
  | 'handleChainEnd'
  | 'handleChainError'
  | 'handleLLMStart'
  | 'handleLLMNewToken'
  | 'handleLLMEnd'
  | 'handleLLMError'
  | 'handleChatModelStart'
  | 'handleToolStart'
  | 'handleToolEnd'
  | 'handleToolError'
  | 'handleRetrieverStart'
  | 'handleRetrieverEnd'
  | 'handleRetrieverError'
  | 'handleText'
  | 'handleAgentAction'
  | 'handleAgentEnd'
  | 'handleCustomEvent'
>;

export function toLangGraph(tracer: Tracer): LangGraphTracer {
  return tracer;
}

/**
 * Extracts the active LangChain / LangGraph run id from a node's `RunnableConfig` without
 * importing `@langchain/core` or `@langchain/langgraph`.
 */
export function extractLangGraphRunId(config: unknown): string | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const record = config as Record<string, unknown>;
  const callbacks = record.callbacks;
  if (callbacks && typeof callbacks === 'object' && !Array.isArray(callbacks)) {
    const manager = callbacks as Record<string, unknown>;
    if (typeof manager.getParentRunId === 'function') {
      try {
        const parentId = (manager.getParentRunId as () => unknown)();
        if (typeof parentId === 'string' && parentId.trim()) return parentId.trim();
      } catch {
        // Ignore broken custom callback managers and fall back to plain fields.
      }
    }
    if (typeof manager.runId === 'string' && manager.runId.trim()) return manager.runId.trim();
    if (typeof manager._parentRunId === 'string' && manager._parentRunId.trim()) {
      return manager._parentRunId.trim();
    }
  }
  if (typeof record.runId === 'string' && record.runId.trim()) return record.runId.trim();
  return undefined;
}

/**
 * Returns the W3C `traceparent` header for the active LangGraph node from its `RunnableConfig`,
 * ready to forward via `metadata.traceparent` (for `RemoteGraph`) or an HTTP `traceparent` header.
 */
export function traceparentFromConfig(
  tracer: Pick<Tracer, 'traceparent'>,
  config: unknown,
): string | undefined {
  const runId = extractLangGraphRunId(config);
  return runId ? tracer.traceparent(runId) : undefined;
}
