import type {
  ModelAssistantMessage,
  ModelMessage,
  ModelText,
  ModelToolCall,
  ModelToolResult,
  ModelUserMessage,
} from '../model/chat-model.js';
import { withoutReasoning } from '../model/reasoning.js';
import { appNote, userText } from './app-notes.js';
import { shownCall } from './apply-chat-event.js';
import {
  type ConversationEntry,
  type ConversationState,
  INTERRUPTED,
  isSaid,
  type SaidEntry,
  type StoredToolCall,
  toolCallsOf,
} from './conversation.js';
import { isEmpty, noteFor, shownContent, withoutRefused } from './left-out.js';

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

/** What the model gets for a call that the user never decided about. */
export const NOT_APPROVED =
  'This call was not run: it needed the approval of the user, who wrote a new message instead.';
const CUT_OFF = appNote(
  'Your answer before this was cut off: it was stopped before you had finished, so the user has no ' +
    'more of it than you see.',
);
const START = '(The conversation so far.)';
const SUMMARY = appNote('What was said before this, in a summary:');

/** How much of the task a note repeats, so that the model knows which one it is about. */
const TASK_CHARACTERS = 200;

/**
 * The conversation as the messages of a model request. Whatever happened in it, every provider
 * accepts them: each tool call has one result, right after its step. A call that never got one
 * (the run was stopped, or failed) has an error result that says so. The summary of a compacted
 * conversation comes first, as a message of its own. After an answer that was stopped in the middle
 * (`stopped: 'cancelled'`), the next message of the user begins with a note about that. What came of
 * a task in the background is a note, too. Each note is a text of its own that says that it is from
 * the app. What a user wrote in the same words is quoted.
 *
 * Left out is what a provider would refuse all of it for: a file whose URL is not allowed, or that
 * two turns in a row failed on, whether a user or a tool has brought it; what an answer says was
 * `leftOut` before it; and a turn that the model declined to answer (`stopped: 'content-filter'`), of
 * which a note remains.
 *
 * They end with an assistant message when the conversation does; add what the user says next.
 */
export function modelMessages(
  conversation: ConversationState,
  options: ModelMessagesOptions = {},
): ModelMessage[] {
  return renderMessages(conversation, options).map(({ message }) => message);
}

