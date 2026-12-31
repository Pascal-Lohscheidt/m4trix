import { Schema as S } from 'effect';
import { AgentNetworkEvent } from '../agent-network/agent-network-event.js';
import { ChatEventName } from './event-names.js';

/**
 * The events of a chat. `LoopAgent` speaks them, and an agent you write yourself can too: then
 * `Conversation`, `modelMessages`, `chatMessages` and `applyChatEvent` work for it.
 *
 * A `UserMessage` or an `ApprovalDecided` starts a turn. Exactly one `AssistantMessage` or
 * `ApprovalRequested` ends it.
 */

const providerData = S.optional(S.Record(S.String, S.Unknown));

const Text = S.Struct({ type: S.Literal('text'), text: S.String, providerData });
const Reasoning = S.Struct({ type: S.Literal('reasoning'), text: S.String, providerData });
const ToolCall = S.Struct({
  type: S.Literal('tool-call'),
  toolCallId: S.String,
  /**
   * What the provider called it, if that is something else: providers may start their count anew in
   * every answer. `modelMessages` gives it back to them.
   */
  providerCallId: S.optional(S.String),
  toolName: S.String,
  input: S.optional(S.Unknown),
  invalidInput: S.optional(S.String),
  providerData,
});

/** A `ModelAssistantMessage`. */
export const AssistantContent = S.Struct({
  role: S.Literal('assistant'),
  content: S.Union([S.String, S.Array(S.Union([Text, Reasoning, ToolCall]))]),
  model: S.optional(S.String),
});

export const ChatFile = S.Struct({
  data: S.String,
  mediaType: S.String,
  filename: S.optional(S.String),
});

/** What a tool has shown the model in place of its output: see `Tool.result`. */
export const ToolContent = S.Array(
  S.Union([
    S.Struct({ type: S.Literal('text'), text: S.String }),
    S.Struct({
      type: S.Literal('file'),
      mediaType: S.String,
      filename: S.optional(S.String),
      /** Base64. Not there where the file was left out, as in the events that a page gets. */
      data: S.optional(S.String),
      /** How many bytes it has: told where `data` is not. */
      size: S.optional(S.Number),
    }),
  ]),
);

/** Why a turn ended before the model was done. */
export const Stopped = S.Literals(['max-steps', 'cancelled', 'length', 'content-filter']);

/** What the request and the answer took, by the provider's count. `contextTokens` goes by it. */
const tokens = S.optional(S.Number);

/**
 * What the provider refused to take any more of the conversation before this answer: what the model
 * had thought, or also the files of earlier messages and tool calls. `modelMessages` leaves it out from
 * then on.
 */
export const LeftOut = S.Literals(['reasoning', 'files']);

export const RequestedApproval = S.Struct({
  toolCallId: S.String,
  toolName: S.String,
  input: S.Unknown,
  reason: S.optional(S.String),
});

/**
 * What a user wrote; starts a turn. `files[].data` is base64 or a `data:` URL. A web URL is not
 * passed to the model unless you allow it: see `LoopAgentOptions.allowFileUrl`.
 */
export const UserMessage = AgentNetworkEvent.of(
  ChatEventName.userMessage,
  S.Struct({ text: S.String, files: S.optional(S.Array(ChatFile)) }),
);

const Delta = S.Struct({ messageId: S.String, text: S.String });

/**
 * A piece of the text the model is writing. Transient: for the screen, not for the store. The
 * `AssistantStep` or `AssistantMessage` with the same `messageId` brings the whole text.
 */
export const TextDelta = AgentNetworkEvent.of(ChatEventName.textDelta, Delta, { transient: true });

/** Like `TextDelta`, for what the model thinks before it answers. */
export const ReasoningDelta = AgentNetworkEvent.of(ChatEventName.reasoningDelta, Delta, {
  transient: true,
});

/**
 * The model starts its answer over (after a failed call): drop what you show of the message
 * `messageId`. Its deltas come again, under a new id. Transient, like the deltas.
 */
export const MessageDiscarded = AgentNetworkEvent.of(
  ChatEventName.messageDiscarded,
  S.Struct({ messageId: S.String }),
  { transient: true },
);

/**
 * A model call failed and will be made again after `delayMs`; `attempt` is the one that
 * failed, from 1. For a page that says why nothing happens. It has no word of the error, because
 * everyone in the chat gets it: that is in `retry.onRetry`. Transient.
 */
export const ModelRetried = AgentNetworkEvent.of(
  ChatEventName.modelRetried,
  S.Struct({ attempt: S.Number, delayMs: S.Number }),
  { transient: true },
);

/**
 * The chat got too long for the model, which now reads a summary in place of its older part. What
 * is stored, and what the page shows, is still all of it. Transient.
 */
export const ConversationSummarized = AgentNetworkEvent.of(
  ChatEventName.conversationSummarized,
  S.Struct({}),
  { transient: true },
);

/**
 * What the model said and which tools it called. The turn goes on. Without calls it is the answer to
 * a user who has written again meanwhile: the model reads that next.
 */
