import type {
  ModelAssistantMessage,
  ModelMessage,
  ModelText,
  ModelToolCall,
  ModelToolResult,
  ModelUserMessage,
} from '../model/chat-model.js';
import { type ConversationEntry, type ConversationState, toolCallsOf } from './conversation.js';
import { withoutReasoning } from './reasoning.js';

export type ModelMessagesOptions = {
  /**
   * Which files behind a URL go to the model. Default: none, because a user names them and your
   * server may be the one to fetch them (the AI SDK does when the provider cannot). Gets the URL
   * as the user sent it.
   */
  readonly allowFileUrl?: (url: string) => boolean;
};

/** A message of a request. `tokens`: what the provider counted up to this answer, with it. */
export type RenderedMessage = { readonly message: ModelMessage; readonly tokens?: number };

type UserPart = Exclude<ModelUserMessage['content'], string>[number];

const INTERRUPTED =
  'This call was interrupted before its result arrived. It may have taken effect: check before you ' +
  'call the tool again.';
const NOT_APPROVED =
  'This call was not run: it needed the approval of the user, who wrote a new message instead.';
const START = '(The conversation so far.)';

/**
 * The conversation as the messages of a model request. Whatever happened in it, every provider
 * accepts them: each tool call has one result, right after its step. A call that never got one
 * (the run was stopped, or failed) has an error result that says so. A file whose URL is not
 * allowed is left out, and so is one that two turns in a row failed on.
 *
 * They end with an assistant message when the conversation does; add what the user says next. The
 * summary of a compacted conversation is not among them: put `conversation.summary` into `system`.
 */
export function modelMessages(
  conversation: ConversationState,
  options: ModelMessagesOptions = {},
): ModelMessage[] {
  return renderMessages(conversation, options).map(({ message }) => message);
}

/** `modelMessages`, with the counts of the provider. */
export function renderMessages(
  { segments }: ConversationState,
  { allowFileUrl = () => false }: ModelMessagesOptions = {},
): RenderedMessage[] {
  const rendered: RenderedMessage[] = [];
  const entries = segments.map(({ data }) => data);
  const callIds = new Set<string>();

  entries.forEach((entry, index) => {
    if (entry.kind === 'user') {
      const failed = failedTwice(entries, index);
      const isSent = (url: string) => !failed && (isInline(url) || allowFileUrl(url));
      add(rendered, { message: { role: 'user', content: userParts(entry, isSent) } });
      return;
    }
    const message = sendableAnswer(entry, callIds);
    if (message) {
      add(rendered, { message, ...(entry.tokens === undefined ? {} : { tokens: entry.tokens }) });
      const results = resultsOf(entry, message);
      if (results.length > 0) rendered.push({ message: { role: 'tool', content: results } });
    }
    if (entry.kind === 'step' && entry.followUp !== undefined) {
      add(rendered, { message: { role: 'user', content: [textPart(entry.followUp)] } });
    }
  });

  if (rendered[0] && rendered[0].message.role !== 'user') {
    rendered.unshift({ message: { role: 'user', content: START } });
  }
  return rendered.map(({ message, ...rest }) => ({ message: withPlainText(message), ...rest }));
}

/** Adds a message, or joins it to the last one of the same role: some providers want turns. */
function add(rendered: RenderedMessage[], next: RenderedMessage): void {
  const last = rendered[rendered.length - 1];
  if (last?.message.role !== next.message.role) {
    rendered.push(next);
    return;
  }
  // Of two answers in a row, each was counted without the other.
  const content = [...partsOf(last.message), ...partsOf(next.message)];
  rendered[rendered.length - 1] = { message: { ...last.message, content } as ModelMessage };
}

const textPart = (text: string): ModelText => ({ type: 'text', text });

const partsOf = ({ content }: ModelMessage): ReadonlyArray<unknown> =>
  typeof content === 'string' ? [textPart(content)] : content;

/** A user message that is one text, as that text. */
function withPlainText(message: ModelMessage): ModelMessage {
  if (message.role !== 'user' || message.content.length !== 1) return message;
  const [only] = message.content;
  return typeof only === 'object' && only.type === 'text'
    ? { ...message, content: only.text }
    : message;
}

/** Base64 and `data:` URLs. Base64 has no colon, and no URL is without one. */
const isInline = (data: string): boolean => /^data:/i.test(data) || !data.includes(':');

