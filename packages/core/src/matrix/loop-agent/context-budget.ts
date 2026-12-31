import {
  type ConversationEntry,
  type ConversationState,
  isSaid,
  toolCallsOf,
} from '../chat/conversation.js';
import {
  filesIn,
  isFile,
  newestCalls,
  shownContent,
  withoutThoughts,
  withoutToolFiles,
} from '../chat/left-out.js';
import type { RenderedMessage } from '../chat/model-messages.js';
import { approxTokenCount } from '../context/view.js';
import type { ModelMessage, ModelToolContent } from '../model/chat-model.js';
import type { Turn } from './next-step.js';

type Segments = ConversationState['segments'];

/** What a file counts as until the provider says how much it takes: about what a picture does. */
const FILE_TOKENS = 1_600;

/** Tool outputs of the newest segments stay whole, files too: the model is likely still using them. */
const RECENT_SEGMENTS = 3;
const SHORTENED_CHARACTERS = 400;
/** At most this long is the note that says what was cut. */
const NOTE_CHARACTERS = 100;

/** What the conversation may take in a request, and what things take, as the provider counts. */
export type Room = {
  readonly tokens: number;
  /** How many tokens one by our estimate is: texts that are not English take more than we think. */
  readonly scale: number;
  readonly perFile: number;
};

/** A text in tokens by our estimate, and how many files come with it. */
type Size = { readonly text: number; readonly files: number };

const costOf = ({ text, files }: Size, { scale, perFile }: Omit<Room, 'tokens'>): number =>
  scale * text + perFile * files;

/**
 * The room for the conversation in a request that is over `budget`; `undefined` when the request
 * fits. The conversation is `messages`; `fixed` is the rest: the system prompt and the tools.
 * `asked` are the messages of the user that the turn is about. They go out whole, with a quarter of
 * the budget for what comes of them, so long ones make the budget larger.
 */
export function roomFor(
  budget: number,
  fixed: unknown,
  messages: ReadonlyArray<RenderedMessage>,
  asked: ReadonlyArray<ConversationEntry> = [],
): Room | undefined {
  let scale = 1;
  let perFile = FILE_TOKENS;
  /** By our estimate: all up to here, and what came since the provider counted. */
  const all = { text: approxTokenCount(fixed), files: 0 };
  const since = { ...all };
  let counted = 0;
  for (const { message, tokens } of messages) {
    const { text, files } = messageSize(message);
    for (const size of [all, since]) {
      size.text += text;
      size.files += files;
    }
    if (tokens === undefined) continue;
    if (all.files === 0) scale = Math.max(1, tokens / all.text);
    else perFile = Math.max(FILE_TOKENS, (tokens - scale * all.text) / all.files);
    counted = tokens;
    since.text = 0;
    since.files = 0;
  }
  const uncounted = { scale, perFile: FILE_TOKENS };
  const size = counted + costOf(since, uncounted);
  const needed = scale * approxTokenCount(fixed);
  // Their files are the newest ones. What older ones took says nothing about them.
  const asCounted = since.files > 0 ? uncounted : { scale, perFile };
  const long = asked.reduce((sum, entry) => sum + costOf(entrySize(entry), asCounted), 0);
  const limit = Math.max(budget, needed + long + budget / 4);
  return size <= limit ? undefined : { tokens: limit - needed, scale, perFile };
}

function messageSize(message: ModelMessage): Size {
  if (message.role === 'tool') {
    const files = message.content.flatMap(({ content = [] }) => content.filter(isFile)).length;
    return {
      text: approxTokenCount({ ...message, content: message.content.map(readOfResult) }),
      files,
    };
  }
  if (message.role !== 'user' || typeof message.content === 'string') {
    return { text: approxTokenCount(message), files: 0 };
  }
  const texts = message.content.filter((part) => part.type !== 'file');
  const files = message.content.length - texts.length;
  return { text: approxTokenCount({ ...message, content: texts }), files };
}

/** What the model reads of a result, but for files: the output, or what is there in place of it. */
function readOfResult<T extends { readonly output: unknown; readonly content?: ModelToolContent }>({
  output,
  content,
  ...result
}: T) {
  return { ...result, output: content ? content.filter((part) => !isFile(part)) : output };
}

const entrySize = (entry: ConversationEntry): Size => ({
  text: approxTokenCount(readOf(entry)),
  files: filesIn(entry),
});

/** What the model reads of an entry, but for files. In which run it was said is not in a request. */
function readOf(entry: ConversationEntry): unknown {
  if (entry.kind === 'user') return entry.text;
  if (entry.kind === 'task') return [entry.toolName, entry.output];
  if (entry.kind === 'answer') return entry.message;
  const results = entry.results.map((result) => {
    const content = shownContent(result);
    return readOfResult({ ...result, content });
  });
  return [entry.message, results, entry.followUp];
}

/**
 * The conversation with every tool output cut to a quarter of the budget, and all those of a step
 * together to half of it. Depends on nothing that changes later, so prompt caches stay valid.
 */
