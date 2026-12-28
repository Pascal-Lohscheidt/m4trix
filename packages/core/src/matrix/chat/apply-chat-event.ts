import type { ModelAssistantMessage, ModelToolCall } from '../model/chat-model.js';
import type {
  ChatAssistantMessage,
  ChatFilePart,
  ChatMessage,
  ChatReasoningPart,
  ChatTextPart,
  ChatToolPart,
} from './chat-message.js';
import { ANSWER_TOOL_NAME, CALL_TOOL_NAME, ChatEventName, RunEndName } from './event-names.js';

// This file goes into browser bundles: it imports types and names, nothing that runs a network.

/** An event as it comes out of a stream. */
export type ChatEventLike = {
  readonly name: string;
  readonly payload?: unknown;
  readonly meta?: {
    readonly eventId?: string;
    readonly runId?: string;
    readonly contextId?: string;
    readonly parentRunId?: string;
  };
};

type Meta = ChatEventLike['meta'];
type Messages = ReadonlyArray<ChatMessage>;
type Part = ChatAssistantMessage['parts'][number];
type Delta = { readonly messageId: string; readonly text: string };
type Answer = {
  readonly messageId: string;
  readonly message: ModelAssistantMessage;
  readonly output?: unknown;
  readonly stopped?: ChatAssistantMessage['stopped'];
};

/**
 * The messages one event later. Follow a run with it in the browser: start with `chatMessages` of
 * the stored conversation (or `[]`), and apply each event of the stream. The result is what
 * loading the page again would show, plus the text that is being written (`streaming`).
 *
 * Pure. Events that are not of a chat change nothing, and neither do those of the last turn that it
 * has applied already, so a stream may start with them. The end of a run takes back what never got
 * into the conversation, such as half an answer, and leaves its turn `failed` or `cancelled` if it
 * did not get to the end. Importing it brings none of the runtime into your bundle.
 *
 * A stream with `children: true` also has the events of the runs begun in the run. Those of
 * sub-agents go into the `messages` of their call (see `ChatToolPart`), which is live only: loading
 * the page again shows the same without them. Those of other conversations change nothing.
 *
 * ```ts
 * for await (const event of events) setMessages((all) => applyChatEvent(all, event));
 * ```
 */
export function applyChatEvent(messages: Messages, event: ChatEventLike): Messages {
  return isOfAnotherChat(messages, event.meta)
    ? inSubAgent(messages, event)
    : applied(messages, event);
}

/**
 * Whether a run speaks that was begun in another one and has a conversation of its own. Where
 * nobody has spoken yet, whoever does begins the chat.
 */
function isOfAnotherChat(messages: Messages, meta: Meta): boolean {
  if (meta?.parentRunId === undefined) return false;
  const own = messages.map(({ contextId }) => contextId).filter((id) => id !== undefined);
  return own.length > 0 && own[own.length - 1] !== meta.contextId;
}

/**
 * `messages` with an event of a sub-agent in the call it works for, which may be a call of another
 * sub-agent; as they were when there is no such call.
 */
function inSubAgent(messages: Messages, event: ChatEventLike): Messages {
  const { contextId = '', parentRunId } = event.meta as NonNullable<Meta>;
  // `subAgentTool` names a conversation after its call, with something of its own at the end.
  const toolCallId = contextId.slice(0, contextId.lastIndexOf('/'));
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at] as ChatMessage;
    if (message.role === 'user') continue;
    // Calls of two runs may have the same id.
    const mayBeCaller = message.runId === undefined || message.runId === parentRunId;
    for (let index = message.parts.length - 1; index >= 0; index--) {
      const part = message.parts[index] as Part;
      if (part.type !== 'tool-call') continue;
      const before = part.messages ?? [];
      const isCaller = mayBeCaller && part.toolCallId === toolCallId;
      const after = isCaller ? applied(before, event) : inSubAgent(before, event);
      if (after === before) {
        if (isCaller) return messages;
        continue;
      }
      const parts = [...message.parts];
      parts[index] = { ...part, messages: after };
      const next = [...messages];
      next[at] = { ...message, parts };
      return next;
    }
  }
  return messages;
}

