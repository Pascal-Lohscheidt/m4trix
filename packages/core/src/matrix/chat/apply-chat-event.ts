import { isChildContext, toolCallOfContext } from '../agent-network/child-context.js';
import type { ModelAssistantMessage, ModelToolCall } from '../model/chat-model.js';
import type {
  ChatAssistantMessage,
  ChatFilePart,
  ChatMessage,
  ChatReasoningPart,
  ChatTextPart,
  ChatToolPart,
  ChatUserMessage,
} from './chat-message.js';
import {
  ANSWER_TOOL_NAME,
  CALL_TOOL_NAME,
  ChatEventName,
  RUN_QUEUED,
  RUN_RECOVERED,
  RunEndName,
} from './event-names.js';

// This file goes into browser bundles: it imports nothing that runs a network.

/** An event as it comes out of a stream. */
export type ChatEventLike = {
  readonly name: string;
  readonly payload?: unknown;
  readonly meta?: {
    readonly eventId?: string;
    readonly causationId?: string;
    readonly runId?: string;
    readonly contextId?: string;
    readonly parentRunId?: string;
    readonly sentAs?: string;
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
  readonly unread?: string;
};

/**
 * The messages one event later. Follow a run with it in the browser: start with `chatMessages` of
 * the stored conversation (or `[]`), and apply each event of the stream. The result is what
 * loading the page again would show, plus the text that is being written (`streaming`).
 *
 * Pure. Events that are not of a chat change nothing, and neither do those of the last turn that it
 * has applied already, so a stream may start with them. The end of a run takes back what never got
 * into the conversation, such as half an answer of a run that failed, and leaves its turn `failed`
 * or `cancelled` if it did not get to the end. Importing it brings none of the runtime into your
 * bundle.
 *
 * To show at once what the user does, apply the `UserMessage` or the `ApprovalDecided` yourself,
 * without `meta`, before the server has it. The events of its run then tell where it belongs, and a
 * stream that has it as well does not add it again. When somebody else has decided before, the
 * stream says so, and their decision is shown in place of that one.
 *
 * A message whose run has to wait for its turn (`m4trix:run.queued`) is marked with `isWaiting`, and
 * stays at the end of the chat until the run begins. If the run ends before that, it is taken away.
 *
 * A stream with `children: true` also has the events of the runs begun in the run. Those of
 * sub-agents go into the `messages` of their call (see `ChatToolPart`), also when they go on after
 * it. That is live only: loading the page again shows the same without them. Those of other
 * conversations change nothing.
 *
 * ```ts
 * for await (const event of events) setMessages((all) => applyChatEvent(all, event));
 * ```
 */
export function applyChatEvent(messages: Messages, event: ChatEventLike): Messages {
  if (isOfAnotherChat(messages, event.meta)) return inSubAgent(messages, event);
  if (event.name === RUN_QUEUED) return queued(messages, event);
  const { chat, line } = split(messages);
  if (line.length === 0) return inChat(messages, event);

  const isMessage = event.name === ChatEventName.userMessage;
  if (isMessage && event.meta?.runId === undefined) {
    const next = userWrote(messages, event);
    // Nobody is cut short by one that comes after those that wait.
    return next === messages ? messages : [...messages, ...next.slice(-1)];
  }
  // One that steers waits for a run of its own, but may be in that of another one then. On another
  // server it has another id.
  const sentAs = event.meta?.sentAs;
  const steering = isMessage && sentAs && line.find(({ runId }) => runId === sentAs);
  const own = steering ? (steering as ChatUserMessage) : startedBy(event.meta, messages);
  const isAnother = isMessage && own?.runId === undefined && !isShownAs(own, partsOf(event));
  if (!own || isAnother || !line.includes(own)) {
    const next = inChat(chat, event);
    return next === chat ? messages : [...next, ...line];
  }
  // Whatever its run says, it does not wait any more.
  const left = line.filter((message) => message !== own);
  const { isWaiting, ...begun } = own;
  if (isWaiting && runEnds.includes(event.name)) return withLine(chat, left);
  return withLine(inChat(isMessage ? chat : behind(chat, begun), event), left);
}

const runEnds: ReadonlyArray<string> = Object.values(RunEndName);

/** The run that a message was sent for, whichever has read it. */
export const sentFor = (message: ChatMessage): string | undefined =>
  message.role === 'user' ? (message.sentAs ?? message.runId) : undefined;

export const isWaiting = (message: ChatMessage): boolean =>
  message.role === 'user' && message.isWaiting === true;

/** The chat, and behind it the messages that wait, with what the user has written since. */
function split(messages: Messages): { readonly chat: Messages; readonly line: Messages } {
  const at = messages.findIndex(isWaiting);
  return at < 0
    ? { chat: messages, line: [] }
    : { chat: messages.slice(0, at), line: messages.slice(at) };
}

/** Where nobody waits any more, what the user has written since is part of the chat. */
const withLine = (chat: Messages, line: Messages): Messages =>
  line.some(isWaiting) ? [...chat, ...line] : line.reduce(behind, chat);

/** The message that started the run of `meta`: where none is known to have, the last one that may. */
function startedBy(meta: Meta, messages: Messages): ChatUserMessage | undefined {
  if (meta?.runId === undefined) return undefined;
  const runId = messages.some((message) => message.runId === meta.runId) ? meta.runId : undefined;
  return messages
    .filter((message) => message.role === 'user')
    .filter((message) => message.runId === runId)
    .pop();
}

/**
 * A run waits for its turn, and so does the message that it is about to answer. On the stream of a
 * chat the word of that has the `event` with it: this may be the first that the page hears of it.
 */
function queued(messages: Messages, { payload, meta }: ChatEventLike): Messages {
  const { event } = (payload ?? {}) as { readonly event?: ChatEventLike };
  // Without the run: that has not begun, so it has nothing in the chat yet.
  if (event && event.name !== ChatEventName.userMessage) return applied(messages, event);
  const { chat, line } = split(messages);
  const message = startedBy(meta, messages);
  if (event && meta?.causationId) {
    const id = meta.causationId;
    // The server that says so may not have heard yet that a run on another one has it.
    const isRead = (other: ChatMessage): boolean =>
      !isWaiting(other) && sentFor(other) === meta.runId;
    if (messages.some((other) => other.id === id || isRead(other))) return messages;
    const parts = partsOf(event);
    if (message?.runId !== meta.runId && !isShownAs(message, parts)) {
      return [...messages, { id, role: 'user', ...placeOf(meta), parts, isWaiting: true }];
    }
  }
  if (!message || message.isWaiting) return messages;
  const waiting = {
    ...message,
    // That of its event: whichever run has that in the end, it is this message.
    id: meta?.causationId ?? message.id,
    ...placeOf({ ...meta, ...placeOf(message) }),
    isWaiting: true as const,
  };
  if (line.includes(message)) {
    return messages.map((other) => (other === message ? waiting : other));
  }
  // One that was answered does not wait.
  if (chat[chat.length - 1] !== message) return messages;
  return [...withoutEnd(chat), ...line, waiting];
}

/** The chat without the message at its end, and what that seemed to cut short goes on. */
const withoutEnd = (messages: Messages): Messages =>
  changeReplies(messages.slice(0, -1), (reply) => {
    if (reply.status !== 'unfinished') return reply;
    const step = reply.parts[reply.parts.length - 1]?.messageId;
    const parts = reply.parts.map((part): Part => {
      if (part.type !== 'tool-call' || part.messageId !== step) return part;
      if (part.state === 'outcome-unknown') return { ...part, state: 'running' };
      if (part.state !== 'refused' || part.approved === false) return part;
      return { ...part, state: part.approved ? 'approved' : 'awaiting-approval' };
    });
    return { ...reply, parts, status: statusOf('running', parts) };
  });

/** What does not go on with what the user did last. A decision looks for its place itself. */
const NEWS: ReadonlyArray<string> = [
  ChatEventName.userMessage,
  ChatEventName.taskFinished,
  ChatEventName.approvalDecided,
];

/** One event later, where nobody waits. */
function inChat(messages: Messages, event: ChatEventLike): Messages {
  const current = NEWS.includes(event.name) ? messages : placed(messages, event.meta);
  const next = applied(current, event);
  return next === current ? messages : next;
}

/**
 * `messages` with the run of `meta` as the one that works on what the user did last, where that is
 * not known yet.
 */
function placed(messages: Messages, meta: Meta): Messages {
  // An earlier run may still have something to say.
  if (!meta?.runId || messages.some(({ runId }) => runId === meta.runId)) return messages;
  const from = lastOfUser(messages);
  return messages.map((message, at) =>
    at < from || message.runId
      ? message
      : { ...message, ...placeOf({ ...meta, ...placeOf(message) }) },
  );
}

/**
 * Whether a run speaks that was begun in another one and has a conversation of its own. Where
 * nobody has spoken yet, whoever does begins the chat, unless its conversation belongs to one.
 */
function isOfAnotherChat(messages: Messages, meta: Meta): boolean {
  const isPart = meta?.parentRunId !== undefined;
  const isBelow = isChildContext(meta?.contextId ?? '');
  if (isPart === isBelow) return isPart;
  const own = messages.flatMap(({ contextId }) => contextId ?? []);
  // A detached run is no part of another one. Its conversation may be the one that is read.
  return (isBelow ? messages : own).length > 0 && own[own.length - 1] !== meta?.contextId;
}

/**
 * `messages` with an event of a sub-agent in the call it works for, which may be a call of another
 * sub-agent; as they were when there is no such call.
 */
function inSubAgent(messages: Messages, event: ChatEventLike): Messages {
  const { contextId = '', parentRunId } = event.meta as NonNullable<Meta>;
  const isDetached = parentRunId === undefined;
  const toolCallId = toolCallOfContext(contextId);
  if (toolCallId === undefined) return messages;
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at] as ChatMessage;
    if (message.role === 'user') continue;
    // Calls of two runs may have the same id.
    const mayBeCaller = isDetached || message.runId === undefined || message.runId === parentRunId;
    for (let index = message.parts.length - 1; index >= 0; index--) {
      const part = message.parts[index] as Part;
      if (part.type !== 'tool-call') continue;
      const before = part.messages ?? [];
      const isCaller = mayBeCaller && part.toolCallId === toolCallId;
      // The sub-agent was cut short with its call, unless it goes on without it.
      const isCutShort = part.state === 'failed' || part.state === 'outcome-unknown';
      if (isCaller && isCutShort && !isDetached) return messages;
      const after = isCaller ? inItsConversation(before, event) : inSubAgent(before, event);
      if (after === before) {
        if (isCaller) return messages;
        continue;
      }
      const parts = [...message.parts];
      parts[index] = withMessages(part, after);
      const next = [...messages];
      next[at] = { ...message, parts };
      return next;
    }
  }
  return messages;
}

