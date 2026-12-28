import { withoutReasoning } from '../model/reasoning.js';
import {
  type ConversationEntry,
  type ConversationState,
  isSaid,
  type SaidEntry,
} from './conversation.js';
import { ANSWER_TOOL_NAME } from './event-names.js';

type Segments = ConversationState['segments'];
type Segment = Segments[number];
type UserEntry = Extract<ConversationEntry, { kind: 'user' }>;
type File = NonNullable<UserEntry['files']>[number];
type LeftOut = NonNullable<SaidEntry['leftOut']>;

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
 * messages, and without what the model thought after them. `undefined` when there are none.
 */
export function withoutOlderFiles(state: ConversationState): ConversationState | undefined {
  const last = state.segments.length - 1;
  // With the results of a step some models want back what they thought before it.
  const isOpen = state.segments[last]?.data.kind === 'step';
  const segments = leaveOut(state.segments, isOpen ? last : last + 1, 'files');
  const isLess = segments.some(
    (segment, index) => segment.data.kind === 'user' && segment !== state.segments[index],
  );
  return isLess ? { ...state, segments } : undefined;
}

/**
 * `segments` without what the model thought before the one at `end`. With `files` also without the
 * files of all messages of users before it but the newest, which it is about.
 */
function leaveOut(segments: Segments, end: number, what: LeftOut): Segments {
  const newest = lastIndex(segments.slice(0, end), ({ kind }) => kind === 'user');
  return segments.map((segment, index) => {
    if (index >= end) return segment;
    if (segment.data.kind !== 'user') return withoutThoughts(segment);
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
export const noteFor = ({ filename, mediaType }: File): string =>
  `(The file "${filename ?? mediaType}" was left out.)`;

function withoutFiles(segment: Segment, { files = [], ...entry }: UserEntry): Segment {
  if (files.length === 0) return segment;
  const text = [entry.text, ...files.map(noteFor)].filter(Boolean).join('\n');
  return { id: segment.id, data: { ...entry, text } };
}

const isDeclined = (data: ConversationEntry): boolean =>
  isSaid(data) && data.stopped === 'content-filter';

/**
 * A model that declined once declines everything that comes after, until the turn is gone. So a note
 * takes its place; what tools did stays done, and is in it. The answer stays too, with nothing in
 * it: its run is over.
 */
function withoutTurnOf(segments: Segments, answer: ConversationEntry): Segments {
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
  const text =
    `(${isOfTask ? 'A note of the app about a task' : 'A message of the user'} and what came of it ` +
    'were left out here: the model declined to answer.' +
    `${tools.length > 0 ? ` These tools were called for it: ${tools.join(', ')}.` : ''})`;
  return segments.flatMap(({ id, data }, index): Segments => {
    const { runId, contextId } = data;
    if (index === end) {
      const message = { role: 'assistant' as const, content: '' };
      return [{ id, data: { kind: 'answer', runId, contextId, message, text: '' } }];
    }
    if (index === start) return [{ id, data: { kind: 'user', runId, contextId, text } }];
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

function lastIndex(segments: Segments, matches: (data: ConversationEntry) => boolean): number {
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index];
    if (segment && matches(segment.data)) return index;
  }
  return -1;
}
