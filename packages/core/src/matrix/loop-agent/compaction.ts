import type { ConversationState } from '../chat/conversation.js';
import { ConversationSummarized } from '../chat/events.js';
import { renderMessages } from '../chat/model-messages.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { roomFor, shrink, withCappedOutputs } from './context-budget.js';
import type { LoopRun } from './loop-run.js';
import { callModel } from './model-call.js';
import { type Turn, turnOf } from './next-step.js';
import type { LoopConfig } from './options.js';
import { summaryOf, withNote } from './summary.js';

export type FittingConversation = {
  readonly conversation: ConversationState;
  /** Whether later requests start with it too. */
  readonly isKept: boolean;
};

/**
 * The conversation of a turn, small enough for a request with `fixed` (the system prompt and the
 * tools). What it takes away stays away: the fold is compacted, so the next requests start alike.
 * When no summary can be written, this one request does without the old part.
 */
export async function fitToBudget(
  config: LoopConfig,
  run: LoopRun,
  turn: Turn,
  summaryModel: ChatModel,
  fixed: unknown,
): Promise<FittingConversation> {
  const { contextTokens: budget } = config;
  const trigger = run.triggerEvent.meta;
  const capped = withCappedOutputs(turn.conversation, budget);
  const messages = renderMessages(capped, config);
  const isAsked = (_: unknown, index: number): boolean => turn.asked.includes(index);
  const asked = capped.segments.filter(isAsked).map(({ data }) => data);
  const room = roomFor(budget, fixed, messages, asked);
  const shrunk = room && shrink(turn, budget, room);
  if (!shrunk) return { conversation: capped, isKept: true };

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
  const conversation = smaller?.conversation ?? {
    summary: withNote(turn.conversation.summary),
    segments: shrunk.segments,
  };
  return { conversation: withCappedOutputs(conversation, budget), isKept: smaller !== undefined };
}
