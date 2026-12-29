import type { EventMeta } from '../agent-network/agent-network-event.js';
import type { EventHistory } from '../agent-network/history.js';
import type { ConversationEntry, ConversationState } from '../chat/conversation.js';
import type { SegmentedFoldCompact } from '../context/fold-compaction.js';
import type { OpenInbox } from '../inbox.js';
import type { InvocationLink } from '../invocation-link.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import type { Principal } from '../principal.js';
import type { AgentToolCollection } from '../tool.js';
import type { RunTraceScope } from '../tracing/network-tracer.js';
import type { ReportDetails, UsageReport } from '../usage.js';
import type { LoopAgentContext } from './options.js';

/** A message of the model that is not in the conversation yet, as far as there is one. */
export type Draft = {
  readonly messageId: string;
  /** As it would be stored. */
  readonly message: Promise<ModelAssistantMessage>;
};

export type LoopEvent = {
  readonly name: string;
  readonly meta: Pick<EventMeta, 'eventId' | 'runId' | 'contextId' | 'correlationId'>;
  readonly payload: unknown;
};

/** What the runtime gives an invocation of the loop: its side of `.logic()`. */
export type LoopRun = {
  readonly triggerEvent: LoopEvent;
  readonly inbox: Pick<OpenInbox<LoopEvent>, 'peek' | 'take'>;
  readonly emit: (event: { readonly name: string; readonly payload: unknown }) => void;
  /** Resolves when all that it has emitted is in the store. Rejects when the run is over instead. */
  readonly stored: () => Promise<void>;
  /** See `InvocationLink`, also for the next two. */
  readonly keepCall: InvocationLink['keepCall'];
  readonly keptCall: InvocationLink['keptCall'];
  readonly isForgotten?: InvocationLink['isForgotten'];
  /** Reads the conversation, with what the run has added to it. */
  readonly conversation: (() => Promise<ConversationState>) & {
    readonly compact: SegmentedFoldCompact<ConversationEntry, string>;
  };
  readonly history: Pick<EventHistory, 'context' | 'run'>;
  /** From 2 on, a process that is gone has been at the same event before. */
  readonly attempt: number;
  readonly tools: Pick<AgentToolCollection, 'with'>;
  readonly layers: unknown;
  readonly principal: Principal | undefined;
  readonly tracing: RunTraceScope;
  readonly signal: AbortSignal;
  readonly complete: () => void;
  readonly reportUsage: (usage: UsageReport, details?: ReportDetails) => void;
  /**
   * Reports what the model used for what is a step or an answer next. When that was too much, the run
   * fails before the step gets into the conversation, but after the answer has.
   */
  readonly reportAnswer: (usage: UsageReport) => void;
  /**
   * Says what the model is saying, before it is a step or an answer: that is all there will be of it
   * when the run is cancelled. `draft` is called once at most.
   */
  readonly drafts: (draft: () => Draft) => void;
};

/** What the functions of the user get. */
export function contextOf(run: LoopRun, conversation: ConversationState): LoopAgentContext<never> {
  const { layers, principal, signal } = run;
  const { runId, contextId } = run.triggerEvent.meta;
  return { conversation, layers: layers as never, principal, runId, contextId, signal };
}
