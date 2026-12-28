import { idOf } from '../chat/conversation.js';
import { ApprovalDecided, UserMessage } from '../chat/events.js';
import type { LoopRun } from './loop-run.js';
import type { Turn } from './next-step.js';

/**
 * What comes for a loop agent while it is at work. An event may be in the conversation before the
 * agent takes it, when another agent has time for it: what counts is what a request was made of.
 */

/** Whether `turn`, as it was read, has the event. */
const isIn = (turn: Turn | undefined, id: string): boolean =>
  turn?.conversation.segments.some((segment) => segment.id === id) ?? false;

/** The ids of the messages the user wrote since `turn` was read, in their order. */
export const unreadIn = ({ inbox }: Pick<LoopRun, 'inbox'>, turn: Turn): string[] =>
  inbox
    .peek([UserMessage])
    .map(({ meta }) => idOf(meta))
    .filter((id) => !isIn(turn, id));

/**
 * Takes what has come for the agent: it is in the conversation from here on. Returns whether that is
 * news, so that `turn` has to be read again.
 */
export function takeNews({ inbox }: Pick<LoopRun, 'inbox'>, turn: Turn | undefined): boolean {
  const taken = inbox.take([UserMessage, ApprovalDecided] as never) as ReturnType<
    typeof inbox.peek
  >;
  return taken.some(({ name, meta }) => name !== UserMessage.name || !isIn(turn, idOf(meta)));
}
