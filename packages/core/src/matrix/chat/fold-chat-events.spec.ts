/** A whole chat at once is the same as one event after the other, only faster. */
import { describe, expect, test, vi } from 'vitest';
import { childContextPrefix } from '../agent-network/child-context.js';
import { applyChatEvent, type ChatEventLike } from './apply-chat-event.js';
import { call, historyOf, inChild, inDetached, inRun, says } from './chat-history.spec-helper.js';
import type { ChatMessage } from './chat-message.js';
import { RUN_QUEUED } from './event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  TextDelta,
  ToolFinished,
  UserMessage,
} from './events.js';
import { foldChatEvents } from './fold-chat-events.js';
import { generator, randomHistory } from './random-history.spec-helper.js';

/** The most messages that `applyChatEvent` was given: they are the work an event makes. */
const applied = vi.hoisted(() => ({ toMost: 0 }));
vi.mock('./apply-chat-event.js', async (original) => {
  const real = await original<typeof import('./apply-chat-event.js')>();
  const applyChatEvent: typeof real.applyChatEvent = (messages, event) => {
    applied.toMost = Math.max(applied.toMost, messages.length);
    return real.applyChatEvent(messages, event);
  };
  return { ...real, applyChatEvent };
});

const oneByOne = (events: ReadonlyArray<ChatEventLike>) =>
  events.reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);

/** A chat of so many turns, each with a call of a tool. */
const chatOf = (turns: number) =>
  historyOf(
    ...Array.from({ length: turns }, (_, at) =>
      inRun(
        `r${at}`,
        UserMessage.make({ text: `Question ${at}` }),
        AssistantStep.make({ messageId: `s${at}`, message: says('', call(`c${at}`)) }),
        ToolFinished.make({ toolCallId: `c${at}`, toolName: 'refund', output: 'ok' }),
        AssistantMessage.make({ messageId: `m${at}`, text: 'Done.', message: says('Done.') }),
      ),
    ),
  );

/** What happens in a chat of 60 turns after `events` that name something of its beginning. */
const lateIn60Turns = (...events: ChatEventLike[]) => {
  const all: ChatEventLike[] = [...chatOf(60), ...events];
  expect(foldChatEvents(all)).toEqual(oneByOne(all));
  return foldChatEvents(all);
};

