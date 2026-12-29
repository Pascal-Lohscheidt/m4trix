/**
 * Messages that wait for their turn (`isWaiting`): what a page shows that follows the chat, and one
 * that is loaded in the middle.
 */
import { describe, expect, expectTypeOf, test } from 'vitest';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { applyChatEvent, type ChatEventLike } from './apply-chat-event.js';
import { call, inRun, type StoredChatEvent, says } from './chat-history.spec-helper.js';
import type { ChatMessage, ChatUserMessage } from './chat-message.js';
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
import { generator } from './random-history.spec-helper.js';

const user = (text: string) => UserMessage.make({ text });
const delta = (messageId: string, text: string) => TextDelta.make({ messageId, text });
const step = (messageId: string, message: ModelAssistantMessage) =>
  AssistantStep.make({ messageId, message });
const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });
const finished = (toolCallId: string) =>
  ToolFinished.make({ toolCallId, toolName: 'refund', output: 'ok' });
const asks = (toolCallId: string) =>
  ApprovalRequested.make({ calls: [{ toolCallId, toolName: 'refund', input: {} }] });
const waits = (position = 1) => ({ name: 'm4trix:run.queued', payload: { position } });
const ends = (how: 'completed' | 'failed' | 'cancelled') => ({
  name: `m4trix:run.${how}`,
  payload: {},
});

const applied = (events: ReadonlyArray<ChatEventLike>, from: ReadonlyArray<ChatMessage> = []) =>
  events.reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, from);

/** Who says what: `?` for a message that waits, `!` for a turn that was cut short. */
const inShort = (messages: ReadonlyArray<ChatMessage>) =>
  messages.map((message) => {
    const said = message.parts.map((part) =>
      part.type === 'text' ? part.text : part.type === 'tool-call' ? part.state : part.type,
    );
    if (message.role === 'user') return `${message.isWaiting ? '?' : ''}${said}`;
    return `> ${said}${message.status === 'unfinished' ? '!' : ''}`;
  });

/** With the ids of their events, as a stream has them. */
const eventsOf = (...runs: StoredChatEvent[][]): StoredChatEvent[] =>
  runs.flat().map((event) => {
    const { name, payload, meta } = event;
    const what = name === UserMessage.name ? 'message' : JSON.stringify([name, payload]);
    return { ...event, meta: { ...meta, eventId: `${meta.runId}-${what}` } };
  });

const [first, second, third] = ['One', 'Two', 'Three'].map((text, at) =>
  eventsOf(inRun(`r${at + 1}`, user(text))),
) as [StoredChatEvent[], StoredChatEvent[], StoredChatEvent[]];
const queued = (runId: string, position?: number) => inRun(runId, waits(position));
/** As the server says it: with the id of the event that waits. */
const lineUp = ({ meta }: StoredChatEvent, position?: number) =>
  queued(meta.runId, position).map((event) => ({
    ...event,
    meta: { ...event.meta, causationId: meta.eventId },
  }));
/** The event as the run that goes on has it, which has taken it (`whenBusy: 'steer'`). */
const takenBy = (runId: string, event: StoredChatEvent): StoredChatEvent => ({
  ...event,
  meta: { ...event.meta, runId, sentAs: event.meta.runId },
});