function applied(messages: Messages, event: ChatEventLike): Messages {
  const payload = event.payload as never;
  switch (event.name) {
    case ChatEventName.userMessage:
      return userWrote(messages, payload, event.meta);
    case ChatEventName.textDelta:
      return streamed(messages, 'text', payload, event.meta);
    case ChatEventName.reasoningDelta:
      return streamed(messages, 'reasoning', payload, event.meta);
    case ChatEventName.messageDiscarded: {
      const { messageId } = payload as Delta;
      return withoutStreamed(messages, (part) => part.messageId === messageId);
    }
    case ChatEventName.assistantStep:
      return answered(messages, payload, event.meta, false);
    case ChatEventName.assistantMessage:
      return answered(messages, payload, event.meta, true);
    case ChatEventName.toolFinished:
      return toolFinished(messages, payload);
    case ChatEventName.approvalRequested:
      return approvalRequested(messages, payload);
    case ChatEventName.approvalDecided:
      return approvalDecided(messages, payload, event.meta);
    case RunEndName.completed:
      return withoutStreamed(messages);
    case RunEndName.failed:
      return cutOff(messages, 'failed', event.meta);
    case RunEndName.cancelled:
      return cutOff(messages, 'cancelled', event.meta);
    default:
      return messages;
  }
}

/** Where an entry belongs, as far as the event or the entry before it knows. */
const placeOf = (known: Meta): Pick<ChatMessage, 'runId' | 'contextId'> => ({
  ...(known?.runId === undefined ? {} : { runId: known.runId }),
  ...(known?.contextId === undefined ? {} : { contextId: known.contextId }),
});

function userWrote(
  messages: Messages,
  { text, files = [] }: { text: string; files?: ReadonlyArray<Omit<ChatFilePart, 'type'>> },
  meta: Meta,
): Messages {
  const id = meta?.eventId ?? meta?.runId ?? `message-${messages.length + 1}`;
  if (messages.some((message) => message.id === id)) return messages;
  const settled = withoutStreamed(messages);
  const last = settled[settled.length - 1];
  const before =
    last?.role === 'assistant'
      ? replaceLast(settled, {
          ...last,
          parts: closed(last.parts),
          status: isOver(last.status) ? last.status : 'interrupted',
        })
      : settled;
  const parts = [
    ...(text === '' ? [] : [{ type: 'text' as const, text }]),
    ...files.map((file) => ({ type: 'file' as const, ...file })),
  ];
  return [...before, { id, role: 'user', ...placeOf(meta), parts }];
}

function streamed(
  messages: Messages,
  type: 'text' | 'reasoning',
  { messageId, text }: Delta,
  meta: Meta,
): Messages {
  if (text === '' || isShown(messages, messageId)) return messages;
  const reply = replyIn(messages, meta);
  const last = reply.parts[reply.parts.length - 1];
  const goesOn = last?.type === type && last.messageId === messageId;
  const part: ChatTextPart | ChatReasoningPart = {
    type,
    messageId,
    text: goesOn ? last.text + text : text,
    streaming: true,
  };
  const before = goesOn ? reply.parts.slice(0, -1) : reply.parts;
  return withReply(messages, { ...reply, parts: [...before, part] });
}

/** A whole answer of the model, in place of what was streamed of it. */
function answered(messages: Messages, answer: Answer, meta: Meta, isEnd: boolean): Messages {
  const { messageId, message, output, stopped } = answer;
  if (isShown(messages, messageId)) return messages;
  const settled = withoutStreamed(messages);
  const reply = replyIn(settled, meta);
  const said = shownParts(messageId, message, isEnd);
  // While a turn goes on there is no entry without anything in it.
  if (!isEnd && said.length === 0 && reply.parts.length === 0) {
    return settled.filter((message) => message !== reply);
  }
  return withReply(settled, {
    id: reply.id,
    role: 'assistant',
    // Where no user has written, whoever speaks begins a turn.
    ...placeOf(settled[0] === reply ? { ...reply, ...meta } : reply),
    status: isEnd ? 'done' : 'running',
    // A step that broke off is followed by another try.
    ...(isEnd && stopped !== undefined ? { stopped } : {}),
    ...(output === undefined ? {} : { output }),
    parts: [...closed(reply.parts), ...said],
  });
}

