import { AgentNetworkEvent, S } from '@m4trix/core';

/** What the user writes. It starts a turn. */
export const Prompt = AgentNetworkEvent.of('prompt', S.Struct({ text: S.String }));

/** The whole answer of the assistant. It ends the turn. */
export const Reply = AgentNetworkEvent.of('reply', S.Struct({ text: S.String }));

/** A piece of the answer while it is written. It is only shown, so it need not be stored. */
export const ReplyDelta = AgentNetworkEvent.of('reply-delta', S.Struct({ text: S.String }), {
  transient: true,
});

export const ToolStarted = AgentNetworkEvent.of(
  'tool-started',
  S.Struct({ toolCallId: S.String, toolName: S.String }),
);

export const ToolFinished = AgentNetworkEvent.of(
  'tool-finished',
  S.Struct({ toolCallId: S.String, toolName: S.String, error: S.optional(S.String) }),
);

/** Asks the background sub-agent to do something. It starts a run of its own. */
export const SubAgentTaskRequested = AgentNetworkEvent.of(
  'sub-agent-task-requested',
  S.Struct({ prompt: S.String }),
);

/** What the sub-agent found out or did. It ends that run. */
export const SubAgentTaskCompleted = AgentNetworkEvent.of(
  'sub-agent-task-completed',
  S.Struct({ result: S.String }),
);

/** Asks the user whether a shell command may run. */
export const CommandApprovalRequested = AgentNetworkEvent.of(
  'command-approval-requested',
  S.Struct({ command: S.String, cwd: S.String, reason: S.optional(S.String) }),
);

export const CommandApprovalResolved = AgentNetworkEvent.of(
  'command-approval-resolved',
  S.Struct({ approved: S.Boolean }),
);