describe('a message whose run waits', () => {
  test('stays at the end, while the run before it goes on', () => {
    let messages = applied([...first, ...inRun('r1', step('m1', says('Let me look', call('a'))))]);
    messages = applied([...second, ...queued('r2')], messages);
    expect(inShort(messages)).toEqual(['One', '> Let me look,running', '?Two']);
    expect(messages[2]).toEqual({
      id: 'r2-message',
      role: 'user',
      runId: 'r2',
      contextId: 'chat',
      parts: [{ type: 'text', text: 'Two' }],
      isWaiting: true,
    });

    messages = applied(inRun('r1', finished('a'), delta('m2', 'It')), messages);
    expect(inShort(messages)).toEqual(['One', '> Let me look,done,It', '?Two']);
    messages = applied(inRun('r1', answer('m2', 'It is.'), ends('completed')), messages);
    expect(inShort(messages)).toEqual(['One', '> Let me look,done,It is.', '?Two']);
    expect(messages[1]).toMatchObject({ status: 'done' });

    // Its run begins.
    messages = applied(second, messages);
    expect(inShort(messages)).toEqual(['One', '> Let me look,done,It is.', 'Two']);
    expect(messages[2]).not.toHaveProperty('isWaiting');
    messages = applied(inRun('r2', delta('m3', 'Yes')), messages);
    expect(inShort(messages)).toEqual(['One', '> Let me look,done,It is.', 'Two', '> Yes']);
  });

  test('begins with whatever its run says first: a stream may leave out the message', () => {
    const messages = applied([
      ...first,
      ...second,
      ...queued('r2'),
      ...inRun('r2', delta('m', 'Yes')),
    ]);
    expect(inShort(messages)).toEqual(['One', 'Two', '> Yes']);
  });

  test('is gone when its run ends before its turn', () => {
    const waiting = applied([...first, ...second, ...queued('r2'), ...third, ...queued('r3', 2)]);
    expect(inShort(waiting)).toEqual(['One', '?Two', '?Three']);
    for (const how of ['cancelled', 'failed'] as const) {
      const messages = applied(inRun('r2', ends(how)), waiting);
      expect(inShort(messages)).toEqual(['One', '?Three']);
    }
    expect(inShort(applied([...inRun('r2', ends('cancelled')), ...third], waiting))).toEqual([
      'One',
      'Three',
    ]);
  });

  test('comes to its turn before one that has waited longer, when that is how it goes', () => {
    const waiting = applied([...first, ...second, ...queued('r2'), ...third, ...queued('r3', 2)]);
    const messages = applied([...third, ...inRun('r3', delta('m', 'Yes'))], waiting);
    expect(inShort(messages)).toEqual(['One', 'Three', '> Yes', '?Two']);
    // One nobody knew of.
    const fourth = eventsOf(inRun('r4', user('Four')));
    expect(inShort(applied(fourth, messages))).toEqual(['One', 'Three', 'Four', '?Two']);
  });

  test('changes nothing when it is told again, or of a run that has begun', () => {
    const waiting = applied([...first, ...second, ...queued('r2', 2)]);
    expect(applied(queued('r2', 1), waiting)).toBe(waiting);
    expect(applied(queued('r7'), waiting)).toBe(waiting);
    expect(applied([{ name: 'm4trix:run.queued' }], waiting)).toBe(waiting);
    expect(applied([{ name: 'chat.tool-started', meta: { runId: 'r1' } }], waiting)).toBe(waiting);
    const answered = applied(inRun('r2', delta('m', 'Yes')), waiting);
    expect(applied([...queued('r2'), ...queued('r1')], answered)).toBe(answered);
    expect(applied(queued('r1'))).toEqual([]);
  });

  test('does not cut short what the one before it does', () => {
    const calls = [call('a'), call('b'), call('c')];
    const working = applied([
      ...first,
      ...inRun(
        'r1',
        step('m1', says('Look', call('lost'))),
        step('m2', says('', ...calls)),
        asks('a'),
        asks('b'),
        ApprovalDecided.make({ toolCallId: 'a', approved: true }),
        delta('m3', 'And'),
      ),
    ]);
    const before = 'One,> Look,outcome-unknown,approved,awaiting-approval,running';
    expect(`${inShort(working)}`).toBe(`${before},And`);
    expect(`${inShort(applied(second, working))}`).toContain(
      'refused,refused,outcome-unknown!,Two',
    );
    const messages = applied([...second, ...queued('r2')], working);
    // But for what was being written, which comes as a whole.
    expect(`${inShort(messages)}`).toBe(`${before},?Two`);
    expect(messages[1]).toMatchObject({ status: 'awaiting-approval' });

    // The user has said no to it.
    const refused = applied(
      [ApprovalDecided.make({ toolCallId: 'b', approved: false }), ...second, ...queued('r2')],
      working,
    );
    expect(`${inShort(refused)}`).toBe('One,> Look,outcome-unknown,running,refused,running,?Two');
    expect(refused[1]).toMatchObject({ status: 'running' });
  });

  test('is one of the user again when nobody knows that its run waits', () => {
    const cutShort = applied([
      ...first,
      ...inRun('r1', step('m1', says('Look', call('a')))),
      ...second,
      ...queued('r2'),
      ...second,
    ]);
    expect(inShort(cutShort)).toEqual(['One', '> Look,outcome-unknown!', 'Two']);
  });

  describe('and that the run before it takes', () => {
    const [two, three] = [...second, ...third] as [StoredChatEvent, StoredChatEvent];
    const working = applied([...first, ...inRun('r1', step('m1', says('Look', call('a'))))]);

    test('is where that has read it, and does not wait any more', () => {
      const waiting = applied([two, ...lineUp(two), three, ...lineUp(three, 2)], working);
      expect(inShort(waiting)).toEqual(['One', '> Look,running', '?Two', '?Three']);
      const messages = applied(
        [...inRun('r1', finished('a')), takenBy('r1', two), ...inRun('r1', delta('m2', 'Both'))],
        waiting,
      );
      expect(inShort(messages)).toEqual(['One', '> Look,done', 'Two', '> Both', '?Three']);
      expect(messages[2]).toEqual({
        id: 'r2-message',
        role: 'user',
        runId: 'r1',
        sentAs: 'r2',
        contextId: 'chat',
        parts: [{ type: 'text', text: 'Two' }],
      });
      // A stream that starts before it changes nothing.
      expect(applied([takenBy('r1', two)], messages)).toBe(messages);
    });

    test('may be taken before one that has waited longer', () => {
      const waiting = applied([two, ...lineUp(two), three, ...lineUp(three, 2)], working);
      const messages = applied([takenBy('r1', three), takenBy('r1', two)], waiting);
      expect(inShort(messages)).toEqual(['One', '> Look,running', 'Three', 'Two']);
    });

    test('is the one that the page has shown before the server had it', () => {
      const waiting = applied([user('Two'), ...lineUp(two)], working);
      expect(waiting[2]).toMatchObject({ id: 'r2-message', runId: 'r2', isWaiting: true });
      const messages = applied(inRun('r1', finished('a')).concat(takenBy('r1', two)), waiting);
      expect(inShort(messages)).toEqual(['One', '> Look,done', 'Two']);
      expect(messages[2]).toMatchObject({ id: 'r2-message', runId: 'r1' });
    });
  });

  describe('on a page that shows at once what the user does', () => {
    const working = applied([...first, ...inRun('r1', step('m1', says('Look', call('a'))))]);

    test('is the one that was written last', () => {
      const waiting = applied([user('Two'), ...queued('r2')], working);
      expect(inShort(waiting)).toEqual(['One', '> Look,running', '?Two']);
      expect(waiting[2]).toMatchObject({ id: 'message-3', runId: 'r2', contextId: 'chat' });
      // The stream has it as well, by the name the server gave it.
      const begun = applied([...inRun('r1', answer('m2', 'It is.')), ...second], waiting);
      expect(inShort(begun)).toEqual(['One', '> Look,outcome-unknown,It is.', 'Two']);
      expect(begun[2]).toMatchObject({ id: 'r2-message', runId: 'r2' });
    });

    test('is behind those that wait already, and learns its place from the first event', () => {
      const waiting = applied([...second, ...queued('r2'), user('Three')], working);
      expect(inShort(waiting)).toEqual(['One', '> Look,running', '?Two', 'Three']);
      const ids = waiting.map(({ id }) => id);
      expect(new Set(ids).size).toBe(4);
      expect(inShort(applied(inRun('r1', finished('a')), waiting))).toEqual([
        'One',
        '> Look,done',
        '?Two',
        'Three',
      ]);

      expect(inShort(applied(queued('r3', 2), waiting)).slice(2)).toEqual(['?Two', '?Three']);
      // Or it did not have to wait.
      for (const events of [third, inRun('r3', delta('m', 'Yes'))]) {
        const messages = inShort(applied(events, waiting));
        expect(messages.slice(0, 3)).toEqual(['One', '> Look,outcome-unknown!', 'Three']);
        expect(messages.at(-1)).toBe('?Two');
      }
      // Somebody else wrote something else.
      expect(inShort(applied(eventsOf(inRun('r4', user('Four'))), waiting))).toEqual([
        'One',
        '> Look,outcome-unknown!',
        'Four',
        '?Two',
        'Three',
      ]);
      // It is there already.
      expect(applied([{ ...user('Two'), meta: { eventId: 'r2-message' } }], waiting)).toBe(waiting);
    });

    test('is part of the chat once nobody waits before it', () => {
      const waiting = applied([...second, ...queued('r2'), user('Three')], working);
      const messages = applied(inRun('r2', ends('cancelled')), waiting);
      expect(inShort(messages)).toEqual(['One', '> Look,outcome-unknown!', 'Three']);
      expect(messages).toEqual(
        applied([user('Three')], working).map((message, at) =>
          at === 2 ? { ...message, id: 'message-4' } : message,
        ),
      );
    });
  });

  describe('and that comes with the word that it waits, as on the stream of a chat', () => {
    /** That `event` waits, with the event. */
    const withIt = (event: StoredChatEvent, position = 1): ChatEventLike[] =>
      lineUp(event, position).map((word) => ({
        ...word,
        payload: { position, event: { name: event.name, payload: event.payload } },
      }));
    const [two, three] = [...second, ...third] as [StoredChatEvent, StoredChatEvent];
    const working = applied([...first, ...inRun('r1', delta('m1', 'It'))]);

    test('is there without a word from the one who sent it, and disturbs nobody', () => {
      const waiting = applied([...withIt(two), ...withIt(three, 2)], working);
      expect(inShort(waiting)).toEqual(['One', '> It', '?Two', '?Three']);
      expect(waiting[2]).toEqual({
        id: 'r2-message',
        role: 'user',
        runId: 'r2',
        contextId: 'chat',
        parts: [{ type: 'text', text: 'Two' }],
        isWaiting: true,
      });
      const goesOn = applied([...inRun('r1', delta('m1', ' is')), ...withIt(two)], waiting);
      expect(inShort(goesOn)).toEqual(['One', '> It is', '?Two', '?Three']);
      const begun = applied([...inRun('r1', answer('m1', 'It is.')), two], goesOn);
      expect(inShort(begun)).toEqual(['One', '> It is.', 'Two', '?Three']);
      // Told late, or by a second stream.
      expect(applied(withIt(two), begun)).toBe(begun);
      const taken = applied([takenBy('r1', three)], begun);
      expect(applied(withIt(three), taken)).toBe(taken);
    });

    test('is one message, whichever server tells of it: on each its event has an id of its own', () => {
      const elsewhere = { ...two, meta: { ...two.meta, eventId: 'r2-elsewhere' } };
      const waiting = applied([...withIt(two), ...withIt(elsewhere)], working);
      expect(inShort(waiting)).toEqual(['One', '> It', '?Two']);
      // The run before it takes the one that waits on the other server.
      const taken = applied([takenBy('r1', elsewhere)], waiting);
      expect(inShort(taken)).toEqual(['One', '> It', 'Two']);
      expect(taken[2]).toMatchObject({ id: 'r2-elsewhere', runId: 'r1', sentAs: 'r2' });
      expect(applied(withIt(two), taken)).toBe(taken);
      // Or it begins a run of its own there.
      const begun = applied([...inRun('r1', answer('m1', 'It is.')), elsewhere], waiting);
      expect(inShort(begun)).toEqual(['One', '> It is.', 'Two']);
      expect(begun[2]).toMatchObject({ id: 'r2-elsewhere', runId: 'r2' });
      expect(begun[2]).not.toHaveProperty('sentAs');
      expect(applied(withIt(two), begun)).toBe(begun);
    });

    test('is the one that the page has shown before the server had it', () => {
      const shown = applied([user('Three'), user('Two')], working);
      expect(inShort(applied(withIt(two), shown))).toEqual(['One', 'Three', '?Two']);
      const both = applied([...withIt(three), user('Two'), ...withIt(two)], working);
      expect(inShort(both)).toEqual(['One', '> It', '?Three', '?Two']);
    });

    test('can be a decision: the call is decided, and nobody can decide it again', () => {
      const [decision] = eventsOf(
        inRun('r2', ApprovalDecided.make({ toolCallId: 'a', approved: true })),
      ) as [StoredChatEvent];
      const asking = applied([
        ...first,
        ...inRun('r1', step('m1', says('Look', call('a'))), asks('a'), ends('completed')),
      ]);
      const waiting = applied(withIt(decision), asking);
      expect(inShort(waiting)).toEqual(['One', '> Look,running']);
      // From then on it is as if nobody had waited.
      const later = [decision, ...inRun('r2', finished('a'), answer('m2', 'Done'))];
      expect(applied(later, waiting)).toEqual(applied(later, asking));
      expect(foldChatEvents([...withIt(decision), ...later])).toEqual(
        applied([...withIt(decision), ...later]),
      );
    });
  });

  test('is told apart by a type that is `true` or nothing', () => {
    expectTypeOf<ChatUserMessage['isWaiting']>().toEqualTypeOf<true | undefined>();
  });
});

