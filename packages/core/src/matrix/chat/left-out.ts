import type { ModelAssistantMessage, ModelFile, ModelToolContent } from '../model/chat-model.js';
import { withoutReasoning } from '../model/reasoning.js';
import { appNote } from './app-notes.js';
import {
  type ConversationEntry,
  type ConversationState,
  isSaid,
  lastIndex,
  type SaidEntry,
  toolCallsOf,
} from './conversation.js';
import { ANSWER_TOOL_NAME } from './event-names.js';

type Segments = ConversationState['segments'];
type Segment = Segments[number];
type UserEntry = Extract<ConversationEntry, { kind: 'user' }>;
type File = NonNullable<UserEntry['files']>[number];
type LeftOut = NonNullable<SaidEntry['leftOut']>;
type StepEntry = Extract<ConversationEntry, { kind: 'step' }>;
type ToolResult = StepEntry['results'][number];

/**
 * The conversation without what a provider would refuse all of it for: what an answer in it says was
 * left out before it, and what the model declined to answer. The stored conversation has it all, so
 * this is done again for every request.
 */
export function withoutRefused(state: ConversationState): ConversationState {
  let { segments } = state;
  const files = lastIndex(segments, (data) => isSaid(data) && data.leftOut === 'files');
  if (files >= 0) segments = leaveOut(segments, files, 'files');
  const any = lastIndex(segments, (data) => isSaid(data) && data.leftOut !== undefined);
  if (any > files) segments = leaveOut(segments, any, 'reasoning');
  for (const { data } of segments) {
    if (isDeclined(data)) segments = withoutTurnOf(segments, data);
  }
  return segments === state.segments ? state : { ...state, segments };
}

/**
 * What to try when a provider refuses the conversation: `state` without the files of earlier
 * messages and calls, and without what the model thought after them. `undefined` when there are none.
 */
export function withoutOlderFiles(state: ConversationState): ConversationState | undefined {
  const segments = leaveOut(state.segments, state.segments.length, 'files');
  const isLess = segments.some(
    ({ data }, index) => filesIn(data) < filesIn((state.segments[index] as Segment).data),
  );
  return isLess ? { ...state, segments } : undefined;
}

/**
 * The index of what the model said last, if there are calls in it; -1 for none. With their results
 * some models want back what they thought before them, whatever the user has written since.
 */
export function newestCalls(segments: Segments): number {
  const index = lastIndex(
    segments,
    (data) => isSaid(data) && data.stopped !== 'content-filter' && !isEmpty(data.message),
  );
  const data = segments[index]?.data;
  return data && isSaid(data) && toolCallsOf(data.message).length > 0 ? index : -1;
}

/** Whether there is nothing but thoughts in it. No request has such a message. */
export const isEmpty = ({ content }: ModelAssistantMessage): boolean =>
  typeof content === 'string'
    ? content.trim() === ''
    : content.every(
        (part) => part.type !== 'tool-call' && (part.type !== 'text' || part.text.trim() === ''),
      );

/**
 * `segments` without what the model thought before the one at `end`. With `files` also without the
 * files of all messages of users before it but the newest, which it is about, and without those that
 * tools returned for all calls but the newest. Then what it thought before its newest calls stays: a
 * model that does not take it back after that says so.
 */
function leaveOut(segments: Segments, end: number, what: LeftOut): Segments {
  const before = segments.slice(0, end);
  const newest = lastIndex(before, ({ kind }) => kind === 'user');
  const calls = what === 'files' ? newestCalls(segments) : -1;
  /** Those whose results the one at `end` is about. */
  const read = newestCalls(before);
  return segments.map((segment, index) => {
    if (index >= end || index === calls) return segment;
    if (segment.data.kind !== 'user') {
      const isShown = what !== 'files' || index === read;
      return withoutThoughts(isShown ? segment : withoutToolFiles(segment));
    }
    return what === 'files' && index < newest ? withoutFiles(segment, segment.data) : segment;
  });
}

/** A segment without what the model thought; the same one when there is nothing of it. */
export function withoutThoughts(segment: Segment): Segment {
  const { id, data } = segment;
  if (!isSaid(data)) return segment;
  const message = withoutReasoning(data.message);
  return message === data.message ? segment : { id, data: { ...data, message } };
}

/** What the model reads in place of a file. */
export const noteFor = ({ filename, mediaType }: Pick<File, 'filename' | 'mediaType'>): string =>
  `(The file "${filename ?? mediaType}" was left out.)`;

/**
 * What the model gets in place of the output of a call; `undefined` where it gets the output. With a
 * note for each file that is not there, or that is not `isSent`.
 */
export function shownContent(
  { content, isError }: Pick<ToolResult, 'content' | 'isError'>,
  isSent: (data: string) => boolean = () => true,
): ModelToolContent | undefined {
  if (!content || isError) return undefined;
  const shown = content.flatMap((part): ModelToolContent => {
    if (part.type === 'text') return part.text.trim() === '' ? [] : [part];
    const { size: _, data, ...file } = part;
    const isThere = data !== undefined && isSent(data);
    return [isThere ? { ...file, data } : { type: 'text', text: noteFor(file) }];
  });
  return shown.length > 0 ? shown : undefined;
}

