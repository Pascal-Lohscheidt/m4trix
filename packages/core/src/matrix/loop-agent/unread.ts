import { isQuestion } from '../agent-network/agent-network-event.js';
import { idOf } from '../chat/conversation.js';
import { ApprovalDecided, UserMessage } from '../chat/events.js';
import type { LoopEvent, LoopRun } from './loop-run.js';
import type { ReadTurn } from './next-step.js';

/**
 * What comes for a loop agent while it is at work. An event may be in the conversation before the
 * agent takes it, when another agent has time for it: what counts is what a request was made of.
 *
 * A message goes into the turn that the agent is at. A question of another agent (`ask`) waits for a
 * turn of its own.
 */

type Inbox = Pick<LoopRun, 'inbox'>;

/** Whether `turn`, as it was read, has the event. */
const isIn = (turn: ReadTurn | undefined, id: string): boolean =>
  turn?.conversation.segments.some((segment) => segment.id === id) ?? false;

/** The messages that came since `turn` was read, in their order. */
const cameSince = ({ inbox }: Inbox, turn: ReadTurn): LoopEvent[] =>
  inbox.peek([UserMessage]).filter(({ meta }) => !isIn(turn, idOf(meta)));

/** The id of the first message that the model has not read. What it says now belongs before that. */
export function firstUnread(run: Inbox, turn: ReadTurn): string | undefined {
  const { runId } = turn.trigger;
  const waiting = turn.others.find(({ data }) => data.kind === 'user' && data.runId === runId);
  if (waiting) return waiting.id;
  const [first] = cameSince(run, turn);
  return first && idOf(first.meta);
}

/** Whether a message has come that `turn` goes on with. */
export const hasNews = (run: Inbox, turn: ReadTurn): boolean =>
  cameSince(run, turn).some(({ meta }) => !isQuestion(meta));

/**
 * Takes the messages that came while a summary was written, once the model has read them all: they
 * are no events for the next turn.
 */
export const takeRead = ({ inbox }: Inbox): void => void inbox.take([UserMessage] as never);

/**
 * Takes what has come for the turn: it is in the conversation from here on. Returns whether that is
 * news, so that `turn` has to be read again. A turn that tells what came of a task leaves decisions
 * to the next one: they are about calls from before it.
 */
export function takeNews({ inbox }: Inbox, turn: ReadTurn | undefined): boolean {
  const isOfTask = turn?.trigger.task !== undefined;
  const names = isOfTask ? [UserMessage] : [UserMessage, ApprovalDecided];
  const taken = inbox.take(names as never) as LoopEvent[];
  return taken.some(({ name, meta }) => name !== UserMessage.name || !isIn(turn, idOf(meta)));
}