/**
 * The `messages` of a call, which may have several sub-agents at work, with an event of one of them.
 * Those of each stay in one piece.
 */
function inItsConversation(messages: Messages, event: ChatEventLike): Messages {
  const isOwn = ({ contextId }: ChatMessage): boolean => contextId === event.meta?.contextId;
  const own = messages.filter(isOwn);
  const next = applied(own, event);
  if (next === own) return messages;
  const at = own.length === 0 ? messages.length : messages.findIndex(isOwn);
  return [...messages.slice(0, at), ...next, ...messages.slice(at + own.length)];
}

/** The call with what its sub-agents have said, if that is anything. */
function withMessages({ messages: _, ...call }: ChatToolPart, messages: Messages): ChatToolPart {
  return messages.length === 0 ? call : { ...call, messages };
}

function applied(messages: Messages, event: ChatEventLike): Messages {
  const payload = event.payload as never;
  switch (event.name) {
    case ChatEventName.userMessage:
      return userWrote(messages, event);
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
    case ChatEventName.taskFinished:
      return taskFinished(messages, payload);
    case ChatEventName.approvalRequested:
      return approvalRequested(messages, payload);
    case ChatEventName.approvalDecided:
      return approvalDecided(messages, payload, event.meta);
    case RUN_RECOVERED:
      // Another process goes on with the run, and has the model say that anew.
      return withoutStreamed(messages, (_, { runId }) => runId === event.meta?.runId);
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

/** The same for one that the run of `meta` speaks in. */
const spokenIn = (entry: Meta, meta: Meta): Pick<ChatMessage, 'runId' | 'contextId'> => ({
  ...placeOf({ ...meta, ...placeOf(entry) }),
  ...placeOf({ runId: meta?.runId }),
});

function userWrote(messages: Messages, event: ChatEventLike): Messages {
  const { meta } = event;
  const known = meta?.eventId ?? meta?.runId;
  if (messages.some(({ id }) => id === known)) return messages;
  const parts = partsOf(event);
  const id = known ?? newId(messages);
  const sentAs = meta?.sentAs;
  const message: ChatMessage = {
    id,
    role: 'user',
    ...placeOf(meta),
    ...(sentAs && { sentAs }),
    parts,
  };
  const last = messages[messages.length - 1];
  // The page showed it before the server had it.
  const isKnown = last?.runId === undefined && meta?.runId !== undefined && isShownAs(last, parts);
  return isKnown ? replaceLast(messages, message) : behind(messages, message);
}

/** What the user wrote, as it is shown. */
function partsOf({ payload }: ChatEventLike): ChatUserMessage['parts'] {
  const { text, files = [] } = payload as {
    readonly text: string;
    readonly files?: ReadonlyArray<Omit<ChatFilePart, 'type'>>;
  };
  return [
    ...(text === '' ? [] : [{ type: 'text' as const, text }]),
    ...files.map((file) => ({ type: 'file' as const, ...file })),
  ];
}

/** Whether `parts` say the same as the message. What the server says of the files may differ. */
const isShownAs = (message: ChatMessage | undefined, parts: ChatUserMessage['parts']): boolean =>
  message?.role === 'user' &&
  message.parts.length === parts.length &&
  message.parts.every((part, at) => {
    const other = parts[at];
    return part.type === 'file'
      ? other?.type === 'file'
      : other?.type === 'text' && other.text === part.text;
  });

/**
 * The messages with one of the user behind them. The turn before it is over with that, unless its run
 * has the message: then that goes on, with the calls that run and what it is writing.
 */
function behind(messages: Messages, message: ChatMessage): Messages {
  const isReader = ({ runId }: ChatMessage): boolean => !!runId && runId === message.runId;
  const settled = messages.some(isReader) ? messages : withoutStreamed(messages);
  const before = changeReplies(settled, (reply) => {
    const isRead = isReader(reply);
    // One of which nothing is there yet that lasts may still have none in the end.
    if (isRead && reply.parts.every(isStreaming)) return reply;
    const next = isRead && reply.status === 'running' ? 'done' : 'unfinished';
    const status = isOver(reply.status) ? reply.status : next;
    return { ...reply, parts: closed(reply.parts, isRead), status };
  });
  return [...before, message];
}

/** Where the user wrote last. */
const lastOfUser = (messages: Messages): number =>
  messages.map(({ role }) => role).lastIndexOf('user');

/** What the agent has said since: an entry for each run that spoke. */
const repliesIn = (messages: Messages): ChatAssistantMessage[] =>
  messages.slice(lastOfUser(messages) + 1) as ChatAssistantMessage[];

/** `messages` with `change` applied to what the agent has said since the user wrote last. */
function changeReplies(
  messages: Messages,
  change: (reply: ChatAssistantMessage) => ChatAssistantMessage,
): Messages {
  const from = lastOfUser(messages);
  return messages.map((message, at) =>
    at > from ? change(message as ChatAssistantMessage) : message,
  );
}

/** For a message that has none yet. Entries come and go, so their number may be taken. */
function newId(messages: Messages): string {
  let number = messages.length + 1;
  while (messages.some(({ id }) => id === `message-${number}`)) number += 1;
  return `message-${number}`;
}

function streamed(
  messages: Messages,
  type: 'text' | 'reasoning',
  { messageId, text }: Delta,
  meta: Meta,
): Messages {
  if (text === '' || entryWith(messages, messageId)) return messages;
  // The user may have written since it began.
  const begun = messages.find(({ parts }) =>
    parts.some((it) => (it as Part).messageId === messageId),
  );
  const reply = (begun as ChatAssistantMessage | undefined) ?? replyIn(messages, meta);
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
  const { messageId, message, output, stopped, unread } = answer;
  const shown = entryWith(messages, messageId);
  const ending = stopped === undefined ? {} : { stopped };
  if (shown) {
    // A step was the answer after all, when what it waited for did not come.
    if (!isEnd || shown.status !== 'running') return messages;
    return messages.map((it) => (it === shown ? { ...shown, status: 'done', ...ending } : it));
  }
  // Nobody can tell whether it was here before, so it must not say anything about the turn.
  if (!isEnd && isSilent(message)) {
    return withoutStreamed(messages, (part) => part.messageId === messageId);
  }
  const said = shownParts(messageId, message, isEnd);
  const settled = withoutStreamed(messages);
  // The model had not read this message, or any after it: as if they had come later.
  const at = settled.findIndex(({ id }) => id === unread);
  const later = settled.slice(at);
  if (at >= 0 && later.every(({ role }) => role === 'user')) {
    const before = { ...answer, unread: undefined };
    return later.reduce(behind, answered(settled.slice(0, at), before, meta, isEnd));
  }
  const reply = replyIn(settled, meta);
  return withReply(settled, {
    id: reply.id,
    role: 'assistant',
    ...spokenIn(reply, meta),
    status: isEnd ? (stopped === 'cancelled' ? 'cancelled' : 'done') : 'running',
    // A step that broke off is followed by another try.
    ...(isEnd ? ending : {}),
    ...(output === undefined ? {} : { output }),
    parts: [...closed(reply.parts), ...said],
  });
}

/** Whether a page has nothing to show of a step of the model. */
export const isSilent = (message: ModelAssistantMessage): boolean =>
  shownParts('', message, false).length === 0;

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
export function shownCall({
  toolName,
  input,
  invalidInput,
}: ModelToolCall): Pick<ChatToolPart, 'toolName' | 'input'> {
  const inner = toolName === CALL_TOOL_NAME ? (input as Record<string, unknown> | null) : undefined;
  if (typeof inner?.name === 'string') return { toolName: inner.name, input: inner.input ?? {} };
  return { toolName, input: invalidInput ?? input ?? {} };
}

type Result = Pick<ChatToolPart, 'toolCallId' | 'output' | 'content'> & {
  readonly isError?: boolean;
};

function toolFinished(
  messages: Messages,
  result: Result & {
    readonly refused?: boolean;
    readonly outcomeUnknown?: boolean;
    readonly background?: boolean;
  },
): Messages {
  return changeCall(messages, result.toolCallId, (call) => {
    if (call.state === 'done' || call.state === 'failed' || wasNeverDecided(call)) return call;
    if (result.refused) return call.state === 'refused' ? call : { ...call, state: 'refused' };
    if (result.outcomeUnknown) return cutShort(call, 'outcome-unknown');
    if (result.background) return { ...call, state: 'done', background: 'running' };
    const { output, content, isError } = result;
    const finished = { ...call, output, ...(content && { content }) };
    return isError ? cutShort(finished, 'failed') : { ...finished, state: 'done' };
  });
}

/** What came of a task. That the call has begun it may be news, if its turn was stopped right then. */
const taskFinished = (messages: Messages, { toolCallId, output, isError }: Result): Messages =>
  changeCall(toolFinished(messages, { toolCallId, background: true }), toolCallId, (call) =>
    call.background === 'running'
      ? { ...call, background: isError ? 'failed' : 'done', output }
      : call,
  );

function approvalRequested(
  messages: Messages,
  { calls }: { calls: ReadonlyArray<Omit<ChatToolPart, 'type' | 'messageId' | 'state'>> },
): Messages {
  // What the user has written since is there in place of a decision.
  const isOpen = (id: string): boolean =>
    repliesIn(messages).some(({ parts }) =>
      parts.some((part) => part.type === 'tool-call' && part.toolCallId === id),
    );
  return calls.reduce(
    (current, { toolCallId, toolName, input, reason }) =>
      changeCall(current, toolCallId, (call) =>
        call.state === 'running' && call.approved === undefined && isOpen(toolCallId)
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
  const decided = (call: ChatToolPart, { runId }: ChatMessage): ChatToolPart => {
    const { reason: before, ...asked } = call;
    // The page showed it before the server had it, so its entry has no run yet.
    const isGuess = call.approved !== undefined && !runId && meta?.runId !== undefined;
    const isRight = call.approved === approved && (approved || before === reason);
    if (call.state !== 'awaiting-approval' && (!isGuess || isRight)) return call;
    const why = !approved ? reason : call.approved === false ? undefined : before;
    return {
      ...asked,
      state: approved ? 'running' : 'refused',
      approved,
      ...(why === undefined ? {} : { reason: why }),
    };
  };
  // The turn goes on in the run of the decision, unless that has an entry of its own already: one
  // that lasts. Its first event tells which one, if this does not.
  const isAtWork = repliesIn(messages).some(
    ({ runId, parts }) => runId && runId === meta?.runId && !parts.every(isStreaming),
  );
  return changeCall(messages, toolCallId, decided, ({ runId, ...entry }) => ({
    ...entry,
    ...placeOf(isAtWork ? { ...meta, runId } : meta),
  }));
}

/**
 * What a run leaves behind that did not get to the end of its turn. Any other run may end like this
 * without a word about the turn: one that was over, or one that waits for the user.
 */
function cutOff(messages: Messages, status: 'failed' | 'cancelled', meta: Meta): Messages {
  const settled = withoutStreamed(messages);
  const reply = replyIn(settled, meta);
  const { runId } = settled.find(({ id }) => id === reply.id) ?? settled[settled.length - 1] ?? {};
  if (settled.length === 0 || runId !== meta?.runId || reply.status !== 'running') return settled;
  // Calls may still have run from before the user wrote again.
  const all = settled.map((message) =>
    message.role === 'assistant' && message.runId === runId && message.parts.some(isRunning)
      ? { ...message, parts: closed(message.parts) }
      : message,
  );
  return withReply(all, { ...reply, parts: closed(reply.parts), status });
}

/**
 * `messages` with `change` applied to the newest call with this id, and `changeEntry` to the entry
 * it is in; as they were without one.
 */
function changeCall(
  messages: Messages,
  toolCallId: string,
  change: (call: ChatToolPart, entry: ChatMessage) => ChatToolPart,
  changeEntry: (entry: ChatAssistantMessage) => ChatAssistantMessage = (entry) => entry,
): Messages {
  for (let at = messages.length - 1; at >= 0; at--) {
    const message = messages[at] as ChatMessage;
    if (message.role === 'user') continue;
    for (let index = message.parts.length - 1; index >= 0; index--) {
      const part = message.parts[index] as Part;
      if (part.type !== 'tool-call' || part.toolCallId !== toolCallId) continue;
      const changed = change(part, message);
      if (changed === part) return messages;
      const all = message.parts.map((other) => (other === part ? changed : other));
      const parts = withWaiting(all, part.messageId);
      const next = [...messages];
      const status = statusOf(message.status, parts);
      next[at] = { ...changeEntry(message), parts, status };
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

const isRunning = (part: Part): boolean => part.type === 'tool-call' && part.state === 'running';

const isStreaming = (part: Part): boolean => part.type !== 'tool-call' && part.streaming === true;

/** The entry with a message of the model, if that is there already as a whole. */
const entryWith = (messages: Messages, messageId: string): ChatAssistantMessage | undefined =>
  messages.find(
    (message): message is ChatAssistantMessage =>
      message.role === 'assistant' &&
      message.parts.some((part) => part.messageId === messageId && !isStreaming(part)),
  );

/**
 * The parts once the conversation went on: calls without a result will not get one, but for those
 * that run when their run goes on.
 */
function closed(parts: ReadonlyArray<Part>, goesOn = false): ReadonlyArray<Part> {
  return parts.map((part) => {
    if (part.type !== 'tool-call') return part;
    // An approved one waited for the others, so it did not run either.
    if (part.state === 'awaiting-approval' || part.state === 'approved') {
      return { ...part, state: 'refused' };
    }
    return part.state === 'running' && !goesOn ? cutShort(part, 'outcome-unknown') : part;
  });
}

/** A call that nothing came of, and with it the sub-agents whose own ends the stream may not have. */
function cutShort(call: ChatToolPart, state: 'failed' | 'outcome-unknown'): ChatToolPart {
  const status: ChatAssistantMessage['status'] = state === 'failed' ? state : 'unfinished';
  const messages = (call.messages ?? [])
    .flatMap((message) => withoutStreamed([message]))
    .map((message) =>
      message.role === 'user' || isOver(message.status)
        ? message
        : { ...message, parts: closed(message.parts), status },
    );
  return withMessages({ ...call, state }, messages);
}

/**
 * The entry that the run of `meta` speaks in: the one it has since the user wrote last, or one that
 * begins now. A run that nobody wrote anything for has one of its own.
 */
function replyIn(messages: Messages, meta: Meta): ChatAssistantMessage {
  const own = repliesIn(messages)
    .filter(({ runId }) => !runId || !meta?.runId || runId === meta.runId)
    .pop();
  if (own) return own;
  const last = messages[messages.length - 1];
  // The sub-agents of a call have their messages in one list.
  const { contextId = '' } = meta ?? {};
  const before = last?.id ?? (isChildContext(contextId) ? contextId : undefined);
  return {
    id: before === undefined ? 'reply' : `${before}:reply`,
    role: 'assistant',
    ...spokenIn(last, meta),
    parts: [],
    status: 'running',
  };
}

const withReply = (messages: Messages, reply: ChatAssistantMessage): Messages =>
  messages.some(({ id }) => id === reply.id)
    ? messages.map((message) => (message.id === reply.id ? reply : message))
    : [...messages, reply];

const replaceLast = (messages: Messages, message: ChatMessage): Messages => [
  ...messages.slice(0, -1),
  message,
];

/** Without what is still being written, and without an entry that has nothing else. */
function withoutStreamed(
  messages: Messages,
  isMeant: (part: Part, message: ChatMessage) => boolean = () => true,
): Messages {
  const left = (message: ChatMessage): Part[] =>
    (message.parts as Part[]).filter((part) => !isStreaming(part) || !isMeant(part, message));
  if (messages.every((message) => left(message).length === message.parts.length)) return messages;
  return messages.flatMap((message): ChatMessage[] => {
    const parts = left(message);
    if (message.role === 'user' || parts.length === message.parts.length) return [message];
    return parts.length === 0 && message.status === 'running' ? [] : [{ ...message, parts }];
  });
}
