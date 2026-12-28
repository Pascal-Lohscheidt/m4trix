import { isChildContext } from '../agent-network/child-context.js';
import { applyChatEvent, type ChatEventLike, isWaiting } from './apply-chat-event.js';
import type { ChatMessage } from './chat-message.js';
import { ChatEventName, RUN_QUEUED, RunEndName } from './event-names.js';

/** Of so many messages at the end, the older half (or a little less) is set aside. */
const LONG = 32;

/** The ids an event may name in its payload, whichever event it is. */
type Named = {
  readonly messageId?: string;
  readonly toolCallId?: string;
  readonly unread?: string;
  readonly calls?: ReadonlyArray<{ readonly toolCallId: string }>;
};

const isCutOff = (name: string): boolean =>
  name === RunEndName.failed || name === RunEndName.cancelled;

/**
 * The messages after all `events`: what `applyChatEvent` makes of them one after the other, in a
 * time that grows with their number, not with its square. For a whole chat on the server; in a page
 * `applyChatEvent` is all it takes.
 *
 * An event is about the end of a chat, almost always. So it is applied to the last few messages
 * only, unless it names something that is among the others.
 */
export function foldChatEvents(events: ReadonlyArray<ChatEventLike>): ReadonlyArray<ChatMessage> {
  let settled: ChatMessage[] = [];
  /**
   * What follows them, with all that wait. Begins with a message of the user that does not, unless
   * nothing is settled yet.
   */
  let recent: ReadonlyArray<ChatMessage> = [];
  /** All ids that the settled ones have. */
  const known = new Set<string>();
  const isKnown = (id: string | undefined): boolean => id !== undefined && known.has(id);
  const learn = ({ id, runId, parts }: ChatMessage): void => {
    const named = (parts as ReadonlyArray<Named>).flatMap((it) => [it.messageId, it.toolCallId]);
    for (const one of [id, runId, ...named]) if (one !== undefined) known.add(one);
  };

  const isRecentCall = (id: string | undefined): boolean =>
    recent.some(({ parts }) =>
      parts.some((part) => part.type === 'tool-call' && part.toolCallId === id),
    );

  /** Whether `applyChatEvent` would have to look at the settled messages, too. */
  const isAboutSettled = ({ name, payload, meta }: ChatEventLike): boolean => {
    const last = recent[recent.length - 1];
    // What it takes out of the chat may be all there is of it here.
    if (name === RUN_QUEUED && (payload || recent[1] === undefined || isWaiting(recent[1]))) {
      return true;
    }
    const { contextId = '' } = meta ?? {};
    const isPart = meta?.parentRunId !== undefined;
    const isBelow = isChildContext(contextId);
    // It may be of a sub-agent, that works for any call of the chat.
    if (isPart && isBelow) return true;
    if ((isPart || isBelow) && last?.contextId !== contextId) return true;
    if (name === ChatEventName.userMessage) {
      const id = meta?.eventId ?? meta?.runId;
      // Without an id it gets one by its place.
      return id === undefined || isKnown(id);
    }
    // One that has read several messages may leave calls behind when it is cut short.
    const mayBeEarlier = isCutOff(name) || recent.some(({ runId }) => runId === undefined);
    if (mayBeEarlier && isKnown(meta?.runId)) return true;
    const { messageId, toolCallId, unread, calls = [] } = (payload ?? {}) as Named;
    const callIds = [toolCallId, ...calls.map((call) => call.toolCallId)];
    // What the model says goes before the message that it has not read.
    if (unread !== undefined && (recent[0]?.id === unread || isKnown(unread))) return true;
    // The newest call with an id is meant, and models use them again.
    return isKnown(messageId) || callIds.some((id) => isKnown(id) && !isRecentCall(id));
  };

  for (const event of events) {
    if (settled.length > 0 && isAboutSettled(event)) {
      const { length } = settled;
      const before = new Set(settled);
      const all = applyChatEvent([...settled, ...recent], event);
      settled = all.slice(0, length);
      // A decision gives a message to another run, and a step may belong before one of the user.
      settled.filter((message) => !before.has(message)).forEach(learn);
      recent = all.slice(length);
      while (settled.length > 0 && (recent[0]?.role !== 'user' || isWaiting(recent[0]))) {
        recent = [settled.pop() as ChatMessage, ...recent];
      }
      continue;
    }
    recent = applyChatEvent(recent, event);
    if (recent.length < LONG) continue;
    const next = recent.findIndex(({ role }, at) => at >= LONG / 2 && role === 'user');
    const from = recent.slice(0, next + 1).some(isWaiting) ? 0 : Math.max(0, next);
    for (const message of recent.slice(0, from)) {
      settled.push(message);
      learn(message);
    }
    recent = recent.slice(from);
  }
  return [...settled, ...recent];
}