describe('foldChatEvents', () => {
  test('gives what applyChatEvent gives, whatever happened', () => {
    let messages = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const random = generator(seed);
      const events = historyOf(randomHistory(seed, 400)).flatMap((event): ChatEventLike[] => {
        const { meta } = event;
        const dice = random();
        // Some come twice, some do not say where they belong, some are of runs begun in others.
        if (dice < 0.02) return [event, event];
        if (dice < 0.04) return [{ name: event.name, payload: event.payload }];
        if (dice < 0.06) return [{ ...event, meta: { runId: meta.runId } }];
        if (dice < 0.1) return [{ ...event, meta: { ...meta, parentRunId: 'r1' } }];
        if (dice < 0.14) {
          // Of a sub-agent, or of a run that has nothing to do with the chat.
          const call = random() < 0.5 ? 'a' : 'refund:0';
          // Up to three at work in one call.
          const agent = 'xyz'[Math.floor(random() * 3)];
          const called = `${childContextPrefix('chat')}${call}/${agent}`;
          const contextId = random() < 0.8 ? called : 'other';
          const parent = random() < 0.8 ? { parentRunId: `r${seed % 9}` } : {};
          return [{ ...event, meta: { ...meta, contextId, ...parent } }];
        }
        return [event];
      });
      const folded = foldChatEvents(events);
      const expected = oneByOne(events);
      messages += expected.length;
      if (JSON.stringify(folded) !== JSON.stringify(expected)) {
        expect({ seed, folded }).toEqual({ seed, folded: expected });
      }
    }
    expect(messages).toBeGreaterThan(150 * 50);
  });

  test('gives the same for turns that the user stopped, with or without half an answer', () => {
    const cancelled = { name: 'm4trix:run.cancelled', payload: { reason: 'requested' } };
    const half = says('Let me');
    const events = historyOf(
      ...Array.from({ length: 60 }, (_, at) => {
        const messageId = `m${at}`;
        const answer = AssistantMessage.make({
          messageId,
          text: 'Let me',
          message: half,
          stopped: 'cancelled',
        });
        return inRun(
          `r${at}`,
          UserMessage.make({ text: `Question ${at}` }),
          TextDelta.make({ messageId, text: 'Let me' }),
          ...(at % 2 === 0 ? [answer, cancelled] : [cancelled]),
        );
      }),
    );
    const messages = foldChatEvents(events);
    expect(messages).toEqual(oneByOne(events));
    const answers = messages.flatMap((message) => (message.role === 'assistant' ? [message] : []));
    expect(answers).toHaveLength(60);
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set(['cancelled']));
    expect(answers[0]).toMatchObject({ stopped: 'cancelled', parts: [{ text: 'Let me' }] });
    expect(answers[1]).toMatchObject({ parts: [] });
    expect(answers[1]).not.toHaveProperty('stopped');
  });

  test('gives the same when some have to wait, for a while or for good', () => {
    let waited = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const random = generator(seed);
      const runs: string[] = [];
      const history = historyOf(randomHistory(seed, 900));
      /** How likely it is that one that waits comes to its turn, in this chat. */
      const goesOn = [0.02, 0.1, 0.5][seed % 3] as number;
      const events = history.flatMap((event): ChatEventLike[] => {
        const { meta } = event;
        const queued = (runId: string | undefined) => ({
          name: RUN_QUEUED,
          payload: { position: 1 },
          meta: { runId, contextId: 'chat' },
        });
        const dice = random();
        if (event.name !== UserMessage.name) {
          // Of a run that goes on, or was over long ago.
          if (dice < 0.02) return [event, queued(runs[Math.floor(random() * runs.length)])];
          // The run of a message that waits, or that the page only knows of itself.
          if (dice < 0.02 + goesOn) {
            return [
              {
                ...event,
                meta: { ...meta, runId: runs[runs.length - 1 - Math.floor(random() * 3)] },
              },
            ];
          }
          return [event];
        }
        const runId = `u${meta.eventId}`;
        runs.push(runId);
        const message = { ...event, meta: { ...meta, runId } };
        if (dice < 0.3) return [message];
        if (dice < 0.4) return [{ name: event.name, payload: event.payload }];
        if (dice < 0.5) return [{ name: event.name, payload: event.payload }, queued(runId)];
        return [message, queued(runId), ...(random() < goesOn ? [message] : [])];
      });
      const folded = foldChatEvents(events);
      const expected = oneByOne(events);
      waited += expected.filter((message) => 'isWaiting' in message).length;
      if (JSON.stringify(folded) !== JSON.stringify(expected)) {
        expect({ seed, folded }).toEqual({ seed, folded: expected });
      }
    }
    expect(waited).toBeGreaterThan(500);
  });

  test('has what the model says before the first message that it has not read, of many', () => {
    const texts = Array.from({ length: 40 }, (_, at) => UserMessage.make({ text: `Part ${at}` }));
    const written = historyOf(inRun('r1', ...texts));
    for (const { meta } of written) {
      const message = says('So far.');
      const step = AssistantStep.make({ messageId: 'm', message, unread: meta.eventId });
      const events = [...written, ...inRun('r1', step)];
      expect(foldChatEvents(events)).toEqual(oneByOne(events));
    }
  });

  test('gives nothing for nothing', () => {
    expect(foldChatEvents([])).toEqual([]);
  });

  describe('an event about something long ago', () => {
    const inLateRun = (event: { name: string; payload: unknown }, eventId = 'late') => ({
      ...event,
      meta: { runId: 'r1', contextId: 'chat', eventId },
    });

    test('a call that was awaiting an approval is decided, and then done', () => {
      const asked = historyOf(
        inRun(
          'asks',
          UserMessage.make({ text: 'Refund it' }),
          AssistantStep.make({ messageId: 'asks', message: says('', call('old')) }),
          ApprovalRequested.make({
            calls: [{ toolCallId: 'old', toolName: 'refund', input: {} }],
          }),
        ),
      );
      const others = historyOf(
        ...Array.from({ length: 60 }, (_, at) =>
          inRun(`u${at}`, UserMessage.make({ text: `And ${at}` })),
        ),
      ).map((event) => ({ ...event, meta: { ...event.meta, eventId: `u${event.meta.eventId}` } }));
      const late = [
        inLateRun(ApprovalDecided.make({ toolCallId: 'old', approved: true })),
        inLateRun(ToolFinished.make({ toolCallId: 'old', toolName: 'refund', output: 'ok' }), 'l2'),
      ];
      const all = [...asked, ...others, ...late];
      expect(foldChatEvents(all)).toEqual(oneByOne(all));
    });

    test('a message that is there already changes nothing', () => {
      const delta = inLateRun(TextDelta.make({ messageId: 'm3', text: 'Do' }));
      const [first] = chatOf(1);
      const messages = lateIn60Turns(delta, first as ChatEventLike);
      expect(messages).toHaveLength(120);
      expect(messages).toEqual(oneByOne(chatOf(60)));
    });

    test('the end of a run has nothing to say of it', () => {
      const messages = lateIn60Turns(inLateRun(UserMessage.make({ text: 'Again' })), {
        name: 'm4trix:run.failed',
        meta: { runId: 'r1' },
      });
      expect(messages.at(-1)).toMatchObject({ role: 'assistant', status: 'failed', parts: [] });
    });

    test('the newest call with an id is meant', () => {
      const step = AssistantStep.make({ messageId: 'again', message: says('', call('c1')) });
      const result = ToolFinished.make({ toolCallId: 'c1', toolName: 'refund', output: 'new' });
      const messages = lateIn60Turns(
        inLateRun(UserMessage.make({ text: 'Again' })),
        inLateRun(step, 'l2'),
        inLateRun(result, 'l3'),
      );
      expect(messages[3]).toMatchObject({ parts: [{ output: 'ok' }, {}] });
      expect(messages.at(-1)).toMatchObject({ parts: [{ toolCallId: 'c1', output: 'new' }] });
    });

    test('a sub-agent works for a call', () => {
      const said = UserMessage.make({ text: 'Look it up' });
      const [event] = historyOf(inChild('child', 'r2/c2', said));
      const messages = lateIn60Turns({
        ...event,
        meta: { ...event?.meta, eventId: 'late' },
      } as never);
      expect(messages[5]).toMatchObject({
        parts: [{ messages: [{ parts: [{ text: 'Look it up' }] }] }, {}],
      });
    });

    test('three sub-agents work for a call at the same time', () => {
      const says = (text: string) => UserMessage.make({ text });
      const wrote = (text: string) => TextDelta.make({ messageId: 's', text });
      const messages = lateIn60Turns(
        ...inChild('c1', 'r2/c2', says('Cats'), wrote('They ')),
        ...inChild('c2', 'r2/c2', says('Dogs'), wrote('No ')),
        ...inChild('c1', 'r2/c2', wrote('purr.')),
        ...inChild('c3', 'r2/c2', wrote('Me too.')),
        ...inChild('c2', 'r2/c2', wrote('idea.')),
      );
      expect(messages[5]).toMatchObject({
        parts: [
          {
            messages: ['Cats', 'They purr.', 'Dogs', 'No idea.', 'Me too.'].map((text) => ({
              parts: [{ text }],
            })),
          },
          {},
        ],
      });
    });

    test('a sub-agent works for a call, and goes on without it', () => {
      const messages = lateIn60Turns(
        ...historyOf(
          inDetached('child', 'c2', UserMessage.make({ text: 'Look it up' })),
          inRun('late', UserMessage.make({ text: 'And?' })),
          inDetached('child', 'c2', TextDelta.make({ messageId: 's', text: 'Found.' })),
        ).map(({ meta, ...event }) => ({
          ...event,
          meta: { ...meta, eventId: `l${meta.eventId}` },
        })),
      );
      expect(messages).toHaveLength(121);
      expect(messages[5]).toMatchObject({
        parts: [{ messages: [{ role: 'user' }, { parts: [{ text: 'Found.' }] }] }, {}],
      });
    });

    test('its own conversation is read without looking at all of it each time', () => {
      const own = chatOf(500).map((event) => ({
        ...event,
        meta: { ...event.meta, contextId: `${childContextPrefix('chat')}c2/child` },
      }));
      applied.toMost = 0;
      expect(foldChatEvents(own)).toHaveLength(1_000);
      expect(applied.toMost).toBeLessThan(40);
      expect(foldChatEvents(own)).toEqual(oneByOne(own));
    });
  });

  test('applies each event of a long chat to the last few messages only', () => {
    const events = chatOf(1_000);
    applied.toMost = 0;
    expect(foldChatEvents(events)).toHaveLength(2_000);
    expect(applied.toMost).toBeLessThan(40);
    oneByOne(events);
    expect(applied.toMost).toBe(2_000);
  });
});