test('a page shows the same, whether it followed the chat or was loaded just now', () => {
  let loadedWithWaiting = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const random = generator(seed);
    /** What is stored, and those that wait: what a server has of the chat. */
    const stored: StoredChatEvent[] = [];
    let line: StoredChatEvent[] = [];
    let goingOn: string | undefined;
    let isAsking = false;
    let count = 0;
    let followed: ReadonlyArray<ChatMessage> = [];
    const loaded = () =>
      foldChatEvents([...stored, ...line.flatMap((event) => [event, ...lineUp(event)])]);
    const store = (...events: StoredChatEvent[]) => {
      stored.push(...events);
      followed = applied(events, followed);
    };
    for (let turn = 0; turn < 60; turn++) {
      const dice = random();
      count += 1;
      if (dice < 0.3) {
        const event = eventsOf(inRun(`r${count}`, user(`${count}`)))[0] as StoredChatEvent;
        if (goingOn === undefined && line.length === 0) {
          goingOn = event.meta.runId;
          store(event);
        } else {
          line.push(event);
          followed = applied([event, ...lineUp(event, line.length)], followed);
        }
      } else if (dice < 0.4) {
        const at = Math.floor(random() * line.length);
        const [event] = line.splice(at, 1);
        if (event) followed = applied(inRun(event.meta.runId, ends('cancelled')), followed);
      } else if (goingOn === undefined) {
        const [next, ...rest] = line;
        if (!next) continue;
        line = rest;
        goingOn = next.meta.runId;
        isAsking = false;
        store(next);
      } else if (dice < 0.5 && line.length > 0) {
        // It steers.
        isAsking = false;
        store(takenBy(goingOn, line.shift() as StoredChatEvent));
      } else if (dice < 0.65) {
        store(...eventsOf(inRun(goingOn, step(`m${count}`, says('Look', call(`c${count}`))))));
        if (random() < 0.5) continue;
        isAsking = true;
        store(...eventsOf(inRun(goingOn, asks(`c${count}`))));
      } else {
        const end = isAsking
          ? 'completed'
          : (['completed', 'failed', 'cancelled'] as const)[count % 3];
        const last = end === 'completed' && !isAsking ? [answer(`m${count}`, 'Done.')] : [];
        store(...eventsOf(inRun(goingOn, ...last, ends(end ?? 'completed'))));
        goingOn = undefined;
        isAsking = false;
      }
      // One that was loaded at some time, and has followed the chat since.
      if (line.length > 0) loadedWithWaiting += 1;
      expect({ seed, turn, messages: followed }).toEqual({ seed, turn, messages: loaded() });
    }
  }
  expect(loadedWithWaiting).toBeGreaterThan(1_000);
});
