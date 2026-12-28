/**
 * One truth for a page: loading the conversation at any point and following the events from there
 * gives the messages that loading it again would. Random events in any order. Deterministic:
 * fixed seeds of a fixed generator.
 */
import { describe, expect, test } from 'vitest';
import { childContextPrefix } from '../agent-network/child-context.js';
import { applyChatEvent } from './apply-chat-event.js';
import {
  conversationOf,
  historyOf,
  inRun,
  type StoredChatEvent,
  withoutSubAgents,
} from './chat-history.spec-helper.js';
import type { ChatMessage } from './chat-message.js';
import { chatMessages } from './chat-messages.js';
import { ApprovalDecided, UserMessage } from './events.js';
import { generator, randomHistory } from './random-history.spec-helper.js';

const freeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) freeze(inner);
  }
  return value;
};

const follow = (events: ReadonlyArray<StoredChatEvent>) =>
  events.reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);

describe('chatMessages and applyChatEvent', () => {
  test('give the same messages, wherever the page was loaded', () => {
    for (let seed = 1; seed <= 200; seed++) {
      // The end of the run takes back what was being written: a stored conversation has none of it.
      const events = historyOf(
        randomHistory(seed, 25),
        inRun('end', { name: 'm4trix:run.completed', payload: {} }),
      );
      const reloaded = chatMessages(conversationOf(events));
      for (let cut = 0; cut <= events.length; cut++) {
        const loaded = chatMessages(conversationOf(events.slice(0, cut)));
        const followed = events
          .slice(cut)
          .reduce<ReadonlyArray<ChatMessage>>(
            (messages, event) => freeze(applyChatEvent(messages, event)),
            freeze(loaded),
          );
        if (JSON.stringify(followed) !== JSON.stringify(reloaded)) {
          expect({ seed, cut, followed }).toEqual({ seed, cut, followed: reloaded });
        }
      }
    }
  });

  test('differ in the messages of sub-agents, which are live only, and in nothing else', () => {
    let shown = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const random = generator(seed);
      const events = historyOf(
        inRun('r1', UserMessage.make({ text: 'Hi' })),
        randomHistory(seed, 25),
        inRun('end', { name: 'm4trix:run.completed', payload: {} }),
      );
      // After each of them, runs that calls began speak in conversations of their own.
      const all = randomHistory(seed + 1_000, events.length).map((said, at) => {
        const { runId, contextId } = said.meta;
        const parentRunId = events[at]?.meta.runId;
        const meta = {
          ...said.meta,
          runId: `child-${runId}`,
          contextId: `${childContextPrefix(contextId)}${random() < 0.5 ? 'a' : 'b'}/1`,
          parentRunId,
        };
        return [events[at], { ...said, meta }] as StoredChatEvent[];
      });
      const reloaded = chatMessages(conversationOf(events));
      for (let cut = 0; cut <= events.length; cut++) {
        const followed = all
          .slice(cut)
          .flat()
          .reduce<ReadonlyArray<ChatMessage>>(
            (messages, event) => freeze(applyChatEvent(messages, event)),
            chatMessages(conversationOf(events.slice(0, cut))),
          );
        shown += JSON.stringify(followed).includes('"messages":[{') ? 1 : 0;
        const messages = withoutSubAgents(followed);
        if (JSON.stringify(messages) !== JSON.stringify(reloaded)) {
          expect({ seed, cut, messages }).toEqual({ seed, cut, messages: reloaded });
        }
      }
    }
    expect(shown).toBeGreaterThan(200);
  });

  test('end up the same on a page that shows at once what the user does', () => {
    const isOfUser = (name: string) => name === UserMessage.name || name === ApprovalDecided.name;
    /** All but the ids, and the place of an entry whose run has said nothing. */
    const comparable = (messages: ReadonlyArray<ChatMessage>, like: ReadonlyArray<ChatMessage>) =>
      messages.map(({ id: _, runId, contextId, ...message }, at) =>
        like[at]?.runId === undefined ? message : { ...message, runId, contextId },
      );
    let placed = 0;
    for (let seed = 1; seed <= 200; seed++) {
      // Each message begins a run, and so does each decision: one about a call that waits.
      let events: StoredChatEvent[] = [];
      let all: ReadonlyArray<ChatMessage> = [];
      for (const { name, payload } of randomHistory(seed, 40)) {
        const run = events.filter((event) => isOfUser(event.name)).length;
        const runId = `r${isOfUser(name) ? run + 1 : run}`;
        const longer = historyOf(events, inRun(runId, { name, payload }));
        const after = follow(longer);
        const isAboutNothing = JSON.stringify(after) === JSON.stringify(all);
        if (name === ApprovalDecided.name && isAboutNothing) continue;
        events = longer;
        all = after;
      }
      for (const isInStream of [false, true]) {
        const page = events
          .flatMap((event) => {
            if (!isOfUser(event.name)) return [event];
            const { meta: _, ...shownAtOnce } = event;
            return isInStream ? [shownAtOnce, event] : [shownAtOnce];
          })
          .reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);
        placed += page.filter(({ runId }) => runId !== undefined).length;
        const [same, expected] = [comparable(page, page), comparable(all, page)];
        if (JSON.stringify(same) !== JSON.stringify(expected)) {
          expect({ seed, isInStream, page: same }).toEqual({ seed, isInStream, page: expected });
        }
      }
    }
    expect(placed).toBeGreaterThan(1_000);
  });

  test('give JSON', () => {
    const messages = chatMessages(conversationOf(historyOf(randomHistory(7, 60))));

    expect(messages.length).toBeGreaterThan(3);
    expect(JSON.parse(JSON.stringify(messages))).toEqual(messages);
  });
});