function shownParts(messageId: string, { content }: ModelAssistantMessage, isEnd: boolean): Part[] {
  const parts = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
  return parts.flatMap((part): Part[] => {
    if (part.type !== 'tool-call') {
      return part.text.trim() === '' ? [] : [{ type: part.type, messageId, text: part.text }];
    }
    const { toolCallId, toolName } = part;
    // The turn is over, so calls next to an answer never run.
    if (isEnd || toolName === ANSWER_TOOL_NAME) return [];
    return [{ type: 'tool-call', messageId, toolCallId, ...shownCall(part), state: 'running' }];
  });
}

/** The tool that a call is for, and its input: `call_tool` only passes both on. */
function shownCall({
  toolName,
  input,
  invalidInput,
}: ModelToolCall): Pick<ChatToolPart, 'toolName' | 'input'> {
  const inner = toolName === CALL_TOOL_NAME ? (input as Record<string, unknown> | null) : undefined;
  if (typeof inner?.name === 'string') return { toolName: inner.name, input: inner.input ?? {} };
  return { toolName, input: invalidInput ?? input ?? {} };
}

function toolFinished(
  messages: Messages,
  result: { toolCallId: string; output: unknown; isError?: boolean },
): Messages {
  return changeCall(messages, result.toolCallId, (call) =>
    call.state === 'done' || call.state === 'failed' || wasNeverDecided(call)
      ? call
      : { ...call, state: result.isError ? 'failed' : 'done', output: result.output },
  );
}

function approvalRequested(
  messages: Messages,
  { calls }: { calls: ReadonlyArray<Omit<ChatToolPart, 'type' | 'messageId' | 'state'>> },
): Messages {
  return calls.reduce(
    (current, { toolCallId, toolName, input, reason }) =>
      changeCall(current, toolCallId, (call) =>
        call.state === 'running' && call.approved === undefined
          ? {
              ...call,
              state: 'awaiting-approval',
              toolName,
              input,
              ...(reason === undefined ? {} : { reason }),
            }
          : call,
      ),
    messages,
  );
}

function approvalDecided(
  messages: Messages,
  { toolCallId, approved, reason }: { toolCallId: string; approved: boolean; reason?: string },
  meta: Meta,
): Messages {
  const decided = (call: ChatToolPart): ChatToolPart => {
    if (call.state !== 'awaiting-approval') return call;
    const { reason: _, ...asked } = call;
    return {
      ...(approved ? call : asked),
      state: approved ? 'running' : 'refused',
      approved,
      ...(approved || reason === undefined ? {} : { reason }),
    };
  };
  // The turn goes on in the run of the decision.
  return changeCall(messages, toolCallId, decided, placeOf(meta));
}

/**
 * What a run leaves behind that did not get to the end of its turn. Any other run may end like this
 * without a word about the turn: one that was over, or one that waits for the user.
 */
function cutOff(messages: Messages, status: 'failed' | 'cancelled', meta: Meta): Messages {
  const settled = withoutStreamed(messages);
  const last = settled[settled.length - 1];
  if (!last || last.runId !== meta?.runId) return settled;
  const reply = replyIn(settled, meta);
  if (reply.status !== 'running') return settled;
  return withReply(settled, { ...reply, parts: closed(reply.parts), status });
}

/**
 * `messages` with `change` applied to the newest call with this id, and `place` to the entry it is
 * in; as they were without one.
 */