/**
 * Whether two later turns in a row began without any answer since this message. Then its files may
 * be what the model fails on, and would be in every request to come.
 */
function failedTwice(entries: ReadonlyArray<ConversationEntry>, index: number): boolean {
  const runs = new Set<string>();
  for (const entry of entries.slice(index)) {
    if (entry.kind !== 'user') break;
    runs.add(entry.runId);
  }
  return runs.size > 2;
}

function userParts(
  { text, files = [] }: Extract<ConversationEntry, { kind: 'user' }>,
  isSent: (url: string) => boolean,
): UserPart[] {
  const parts = files.map((file): UserPart => {
    if (isSent(file.data)) return { type: 'file', ...file };
    return textPart(`(The file "${file.filename ?? file.mediaType}" was left out.)`);
  });
  if (text.trim() !== '') parts.unshift(textPart(text));
  return parts.length > 0 ? parts : [textPart('(empty message)')];
}

/** The answer as every provider takes it back; `undefined` when nothing of it is left. */
function sendableAnswer(
  entry: Exclude<ConversationEntry, { kind: 'user' }>,
  callIds: Set<string>,
): ModelAssistantMessage | undefined {
  const isCutOff =
    entry.kind === 'answer' && entry.stopped !== undefined && entry.stopped !== 'max-steps';
  // The signature of a thought comes last, so one that was cut off has none.
  const message: ModelAssistantMessage = isCutOff ? withoutReasoning(entry.message) : entry.message;
  if (typeof message.content === 'string') {
    return message.content.trim() === '' ? undefined : message;
  }
  const content = message.content
    .filter((part) => part.type !== 'text' || part.text.trim() !== '')
    .map((part) => (part.type === 'tool-call' ? sendableCall(part, callIds) : part));
  return content.some((part) => part.type !== 'reasoning') ? { ...message, content } : undefined;
}

/** Ids are unique and made of the characters all providers allow; an input is an object. */
function sendableCall(call: ModelToolCall, callIds: Set<string>): ModelToolCall {
  const isObject =
    typeof call.input === 'object' && call.input !== null && !Array.isArray(call.input);
  return {
    ...call,
    toolCallId: uniqueCallId(call.toolCallId, callIds),
    ...(isObject || call.invalidInput !== undefined ? {} : { input: {} }),
  };
}

/** `id`, or one made from it when a call before has it. Adds it to `taken`. */
export function uniqueCallId(id: string, taken: Set<string>): string {
  const base = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56) || 'call';
  let unique = base;
  for (let n = 2; taken.has(unique); n++) unique = `${base}_${n}`;
  taken.add(unique);
  return unique;
}

/** One result for each call of `sent`, which is the entry's message as it is sent. */
function resultsOf(
  entry: Exclude<ConversationEntry, { kind: 'user' }>,
  sent: ModelAssistantMessage,
): ModelToolResult[] {
  const ids = toolCallsOf(sent).map(({ toolCallId }) => toolCallId);
  return toolCallsOf(entry.message).map((call, index) => {
    const { output, isError } = resultOf(entry, call.toolCallId);
    return {
      type: 'tool-result',
      toolCallId: ids[index] as string,
      toolName: call.toolName,
      output,
      ...(isError ? { isError } : {}),
    };
  });
}

type Outcome = { readonly output: unknown; readonly isError?: boolean };

const failure = (output: string): Outcome => ({ output, isError: true });

function resultOf(
  entry: Exclude<ConversationEntry, { kind: 'user' }>,
  toolCallId: string,
): Outcome {
  if (entry.kind === 'answer') {
    return entry.output === undefined ? failure(INTERRUPTED) : { output: 'Received.' };
  }
  const result = entry.results.find((candidate) => candidate.toolCallId === toolCallId);
  if (result) return result;
  const approval = entry.approvals.find((candidate) => candidate.toolCallId === toolCallId);
  if (approval?.decision?.approved === false) return failure(refusal(approval.decision.reason));
  // Approved calls wait until all are decided.
  const isWaiting = entry.approvals.some(({ decision }) => decision === undefined);
  return failure(approval && isWaiting ? NOT_APPROVED : INTERRUPTED);
}

const refusal = (reason: string | undefined): string =>
  `This call was not run: the user refused it${reason ? `. Their reason: ${reason}` : '.'}`;
