import type { ConversationEntry, ConversationState } from '../chat/conversation.js';
import type { SegmentedFoldCompact } from '../context/fold-compaction.js';
import type { Principal } from '../principal.js';
import type { AgentToolCollection } from '../tool.js';
import type { RunTraceScope } from '../tracing/network-tracer.js';
import type { UsageReport } from '../usage.js';
import type { Trigger } from './next-step.js';
import type { LoopAgentContext } from './options.js';

/** What the runtime gives an invocation of the loop: its side of `.logic()`. */
export type LoopRun = {
  readonly triggerEvent: {
    readonly name: string;
    readonly meta: Trigger & { readonly contextId: string };
  };
  readonly emit: (event: { readonly name: string; readonly payload: unknown }) => void;
  /** Reads the conversation, with what the run has added to it. */
  readonly conversation: (() => Promise<ConversationState>) & {
    readonly compact: SegmentedFoldCompact<ConversationEntry, string>;
  };
  readonly tools: Pick<AgentToolCollection, 'with'>;
  readonly layers: unknown;
  readonly principal: Principal | undefined;
  readonly tracing: RunTraceScope;
  readonly signal: AbortSignal;
  readonly complete: () => void;
  readonly reportUsage: (usage: UsageReport) => void;
};

/** What the functions of the user get. */
export function contextOf(run: LoopRun, conversation: ConversationState): LoopAgentContext<never> {
  const { layers, principal, signal } = run;
  const { runId, contextId } = run.triggerEvent.meta;
  return { conversation, layers: layers as never, principal, runId, contextId, signal };
}
