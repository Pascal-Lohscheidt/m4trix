import { approxTokenCount } from '../context/view.js';
import {
  type ConversationEntry,
  type ConversationState,
  toolCallsOf,
} from '../chat/conversation.js';
import type { RenderedMessage } from '../chat/model-messages.js';
import type { ModelMessage } from '../model/chat-model.js';
import { startOf, type Trigger } from './next-step.js';

type Segments = ConversationState['segments'];

/** What a file counts as. Providers go by the size of an image or by pages, not by bytes. */
const FILE_TOKENS = 1_600;

/** Tool outputs of the newest segments stay whole: the model is likely still using them. */
const RECENT_SEGMENTS = 3;
const SHORTENED_CHARACTERS = 400;
/** At most this long is the note that says what was cut. */
const NOTE_CHARACTERS = 100;

/**
 * How many tokens, by our estimate, the conversation may take in a request that is over `budget`;
 * `undefined` when the request fits. The conversation is `messages` and `summary`; `fixed` is the
 * rest: the system prompt and the tools.
 */
export function roomFor(
  budget: number,
  fixed: unknown,
  messages: ReadonlyArray<RenderedMessage>,
  summary?: string,
): number | undefined {
  const sizeOf = (some: ReadonlyArray<RenderedMessage>): number =>
    some.reduce((sum, { message }) => sum + messageTokens(message), 0);
  let counted = messages.length - 1;
  while (counted >= 0 && messages[counted]?.tokens === undefined) counted -= 1;

  const fixedTokens = approxTokenCount(fixed);
  const before = fixedTokens + approxTokenCount(summary) + sizeOf(messages.slice(0, counted + 1));
  const { tokens = before } = messages[counted] ?? {};
  // Texts that are not English take more tokens than we think. The provider told how many more.
  const scale = Math.max(1, tokens / before);
  const size = tokens + scale * sizeOf(messages.slice(counted + 1));
  return size <= budget ? undefined : Math.max(budget / scale - fixedTokens, budget / scale / 4);
}

function messageTokens(message: ModelMessage): number {
  if (message.role !== 'user' || typeof message.content === 'string') {
    return approxTokenCount(message);
  }
  const texts = message.content.filter((part) => part.type !== 'file');
  const files = message.content.length - texts.length;
  return approxTokenCount({ ...message, content: texts }) + files * FILE_TOKENS;
}

function entryTokens(entry: ConversationEntry): number {
  if (entry.kind !== 'user' || !entry.files) return approxTokenCount(entry);
  return approxTokenCount(entry.text) + entry.files.length * FILE_TOKENS;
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
    if (data.kind !== 'step') return segment;
    const limit = limitFor(toolCallsOf(data.message).length);
    const results = data.results.map(({ output, ...result }) => ({
      ...result,
      output: cutOutput(output, limit),
    }));
    const isCut = results.some(({ output }, index) => output !== data.results[index]?.output);
    return isCut ? { ...segment, data: { ...data, results } } : segment;
  });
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
 * How to get a conversation into `room` tokens. Old tool outputs are shortened first. When that
 * does not give enough room for some steps to come, the older half goes: better a lot at once
 * than a little on every step, because each time the prompt cache starts over. `undefined` when
 * there is nothing left to take away.
 */
export function shrink(
  state: ConversationState,
  options: { readonly budget: number; readonly room: number; readonly trigger: Trigger },
): Shrunk | undefined {
  const { budget, room, trigger } = options;
  const whole = withCappedOutputs(state, budget).segments;
  const old = Math.max(0, whole.length - RECENT_SEGMENTS);
  const shortened = [
    ...cutOutputs(whole.slice(0, old), () => SHORTENED_CHARACTERS),
    ...whole.slice(old),
  ];
  const costs = shortened.map(({ data }) => entryTokens(data));
  const total = costs.reduce((sum, cost) => sum + cost, approxTokenCount(state.summary));
  const isKept = total <= room * 0.75 ? () => true : newestHalf(shortened, costs, room, trigger);
  const segments = shortened.filter((_, index) => isKept(index)).map(withoutCount);
  const older = whole.filter((_, index) => !isKept(index));
  const isShorter =
    older.length > 0 || shortened.some((segment, index) => segment !== whole[index]);
  return isShorter ? { segments, older } : undefined;
}

/**
 * Which segments stay when the older ones are summarized: the newest one of this turn, what the user
 * asked for in it, and as many as fit into half of `room`. Only a message that takes more than that
 * goes too, once the turn has got further. What another run added since then stays: that run is
 * still at it.
 */
function newestHalf(
  segments: Segments,
  costs: ReadonlyArray<number>,
  room: number,
  trigger: Trigger,
): (index: number) => boolean {
  const cost = (index: number): number => costs[index] as number;
  const start = startOf(segments, trigger);
  const kept = new Set<number>();
  let newest = start;
  for (let index = start + 1; index < segments.length; index++) {
    if (segments[index]?.data.runId === trigger.runId) newest = index;
    else kept.add(index);
  }
  kept.add(newest);
  if (cost(start) <= room / 2) kept.add(start);

  let left = room / 2;
  for (const index of kept) left -= cost(index);
  for (let index = segments.length - 1; index >= 0; index--) {
    if (kept.has(index)) continue;
    left -= cost(index);
    if (left < 0) break;
    kept.add(index);
  }
  return (index) => kept.has(index);
}

/** What the provider counted was a request that nobody sends any more. */
function withoutCount(segment: Segments[number]): Segments[number] {
  const { data } = segment;
  if (data.kind === 'user' || data.tokens === undefined) return segment;
  const { tokens: _, ...uncounted } = data;
  return { ...segment, data: uncounted };
}
