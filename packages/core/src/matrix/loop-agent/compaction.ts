import type { ConversationState } from '../chat/conversation.js';
import { renderMessages } from '../chat/model-messages.js';
import type { ChatModel, ModelRequest } from '../model/chat-model.js';
import { roomFor, shrink, withCappedOutputs } from './context-budget.js';
import type { LoopRun } from './loop-run.js';
import { callModel } from './model-call.js';
import { type Turn, turnOf } from './next-step.js';
import type { LoopConfig } from './options.js';
import { summaryOf } from './summary.js';

const LEFT_OUT = '(What else was said was left out.)';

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
  whole: ConversationState,
  turn: Turn,
  summaryModel: ChatModel,
  fixed: unknown,
): Promise<FittingConversation> {
  const { contextTokens: budget } = config;
  const trigger = run.triggerEvent.meta;
  const capped = withCappedOutputs(turn.conversation, budget);
  const room = roomFor(budget, fixed, renderMessages(capped, config), capped.summary);
  if (room === undefined) return { conversation: capped, isKept: true };
  const options = { budget, room, trigger };
  const shrunk = shrink(whole, options);
  if (!shrunk) return { conversation: capped, isKept: true };

  const ask = async (request: ModelRequest): Promise<string> =>
    (await callModel(run, summaryModel, request)).text;
  let smaller: ConversationState;
  let isKept = true;
  try {
    smaller = await run.folds.modelConversation.compact(async (state) => {
      const { segments, older } = shrink(state, options) ?? { segments: state.segments, older: [] };
      const summary = await summaryOf(state.summary, older, budget, ask);
      return { segments, ...(summary === undefined ? {} : { summary }) };
    });
  } catch {
    run.signal.throwIfAborted();
    const summary = [whole.summary, LEFT_OUT].filter(Boolean).join('\n');
    smaller = { summary, segments: shrunk.segments };
    isKept = false;
  }
  // Something of the turn always stays.
  const { conversation } = turnOf(smaller, trigger) as Turn;
  return { conversation: withCappedOutputs(conversation, budget), isKept };
}
