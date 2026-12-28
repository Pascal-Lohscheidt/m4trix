import { ConversationSummarized } from '../chat/events.js';
import { renderMessages } from '../chat/model-messages.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { roomFor, shrink, withCappedOutputs } from './context-budget.js';
import type { LoopRun } from './loop-run.js';
import { callModel } from './model-call.js';
import { type ReadTurn, type Turn, turnOf } from './next-step.js';
import type { LoopConfig } from './options.js';
import { summaryOf, withNote } from './summary.js';

export type FittingTurn = {
  /** With what has come while a summary was written: the model reads that, too. */
  readonly turn: ReadTurn;
  /** Whether later requests start with its conversation too. */
  readonly isKept: boolean;
};

/**
 * A turn, its conversation small enough for a request with `fixed` (the system prompt and the
 * tools). What it takes away stays away: the fold is compacted, so the next requests start alike.
 * When no summary can be written, this one request does without the old part.
 */
export async function fitToBudget(
  config: LoopConfig,
  run: LoopRun,
  turn: Turn,
  summaryModel: ChatModel,
  fixed: unknown,
): Promise<FittingTurn> {
  const { contextTokens: budget } = config;
  const { trigger } = turn;
  const capped = withCappedOutputs(turn.conversation, budget);
  const messages = renderMessages(capped, config);
  const isAsked = (_: unknown, index: number): boolean => turn.asked.includes(index);
  const asked = capped.segments.filter(isAsked).map(({ data }) => data);
  const room = roomFor(budget, fixed, messages, asked);
  const shrunk = room && shrink(turn, budget, room);
  if (!shrunk) return { turn: { ...turn, conversation: capped }, isKept: true };

  const ask = (request: ModelRequest) => callModel(run, summaryModel, request);
  let smaller: Turn | undefined;
  let hasNewSummary = false;
  try {
    const compacted = await run.conversation.compact(async (stored) => {
      // It is called again when another run was faster.
      hasNewSummary = false;
      const now = turnOf(stored, trigger);
      const less = now && shrink(now, budget, room);
      if (!less) return stored;
      const summary = await summaryOf(stored.summary, less.older, budget, ask);
      hasNewSummary = summary !== stored.summary;
      const kept = new Map([...less.segments, ...now.others].map((one) => [one.id, one]));
      const segments = stored.segments.flatMap(({ id }) => kept.get(id) ?? []);
      return { segments, ...(summary === undefined ? {} : { summary }) };
    });
    smaller = turnOf(compacted, trigger);
  } catch {
    run.signal.throwIfAborted();
  }
  if (smaller && hasNewSummary) run.emit(ConversationSummarized.make({}));
  const cut = { summary: withNote(turn.conversation.summary), segments: shrunk.segments };
  const read: ReadTurn = smaller ?? { ...turn, conversation: cut };
  const conversation = withCappedOutputs(read.conversation, budget);
  return { turn: { ...read, conversation }, isKept: smaller !== undefined };
}