export function withCappedOutputs(state: ConversationState, budget: number): ConversationState {
  if (budget === Number.POSITIVE_INFINITY) return state;
  return {
    ...state,
    // About four characters are a token.
    segments: cutOutputs(state.segments, (calls) => Math.floor(Math.min(1, 2 / calls) * budget)),
  };
}

function cutOutputs(segments: Segments, limitFor: (calls: number) => number): Segments {
  return segments.map((segment) => {
    const { data } = segment;
    if (data.kind === 'task') {
      const output = cutOutput(data.output, limitFor(1));
      return output === data.output ? segment : { ...segment, data: { ...data, output } };
    }
    if (data.kind !== 'step') return segment;
    const limit = limitFor(toolCallsOf(data.message).length);
    const results = data.results.map((result) => cutResult(result, limit));
    const isCut = results.some((result, index) => result !== data.results[index]);
    return isCut ? { ...segment, data: { ...data, results } } : segment;
  });
}

type StepResult = Extract<ConversationEntry, { kind: 'step' }>['results'][number];

/** The same one when there is nothing to cut. Files are whole or not there at all. */
function cutResult(result: StepResult, limit: number): StepResult {
  const shown = shownContent(result);
  if (!shown) {
    const output = cutOutput(result.output, limit);
    return output === result.output ? result : { ...result, output };
  }
  const texts = shown.filter((part) => !isFile(part)).length;
  const content = shown.map((part) => {
    if (part.type === 'file') return part;
    const text = cutOutput(part.text, Math.floor(limit / texts)) as string;
    return text === part.text ? part : { ...part, text };
  });
  return content.some((part, index) => part !== shown[index]) ? { ...result, content } : result;
}

/** The first characters of a text. No half of an emoji at its end: not every store takes that. */
export const cutTo = (text: string, length: number): string =>
  text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');

function cutOutput(output: unknown, limit: number): unknown {
  const text = typeof output === 'string' ? output : (JSON.stringify(output) ?? '');
  // An output that was cut before has its note on top, and is not cut again for that.
  if (text.length <= limit + NOTE_CHARACTERS) return output;
  const note = `[The first ${limit} of ${text.length} characters. The rest was left out.]`;
  return `${cutTo(text, limit)}\n${note}`;
}

/** A conversation that takes less: `segments`, after a summary of `older` if there are any. */
export type Shrunk = { readonly segments: Segments; readonly older: Segments };

/**
 * How to get the conversation of a turn into `room`. Old tool outputs are shortened first, and a note
 * takes the place of each file in them. When that does not give enough room for some steps to come,
 * the older half goes: better a lot at once than a little on every step, because each time the prompt
 * cache starts over. `undefined` when there is nothing left to take away.
 */
export function shrink(
  { conversation, asked }: Pick<Turn, 'conversation' | 'asked'>,
  budget: number,
  room: Room,
): Shrunk | undefined {
  const whole = withCappedOutputs(conversation, budget).segments;
  const old = Math.max(0, whole.length - RECENT_SEGMENTS);
  const shortened = [
    ...cutOutputs(whole.slice(0, old), () => SHORTENED_CHARACTERS).map(withoutToolFiles),
    ...whole.slice(old),
  ];
  const costs = shortened.map(({ data }) => costOf(entrySize(data), room));
  const total = costs.reduce(
    (sum, cost) => sum + cost,
    room.scale * approxTokenCount(conversation.summary),
  );
  const isKept = total <= room.tokens * 0.75 ? () => true : newestHalf(costs, room.tokens, asked);
  const older = whole.filter((_, index) => !isKept(index));
  const cut = shortened.findIndex((segment, index) => segment !== whole[index]);
  if (older.length === 0 && cut < 0) return undefined;

  /** What comes after this one was thought, and counted, after something else. */
  const same = older.length > 0 ? -1 : cut;
  // The step before the turn may be one that another run is still at.
  const open = [newestCalls(whole), newestCalls(whole.slice(0, asked[0]))];
  const segments = shortened.flatMap((segment, index) => {
    if (!isKept(index)) return [];
    if (index <= same) return [segment];
    return [withoutCount(open.includes(index) ? segment : withoutThoughts(segment))];
  });
  return { segments, older };
}

/**
 * Which segments stay when the older ones are summarized: the messages that the turn is about,
 * whatever they take, the newest segment, and as many as fit into half of the room that is left.
 */
function newestHalf(
  costs: ReadonlyArray<number>,
  room: number,
  asked: ReadonlyArray<number>,
): (index: number) => boolean {
  const cost = (index: number): number => (asked.includes(index) ? 0 : (costs[index] ?? 0));
  const long = asked.reduce((sum, index) => sum + (costs[index] ?? 0), 0);
  let oldest = costs.length - 1;
  let left = (room - long) / 2 - cost(oldest);
  while (oldest > 0 && cost(oldest - 1) <= left) {
    oldest -= 1;
    left -= cost(oldest);
  }
  return (index) => asked.includes(index) || index >= oldest;
}

/** What the provider counted was a request that nobody sends any more. */
function withoutCount(segment: Segments[number]): Segments[number] {
  const { data } = segment;
  if (!isSaid(data) || data.tokens === undefined) return segment;
  const { tokens: _, ...uncounted } = data;
  return { ...segment, data: uncounted };
}
