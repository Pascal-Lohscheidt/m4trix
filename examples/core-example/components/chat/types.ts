import type { ChatMessage } from '@m4trix/core/chat';

/** What the chat components show and call. Every transport brings a hook that returns it. */
export type AgentChat = {
  messages: ReadonlyArray<ChatMessage>;
  /** While the agent is `running` it can be stopped. Only an `idle` chat takes something new. */
  status: 'loading' | 'running' | 'idle';
  /** Something to tell the user that is no message, such as an error. */
  notice?: string;
  send: (text: string) => void;
  /** Answers a tool call that waits for an approval. */
  decide: (toolCallId: string, approved: boolean) => void;
  stop: () => void;
};
