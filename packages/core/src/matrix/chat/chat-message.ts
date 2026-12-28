/** One entry of a chat as a page shows it. JSON. */
export type ChatMessage = ChatUserMessage | ChatAssistantMessage;

export type ChatUserMessage = {
  /** The id of its event, so it is the same after a reload: use it as a key. */
  readonly id: string;
  readonly role: 'user';
  readonly parts: ReadonlyArray<ChatTextPart | ChatFilePart>;
};

/** Everything the agent said and did until the user wrote again. */
export type ChatAssistantMessage = {
  readonly id: string;
  readonly role: 'assistant';
  /** In the order they happened. */
  readonly parts: ReadonlyArray<ChatTextPart | ChatReasoningPart | ChatToolPart>;
  /**
   * - `running`: the turn has not ended. Whether someone still works on it, only the run knows: a
   *   run that failed leaves its turn like this.
   * - `awaiting-approval`: it goes on when the calls in this state are decided.
   * - `done`: the answer is there. `stopped` says why, if it is not whole.
   * - `interrupted`: the user wrote before it had ended.
   */
  readonly status: 'running' | 'awaiting-approval' | 'done' | 'interrupted';
  /** Why the turn ended before the model was done. */
  readonly stopped?: 'max-steps' | 'cancelled' | 'length' | 'content-filter';
  /** The answer of an agent with an `output` schema, in its JSON form. */
  readonly output?: unknown;
};

export type ChatTextPart = {
  readonly type: 'text';
  readonly text: string;
  /** The message of the model it belongs to. None in a user message. */
  readonly messageId?: string;
  /** Still being written. */
  readonly streaming?: true;
};

/** What the model thought. Providers may only tell a summary, or nothing: then there is no part. */
export type ChatReasoningPart = {
  readonly type: 'reasoning';
  readonly text: string;
  readonly messageId: string;
  readonly streaming?: true;
};

export type ChatFilePart = {
  readonly type: 'file';
  /** Base64 or a URL, as the user sent it: check it before you show it. */
  readonly data: string;
  readonly mediaType: string;
  readonly filename?: string;
};

export type ChatToolPart = {
  readonly type: 'tool-call';
  readonly messageId: string;
  readonly toolCallId: string;
  /** The tool that runs, also when the model called it with the `call_tool` of `toolSearch`. */
  readonly toolName: string;
  /** What the model wrote, or what the user is asked to approve. */
  readonly input: unknown;
  /**
   * - `running`: no result yet.
   * - `done`: `output` is the result.
   * - `failed`: `output` says why, as the model is told.
   * - `awaiting-approval`: show `input` and `reason`, answer with an `ApprovalDecided`.
   * - `approved`: allowed, but it only runs once all others of its step are decided.
   * - `refused`: not run. The user said no, or wrote something else.
   * - `interrupted`: the turn ended without a result. The call may have taken effect.
   */
  readonly state:
    | 'running'
    | 'done'
    | 'failed'
    | 'awaiting-approval'
    | 'approved'
    | 'refused'
    | 'interrupted';
  readonly output?: unknown;
  /** What the user decided. It stays once the call has run. */
  readonly approved?: boolean;
  /** Why it needs an approval; once refused, the reason the user gave. */
  readonly reason?: string;
};