export const AssistantStep = AgentNetworkEvent.of(
  ChatEventName.assistantStep,
  S.Struct({
    messageId: S.String,
    message: AssistantContent,
    /** What the model was told after it, next to the results of its calls. Not for the user. */
    followUp: S.optional(S.String),
    /**
     * `length`: it broke off at the limit of output tokens. Its calls may not be whole, so none was
     * run. `content-filter`: the model declined, and went on with what the user wrote next.
     */
    stopped: S.optional(S.Literals(['length', 'content-filter'])),
    leftOut: S.optional(LeftOut),
    tokens,
    /**
     * The `eventId` of a `UserMessage` that the model had not read for this: it came while the model
     * was at work. When that is stored before this step, the step still belongs before it.
     */
    unread: S.optional(S.String),
  }),
);

/** A tool call begins to run. `toolName` is what runs, not the `call_tool` of `toolSearch`. */
export const ToolStarted = AgentNetworkEvent.of(
  ChatEventName.toolStarted,
  S.Struct({ toolCallId: S.String, toolName: S.String }),
);

/**
 * The name of the error, when `output` is its text: one that the tool threw, or that its result does
 * not fit its schema (`ToolOutputError`). That was not written for the user, so a client gets a
 * general sentence in its place, unless `errorMessage` of its endpoint says something else.
 */
const errorName = S.optional(S.String);

/**
 * The result of a tool call, as the model gets it. With `isError`, `output` says what went wrong.
 * The first result of a call counts.
 */
export const ToolFinished = AgentNetworkEvent.of(
  ChatEventName.toolFinished,
  S.Struct({
    toolCallId: S.String,
    toolName: S.String,
    output: S.Unknown,
    /**
     * What the model gets in place of `output`: texts and files, as `executeForModel` returns them. A
     * client is told what files there are, but does not get them, unless its endpoint has `toolFiles`.
     */
    content: S.optional(ToolContent),
    isError: S.optional(S.Boolean),
    errorName,
    /** It needed an approval, and the user wrote something else before anybody was asked. */
    refused: S.optional(S.Boolean),
    /**
     * The server died in the middle of it, and the tool must not run again: nobody knows whether it
     * took effect. `output` says so to the model. A page shows the call as `outcome-unknown`.
     */
    outcomeUnknown: S.optional(S.Boolean),
    /**
     * The call has only begun a task, and the turn goes on without its result: a `TaskFinished`
     * brings that. `output` says so to the model.
     */
    background: S.optional(S.Literal(true)),
  }),
);

/**
 * A task is over that a tool call has begun in the background (see `subAgentTool`), maybe long after
 * the turn of the call. `output` is what came of it; with `isError` it says what went wrong. The
 * model reads it as a note of the app. The first one of a call counts.
 */
export const TaskFinished = AgentNetworkEvent.of(
  ChatEventName.taskFinished,
  S.Struct({
    toolCallId: S.String,
    toolName: S.String,
    output: S.Unknown,
    isError: S.optional(S.Boolean),
    errorName,
  }),
);

/**
 * The answer; ends the turn. `text` is all of its text. `output` is there when the agent gives
 * typed answers (read it with `outputOf`), `stopped` when the turn ended before the model was done:
 * after a cancel (`cancelled`) the message has what the model had said by then.
 */
export const AssistantMessage = AgentNetworkEvent.of(
  ChatEventName.assistantMessage,
  S.Struct({
    messageId: S.String,
    text: S.String,
    message: AssistantContent,
    output: S.optional(S.Unknown),
    stopped: S.optional(Stopped),
    leftOut: S.optional(LeftOut),
    tokens,
    /**
     * The same as in an `AssistantStep`. This one gets an answer of its own: another agent has asked
     * it (`ask`) while the model was at work.
     */
    unread: S.optional(S.String),
  }),
);

/**
 * Tool calls that run only when someone says yes; ends the turn. `calls` are all that are open.
 * Show each with its `input`: that is what runs. Answer each with an `ApprovalDecided`.
 *
 * The answer to the user comes in the run of the decision. So whoever waits for it in this one waits
 * for either: `ask(UserMessage.make({ text }), [AssistantMessage, ApprovalRequested])`, and the same
 * with `until` of `app.run`.
 */
export const ApprovalRequested = AgentNetworkEvent.of(
  ChatEventName.approvalRequested,
  S.Struct({ calls: S.Array(RequestedApproval) }),
);

/**
 * Yes or no to one call of an `ApprovalRequested`; starts a turn in the same conversation. The
 * `reason` of a no goes to the model. A decision about a call that is not open does nothing.
 *
 * Start it with the idempotency key `approval:<toolCallId>`, as `chatEndpoint` does: a second one about
 * the same call then begins no run, which could get in the way of the first one's (see `whenBusy`).
 */
export const ApprovalDecided = AgentNetworkEvent.of(
  ChatEventName.approvalDecided,
  S.Struct({ toolCallId: S.String, approved: S.Boolean, reason: S.optional(S.String) }),
);