function changeCall(
  messages: Messages,
  toolCallId: string,
  change: (call: ChatToolPart) => ChatToolPart,
  place: ReturnType<typeof placeOf> = {},
): Messages {
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at] as ChatMessage;
    if (message.role === 'user') continue;
    for (let index = message.parts.length - 1; index >= 0; index--) {
      const part = message.parts[index] as Part;
      if (part.type !== 'tool-call' || part.toolCallId !== toolCallId) continue;
      const changed = change(part);
      if (changed === part) return messages;
      const all = message.parts.map((other) => (other === part ? changed : other));
      const parts = withWaiting(all, part.messageId);
      const next = [...messages];
      next[at] = { ...message, ...place, parts, status: statusOf(message.status, parts) };
      return next;
    }
  }
  return messages;
}

/** The parts, with the approved calls of a step waiting as long as another one of it is open. */
function withWaiting(parts: ReadonlyArray<Part>, messageId: string): ReadonlyArray<Part> {
  const isOpen = parts.some((part) => part.messageId === messageId && isAwaiting(part));
  return parts.map((part) =>
    part.type === 'tool-call' &&
    part.messageId === messageId &&
    part.approved === true &&
    (part.state === 'running' || part.state === 'approved')
      ? { ...part, state: isOpen ? 'approved' : 'running' }
      : part,
  );
}

/** Nobody works on the turn any more. */
const isOver = (status: ChatAssistantMessage['status']): boolean =>
  status !== 'running' && status !== 'awaiting-approval';

function statusOf(
  before: ChatAssistantMessage['status'],
  parts: ReadonlyArray<Part>,
): ChatAssistantMessage['status'] {
  if (isOver(before)) return before;
  return parts.some(isAwaiting) ? 'awaiting-approval' : 'running';
}

/** The user wrote something else instead: what comes about such a call later does not count. */
const wasNeverDecided = (call: ChatToolPart): boolean =>
  call.state === 'refused' && call.approved === undefined;

const isAwaiting = (part: Part): boolean =>
  part.type === 'tool-call' && part.state === 'awaiting-approval';

const isStreaming = (part: Part): boolean => part.type !== 'tool-call' && part.streaming === true;

/** Whether a message of the model is there already, as a whole. */
const isShown = (messages: Messages, messageId: string): boolean =>
  messages.some(
    ({ role, parts }) =>
      role === 'assistant' &&
      parts.some((part) => part.messageId === messageId && !isStreaming(part as Part)),
  );

/** The parts once the conversation went on: calls without a result will not get one. */
function closed(parts: ReadonlyArray<Part>): ReadonlyArray<Part> {
  return parts.map((part) => {
    if (part.type !== 'tool-call') return part;
    // An approved one waited for the others, so it did not run either.
    if (part.state === 'awaiting-approval' || part.state === 'approved') {
      return { ...part, state: 'refused' };
    }
    return part.state === 'running' ? { ...part, state: 'interrupted' } : part;
  });
}

/** The entry of the agent at the end of `messages`, or the one that begins now. */
function replyIn(messages: Messages, meta: Meta): ChatAssistantMessage {
  const last = messages[messages.length - 1];
  if (last?.role === 'assistant') return last;
  return {
    id: last ? `${last.id}:reply` : 'reply',
    role: 'assistant',
    ...placeOf(last ?? meta),
    parts: [],
    status: 'running',
  };
}

const withReply = (messages: Messages, reply: ChatAssistantMessage): Messages =>
  messages[messages.length - 1]?.role === 'assistant'
    ? replaceLast(messages, reply)
    : [...messages, reply];

const replaceLast = (messages: Messages, message: ChatMessage): Messages => [
  ...messages.slice(0, -1),
  message,
];

/** Without what is still being written, and without an entry that has nothing else. */
function withoutStreamed(
  messages: Messages,
  isMeant: (part: Part) => boolean = () => true,
): Messages {
  const last = messages[messages.length - 1];
  if (last?.role !== 'assistant') return messages;
  const parts = last.parts.filter((part) => !isStreaming(part) || !isMeant(part));
  if (parts.length === last.parts.length) return messages;
  return parts.length === 0 && last.status === 'running'
    ? messages.slice(0, -1)
    : replaceLast(messages, { ...last, parts });
}
