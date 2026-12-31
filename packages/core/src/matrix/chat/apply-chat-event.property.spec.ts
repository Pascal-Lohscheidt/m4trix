/**
 * One truth for a page: loading the conversation at any point and following the events from there
 * gives the messages that loading it again would. Random events in any order, told as an endpoint
 * tells them. Deterministic: fixed seeds of a fixed generator.
 */
import { describe, expect, test } from 'vitest';
import { childContextPrefix } from '../agent-network/child-context.js';
import { tellResult } from '../io/client-errors.js';
import { applyChatEvent } from './apply-chat-event.js';
import {
  call,
  conversationOf,
  historyOf,
  inChild,
  inRun,
  type StoredChatEvent,
  says,
  withoutSubAgents,
} from './chat-history.spec-helper.js';
import type { ChatMessage } from './chat-message.js';
import { chatMessages } from './chat-messages.js';
import { ApprovalDecided, AssistantStep, ToolFinished, UserMessage } from './events.js';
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
            (messages, event) => freeze(applyChatEvent(messages, tellResult(event))),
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
            (messages, event) => freeze(applyChatEvent(messages, tellResult(event))),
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

  test('show each of several sub-agents of a call as if it was the only one', () => {
    const calls = historyOf(
      inRun(
        'r1',
        UserMessage.make({ text: 'Hi' }),
        AssistantStep.make({ messageId: 'm', message: says('', call('a')) }),
      ),
    );
    const inCall = (messages: ReadonlyArray<ChatMessage>) => {
      const [part] = messages[1]?.parts ?? [];
      return (part?.type === 'tool-call' && part.messages) || [];
    };
    let mixed = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const random = generator(seed);
      const agents = ['c1', 'c2', 'c3'].map((runId, at) =>
        inChild(runId, 'r1/a', ...randomHistory(3 * seed + at, 15)),
      );
      const ends = [
        ToolFinished.make({
          toolCallId: 'a',
          toolName: 'refund',
          output: 1,
          isError: seed % 2 > 0,
        }),
        { name: 'm4trix:run.cancelled', payload: {} },
      ];
      const end = inRun('r1', ...ends.slice(seed % 3));
      const left = agents.map((events) => [...events]);
      const together: StoredChatEvent[] = [];
      while (left.some((events) => events.length > 0)) {
        together.push(...(left[Math.floor(random() * 3)]?.splice(0, 1 + random() * 2) ?? []));
      }
      const messages = inCall(follow([...calls, ...together, ...end]));

      expect(new Set(messages.map(({ id }) => id)).size).toBe(messages.length);
      const order = messages.map(({ contextId }) => contextId);
      // Each in one piece.
      expect(order.filter((id, at) => id !== order[at - 1])).toEqual([...new Set(order)]);
      for (const events of agents) {
        const own = messages.filter(({ contextId }) => contextId === events[0]?.meta.contextId);
        expect(own).toEqual(inCall(follow([...calls, ...events, ...end])));
        mixed += own.length > 0 && own.length < messages.length ? 1 : 0;
      }
    }
    expect(mixed).toBeGreaterThan(300);
  });

  test('end up the same on a page that shows at once what the user does', () => {
    const isOfUser = (name: string) => name === UserMessage.name || name === ApprovalDecided.name;
    /** All but the ids, and the place of an entry whose run has said nothing. */
    const comparable = (messages: ReadonlyArray<ChatMessage>, like: ReadonlyArray<ChatMessage>) =>
      messages.map(({ id: _, runId, contextId, ...message }, at) =>
        like[at]?.runId === undefined ? message : { ...message, runId, contextId },
      );
    const withoutWhy = (messages: unknown): string =>
      JSON.stringify(messages, (key, it) => (key === 'reason' && it === 'large' ? undefined : it));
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
      for (const [isInStream, isRight] of [
        [false, true],
        [true, true],
        [true, false],
      ] as const) {
        const page = events
          .flatMap((event) => {
            if (!isOfUser(event.name)) return [event];
            const { meta: _, ...shownAtOnce } = event;
            if (event.name === ApprovalDecided.name && !isRight) {
              // Somebody else was faster, and said something else.
              const { toolCallId, approved } = event.payload as typeof ApprovalDecided.payload.Type;
              return [ApprovalDecided.make({ toolCallId, approved: !approved }), event];
            }
            return isInStream ? [shownAtOnce, event] : [shownAtOnce];
          })
          .reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);
        placed += page.filter(({ runId }) => runId !== undefined).length;
        // A no takes away why the call was asked about, and the yes in its place does not know it.
        const [same, expected] = [page, all].map((it) =>
          isRight ? comparable(it, page) : JSON.parse(withoutWhy(comparable(it, page))),
        );
        if (JSON.stringify(same) !== JSON.stringify(expected)) {
          const which = { seed, isInStream, isRight };
          expect({ ...which, page: same }).toEqual({ ...which, page: expected });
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
