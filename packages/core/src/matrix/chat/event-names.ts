import type { RunLifecycleEventName } from '../agent-network/run-lifecycle.js';

/**
 * The names of the chat events. Apart from their definitions, so that `applyChatEvent` can go
 * into a browser bundle without them (and the schemas they are made of).
 */
export const ChatEventName = {
  userMessage: 'chat.user-message',
  textDelta: 'chat.text-delta',
  reasoningDelta: 'chat.reasoning-delta',
  messageDiscarded: 'chat.message-discarded',
  assistantStep: 'chat.assistant-step',
  toolStarted: 'chat.tool-started',
  toolFinished: 'chat.tool-finished',
  taskFinished: 'chat.task-finished',
  assistantMessage: 'chat.assistant-message',
  approvalRequested: 'chat.approval-requested',
  approvalDecided: 'chat.approval-decided',
  conversationSummarized: 'chat.conversation-summarized',
  modelRetried: 'chat.model-retried',
} as const;

/** The events that end a run, and how that leaves its turn. */
export const RunEndName = {
  completed: 'm4trix:run.completed',
  failed: 'm4trix:run.failed',
  cancelled: 'm4trix:run.cancelled',
} as const satisfies Record<string, RunLifecycleEventName>;

/** What a run says that waits for its turn in the conversation. */
export const RUN_QUEUED = 'm4trix:run.queued' satisfies RunLifecycleEventName;

/** What the stream of a whole chat says first (`ChatRuns`). */
export const CHAT_RUNS = 'm4trix:chat.runs';

/** What a run says when its process is gone and another one goes on with it. */
export const RUN_RECOVERED = 'm4trix:run.recovered' satisfies RunLifecycleEventName;

/** The tool a model gives a typed answer with. How the answer is asked for, so nobody is shown it. */
export const ANSWER_TOOL_NAME = 'm4trix_answer';

/** The tool a model runs those with that `toolSearch` has found. A page shows the one that runs. */
export const CALL_TOOL_NAME = 'call_tool';