/** `modelMessages`, with the counts of the provider. */
export function renderMessages(
  conversation: ConversationState,
  { allowFileUrl = () => false }: ModelMessagesOptions = {},
): RenderedMessage[] {
  const { summary, segments } = withoutRefused(conversation);
  const rendered: RenderedMessage[] = [];
  const entries = segments.map(({ data }) => data);
  const callIds = new Set<string>();
  /** Those so far, by the ids they are stored with. */
  const calls = new Map<string, StoredToolCall>();
  if (summary) {
    add(rendered, { message: { role: 'user', content: [textPart(`${SUMMARY}\n\n${summary}`)] } });
  }

  entries.forEach((entry, index) => {
    if (!isSaid(entry)) {
      const failed = failedTwice(entries, index);
      const isSent = (url: string) => !failed && (isInline(url) || allowFileUrl(url));
      const note = wasStopped(entries[index - 1]) ? [textPart(CUT_OFF)] : [];
      const parts =
        entry.kind === 'user' ? userParts(entry, isSent) : [textPart(noteOf(entry, calls))];
      add(rendered, { message: { role: 'user', content: [...note, ...parts] } });
      return;
    }
    for (const call of toolCallsOf(entry.message)) calls.set(call.toolCallId, call);
    const message = sendableAnswer(entry, callIds);
    if (message) {
      add(rendered, { message, ...(entry.tokens === undefined ? {} : { tokens: entry.tokens }) });
      const results = resultsOf(entry, message, !failedTwice(entries, index));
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
 * Whether two later turns in a row began without any answer since this entry. Then its files may be
 * what the model fails on, and would be in every request to come.
 */
function failedTwice(entries: ReadonlyArray<ConversationEntry>, index: number): boolean {
  const runs = new Set([(entries[index] as ConversationEntry).runId]);
  for (const entry of entries.slice(index + 1)) {
    if (isSaid(entry)) break;
    if (entry.kind === 'user') runs.add(entry.runId);
  }
  return runs.size > 2;
}

/** Whether it is an answer that the user stopped, with some text. */
const wasStopped = (entry: ConversationEntry | undefined): boolean =>
  entry?.kind === 'answer' && entry.stopped === 'cancelled' && entry.text.trim() !== '';

function userParts(
  { text, files = [], isNote }: Extract<ConversationEntry, { kind: 'user' }>,
  isSent: (url: string) => boolean,
): UserPart[] {
  const parts = files.map((file): UserPart => {
    return isSent(file.data) ? { type: 'file', ...file } : textPart(userText(noteFor(file)));
  });
  if (text.trim() !== '') parts.unshift(textPart(isNote ? text : userText(text)));
  return parts.length > 0 ? parts : [textPart('(empty message)')];
}

type TaskEntry = Extract<ConversationEntry, { kind: 'task' }>;

/** What came of a task. As JSON, which is one line, nothing in it can end the note and go on. */
function noteOf(
  { toolCallId, toolName, output, isError }: TaskEntry,
  calls: ReadonlyMap<string, StoredToolCall>,
): string {
  const call = calls.get(toolCallId);
  const { input } = call ? shownCall(call) : { input: undefined };
  const { task = JSON.stringify(input) } = (input ?? {}) as { readonly task?: unknown };
  const text = String(task ?? '');
  const isLong = text.length > TASK_CHARACTERS;
  const about = {
    ...(call ? { task: isLong ? `${text.slice(0, TASK_CHARACTERS)}…` : text } : {}),
    [isError ? 'error' : 'result']: output,
  };
  const name = allowedName(toolName);
  return appNote(`A task that you gave to "${name}" is over. As JSON: ${JSON.stringify(about)}`);
}

/** The answer as every provider takes it back; `undefined` when nothing of it is left. */
function sendableAnswer(entry: SaidEntry, callIds: Set<string>): ModelAssistantMessage | undefined {
  const isCutOff =
    entry.kind === 'answer' && entry.stopped !== undefined && entry.stopped !== 'max-steps';
  // The signature of a thought comes last, so one that was cut off has none.
  const message: ModelAssistantMessage = isCutOff ? withoutReasoning(entry.message) : entry.message;
  if (isEmpty(message)) return undefined;
  if (typeof message.content === 'string') return message;
  const content = message.content
    .filter((part) => part.type !== 'text' || part.text.trim() !== '')
    .map((part) => (part.type === 'tool-call' ? sendableCall(part, callIds) : part));
  return { ...message, content };
}

/**
 * Ids and names are made of the characters all providers allow, whatever the model made up, and no
 * id is there twice; an input is an object.
 */
function sendableCall(
  { providerCallId, ...call }: StoredToolCall,
  callIds: Set<string>,
): ModelToolCall {
  const isObject =
    typeof call.input === 'object' && call.input !== null && !Array.isArray(call.input);
  return {
    ...call,
    toolCallId: uniqueCallId(providerCallId ?? call.toolCallId, callIds),
    toolName: allowedName(call.toolName),
    ...(isObject || call.invalidInput !== undefined ? {} : { input: {} }),
  };
}

const allowedName = (name: string): string =>
  name
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^[^a-zA-Z_]|^$/, '_$&')
    .slice(0, 64);

/** `id`, or one made from it when a call before has it. Adds it to `taken`. */
function uniqueCallId(id: string, taken: Set<string>): string {
  const base = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56) || 'call';
  let unique = base;
  for (let n = 2; taken.has(unique); n++) unique = `${base}_${n}`;
  taken.add(unique);
  return unique;
}

/**
 * One result for each call of `sent`, which is the entry's message as it is sent. Files behind a URL
 * stay out: nobody has said yet whether they may go to the model.
 */
function resultsOf(
  entry: SaidEntry,
  sent: ModelAssistantMessage,
  hasFiles: boolean,
): ModelToolResult[] {
  const calls = toolCallsOf(entry.message);
  return toolCallsOf(sent).map(({ toolCallId, toolName }, index) => {
    const outcome = resultOf(entry, calls[index]?.toolCallId);
    const { output, isError } = outcome;
    const content = shownContent(outcome, (data) => hasFiles && isInline(data));
    return {
      type: 'tool-result',
      toolCallId,
      toolName,
      output,
      ...(content ? { content } : {}),
      ...(isError ? { isError } : {}),
    };
  });
}

type Outcome = Pick<
  Extract<SaidEntry, { kind: 'step' }>['results'][number],
  'output' | 'content' | 'isError'
>;

const failure = (output: string): Outcome => ({ output, isError: true });

function resultOf(entry: SaidEntry, toolCallId: string | undefined): Outcome {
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