export const isFile = (part: { readonly type: string }): part is ModelFile => part.type === 'file';

/** How many files the model gets with it. */
export const filesIn = (data: ConversationEntry): number => {
  if (data.kind === 'user') return data.files?.length ?? 0;
  if (data.kind !== 'step') return 0;
  return data.results.flatMap((result) => shownContent(result)?.filter(isFile) ?? []).length;
};

/** A segment with notes for the files that tools returned; the same one when there are none. */
export function withoutToolFiles(segment: Segment): Segment {
  const { id, data } = segment;
  if (data.kind !== 'step' || filesIn(data) === 0) return segment;
  const results = data.results.map((result) => {
    const content = shownContent(result, () => false);
    return content ? { ...result, content } : result;
  });
  return { id, data: { ...data, results } };
}

function withoutFiles(segment: Segment, { files = [], ...entry }: UserEntry): Segment {
  if (files.length === 0) return segment;
  const text = [entry.text, ...files.map(noteFor)].filter(Boolean).join('\n');
  return { id: segment.id, data: { ...entry, text } };
}

const isDeclined = (data: ConversationEntry): data is SaidEntry =>
  isSaid(data) && data.stopped === 'content-filter';

/**
 * A model that declined once declines everything that comes after, until the turn is gone. So a note
 * takes its place; what tools did stays done, and is in it. The answer stays too, with nothing in
 * it: its run is over.
 */
function withoutTurnOf(segments: Segments, answer: SaidEntry): Segments {
  const end = segments.findIndex(({ data }) => data === answer);
  const own = turnUpTo(segments, end);
  const [start = end] = own;
  const gone = new Set([...own, ...neverAnswered(segments, start)]);
  const called = own.flatMap((index) => {
    const data = segments[index]?.data;
    return data?.kind === 'step' ? data.results.map(({ toolName }) => toolName) : [];
  });
  const tools = [...new Set(called)].filter((name) => name !== ANSWER_TOOL_NAME);
  const isOfTask = segments[start]?.data.kind === 'task';
  const text = appNote(
    `${isOfTask ? 'A note about a task' : 'A message of the user'} and what came of it were left ` +
      'out here: the model declined to answer.' +
      `${tools.length > 0 ? ` These tools were called for it: ${tools.join(', ')}.` : ''}`,
  );
  return segments.flatMap(({ id, data }, index): Segments => {
    const { runId, contextId } = data;
    if (index === end) {
      const message = { role: 'assistant' as const, content: '' };
      const { number } = answer;
      return [{ id, data: { kind: 'answer', runId, contextId, number, message, text: '' } }];
    }
    if (index === start) {
      return [{ id, data: { kind: 'user', runId, contextId, text, isNote: true } }];
    }
    return gone.has(index) ? [] : [{ id, data }];
  });
}

/**
 * The messages before `start` that the model has not answered in any way: their runs failed or were
 * cancelled. It may have been one of them that it declined.
 */
function neverAnswered(segments: Segments, start: number): number[] {
  /** The runs that have said something after the segment that it is about. */
  const answered = new Set<string>();
  return segments.flatMap((_, at) => {
    const index = segments.length - 1 - at;
    const { data } = segments[index] as Segment;
    if (isSaid(data)) answered.add(data.runId);
    return data.kind !== 'user' || index >= start || answered.has(data.runId) ? [] : [index];
  });
}

/**
 * The indexes of the turn that goes up to `end`, without other runs. The first is the message of
 * the user that it is about, or the first of several in a row, unless a summary took that; or what
 * came of a task, if its run had given an answer before. What comes of a task later is a part of it
 * whoever has told it: the turn has gone on with that.
 */
export function turnUpTo(segments: Segments, end: number): number[] {
  const own = new Set(ofRunUpTo(segments, end));
  const [first = end] = own;
  return segments.flatMap(({ data }, index) => {
    const isTold = data.kind === 'task' && index > first && index < end;
    return own.has(index) || isTold ? [index] : [];
  });
}

function ofRunUpTo(segments: Segments, end: number): number[] {
  const runId = segments[end]?.data.runId;
  const ofRun = segments
    .slice(0, end + 1)
    .flatMap(({ data }, index) => (data.runId === runId ? [index] : []));
  const kindOf = (at: number) => segments[ofRun[at] ?? -1]?.data.kind;
  let start = ofRun.length - 1;
  // What follows an answer, without a message of the user, is about a task that is over since.
  while (start >= 0 && kindOf(start) !== 'user' && kindOf(start - 1) !== 'answer') start -= 1;
  while (kindOf(start - 1) === 'user') start -= 1;
  const own = ofRun.slice(Math.max(0, start));
  if (start >= 0) return own;
  // A decision started this run: it goes on with the turn of the step that was decided about. If
  // what came of a task is the first of it, that may have started it, too.
  const isSure = segments[own[0] ?? -1]?.data.kind !== 'task';
  const decided = lastIndex(
    segments.slice(0, own[0]),
    (data) =>
      data.kind === 'step' && (isSure ? data.decidedBy !== undefined : data.decidedIn === runId),
  );
  return decided < 0 ? own : [...ofRunUpTo(segments, decided), ...own];
}
