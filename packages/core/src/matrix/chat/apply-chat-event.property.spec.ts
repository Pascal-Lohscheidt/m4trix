/**
 * One truth for a page: loading the conversation at any point and following the events from there
 * gives the messages that loading it again would. Random events in any order. Deterministic:
 * fixed seeds of a fixed generator.
 */
import { describe, expect, test } from 'vitest';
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
import { UserMessage } from './events.js';
import { generator, randomHistory } from './random-history.spec-helper.js';

const freeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) freeze(inner);
  }
  return value;
};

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
    for (let seed = 1; seed <= 100; seed++) {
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
          contextId: `${random() < 0.5 ? 'a' : 'b'}/${contextId}`,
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

  test('give JSON', () => {
    const messages = chatMessages(conversationOf(historyOf(randomHistory(7, 60))));

    expect(messages.length).toBeGreaterThan(3);
    expect(JSON.parse(JSON.stringify(messages))).toEqual(messages);
  });
});
