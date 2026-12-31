/** One entry of a chat as a page shows it. JSON. */
export type ChatMessage = ChatUserMessage | ChatAssistantMessage;

export type ChatUserMessage = {
  /**
   * The id of its event, so it is the same after a reload: use it as a key. One that was just sent
   * has another id until the server has it.
   */
  readonly id: string;
  readonly role: 'user';
  /** The run that it started, or that has read it in the middle of a turn. */
  readonly runId?: string;
  /** The run that it was sent for, where another one has read it: that run has not begun. */
  readonly sentAs?: string;
  /** The id of the chat. */
  readonly contextId?: string;
  readonly parts: ReadonlyArray<ChatTextPart | ChatFilePart>;
  /**
   * The agent has not read it: its run waits until those before it are over, or, with
   * `whenBusy: 'steer'`, until the agent looks for messages.
   * Such messages are at the end of the chat, in the order in which they will be read. One that is
   * stopped before its turn is gone from the chat.
   */
  readonly isWaiting?: true;
};

/**
 * Everything the agent said and did until the user wrote again. A run that no message of the user
 * began, such as one that reports what a job has done, has an entry of its own.
 */
export type ChatAssistantMessage = {
  readonly id: string;
  readonly role: 'assistant';
  /**
   * The run that works on the turn, or did last. With it, a page that was loaded in the middle of
   * a turn can follow the turn to its end, or stop it.
   */
  readonly runId?: string;
  /** The id of the chat. */
  readonly contextId?: string;
  /** In the order they happened. */
  readonly parts: ReadonlyArray<ChatTextPart | ChatReasoningPart | ChatToolPart>;
  /**
   * - `running`: the turn has not ended. After a reload this can also be a turn that nobody works
   *   on any more, because the process ended with it.
   * - `awaiting-approval`: it goes on when the calls in this state are decided.
   * - `done`: the answer is there. `stopped` says why, if it is not whole. Also when the user wrote
   *   again before that, and the agent read it in the same run: it goes on after that message.
   * - `failed`: its run failed. Why is in the run's `m4trix:run.failed`, for those who follow it.
   * - `cancelled`: its run was cancelled, e.g. with a stop button. What the model had said by then
   *   is there; if it was in the middle of an answer, `stopped` is `cancelled` too.
   * - `unfinished`: the user wrote again before it had ended, and another run has read that: instead
   *   of deciding a call, or after the process had ended with it. One that a message stops
   *   (`whenBusy: 'interrupt'`) is `cancelled`.
   */
  readonly status: 'running' | 'awaiting-approval' | 'done' | 'failed' | 'cancelled' | 'unfinished';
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

/** A file that a tool has shown the model. */
export type ChatToolFilePart = {
  readonly type: 'file';
  readonly mediaType: string;
  readonly filename?: string;
  /** How many bytes it has. Told where `data` is not. */
  readonly size?: number;
  /** Base64. Only from an endpoint with `toolFiles: true`. */
  readonly data?: string;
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
   * - `done`: `output` is the result, unless the call has only begun a task: see `background`.
   * - `failed`: `output` says why, as the model is told. For an error that the tool threw it is a
   *   general sentence, unless `errorMessage` of the endpoint says something else.
   * - `awaiting-approval`: show `input` and `reason`, answer with an `ApprovalDecided`.
   * - `approved`: allowed, but it only runs once all others of its step are decided.
   * - `refused`: not run. The user said no, or wrote something else.
   * - `outcome-unknown`: the turn ended without a result, or the server died in the middle of a call
   *   that must not run again. It may have taken effect.
   */
  readonly state:
    | 'running'
    | 'done'
    | 'failed'
    | 'awaiting-approval'
    | 'approved'
    | 'refused'
    | 'outcome-unknown';
  readonly output?: unknown;
  /** What the model got in place of `output`, when the tool returned a `Tool.result`. */
  readonly content?: ReadonlyArray<Pick<ChatTextPart, 'type' | 'text'> | ChatToolFilePart>;
  /**
   * The call has begun a task in the background, and the turn went on without it (see
   * `subAgentTool`). The `state` is `done` from then on; how the task goes is here:
   *
   * - `running`: there is no `output` yet. After a reload this can also be a task that nobody works
   *   on any more, because the process ended with it.
   * - `done`: `output` is the result.
   * - `failed`: `output` says why, as the model is told. Also when it was stopped: right after
   *   `chat.stop({ toolCallId })` there is no `output` yet.
   */
  readonly background?: 'running' | 'done' | 'failed';
  /** What the user decided. It stays once the call has run. */
  readonly approved?: boolean;
  /** Why it needs an approval; once refused, the reason the user gave. */
  readonly reason?: string;
  /**
   * What the sub-agent of this call says and does (see `subAgentTool`), its own sub-agents
   * included. Live only, from a stream with `children: true`: after a reload there is just the
   * result, `output`. None before it has said something. If it is still at work when the call is
   * `failed` or `outcome-unknown`, its turn is `failed` or `unfinished`. A tool of your own may begin several: each has
   * messages of its own, one after the other, with its own `contextId`.
   */
  readonly messages?: ReadonlyArray<ChatMessage>;
};
