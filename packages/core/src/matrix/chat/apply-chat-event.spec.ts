import { describe, expect, test } from 'vitest';
import { childContextPrefix } from '../agent-network/child-context.js';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { applyChatEvent } from './apply-chat-event.js';
import {
  call,
  conversationOf,
  historyOf,
  inChild,
  inDetached,
  inRun,
  type StoredChatEvent,
  says,
  type Unbound,
  withoutSubAgents,
} from './chat-history.spec-helper.js';
import type { ChatMessage, ChatToolPart } from './chat-message.js';
import { chatMessages } from './chat-messages.js';
import { ANSWER_TOOL_NAME, CALL_TOOL_NAME } from './event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  MessageDiscarded,
  ReasoningDelta,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from './events.js';

const user = (text: string) => UserMessage.make({ text });
const step = (messageId: string, message: ModelAssistantMessage) =>
  AssistantStep.make({ messageId, message });
const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });
const delta = (messageId: string, text: string) => TextDelta.make({ messageId, text });
const finished = (toolCallId: string, output: unknown, isError?: boolean) =>
  ToolFinished.make({ toolCallId, toolName: 'refund', output, isError });
const asks = (...ids: string[]) =>
  ApprovalRequested.make({
    calls: ids.map((toolCallId) => ({
      toolCallId,
      toolName: 'refund',
      input: { shown: toolCallId },
      reason: 'large',
    })),
  });
const decides = (toolCallId: string, approved: boolean, reason?: string) =>
  ApprovalDecided.make({ toolCallId, approved, reason });

const failed = { name: 'm4trix:run.failed', payload: {} };
const cancelled = { name: 'm4trix:run.cancelled', payload: {} };

const follow = (events: ReadonlyArray<StoredChatEvent>, from: ReadonlyArray<ChatMessage> = []) =>
  events.reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, from);

/**
 * What a page shows after `events`: followed in a browser, and the same once it is loaded again.
 * Without what is still being written, which only the first one can know.
 */
const shows = (...runs: Unbound[][]): ReadonlyArray<ChatMessage> => {
  const events = historyOf(...runs.map((events, i) => inRun(`r${i + 1}`, ...events)));
  const followed = follow(events);
  expect(chatMessages(conversationOf(events))).toEqual(followed);
  return followed;
};

/** The state of each tool call that is shown, by id. */
const callsIn = (messages: ReadonlyArray<ChatMessage>) => {
  const calls: Record<string, ChatToolPart> = {};
  for (const message of messages) {
    for (const part of message.parts) if (part.type === 'tool-call') calls[part.toolCallId] = part;
  }
  return calls;
};

describe('chat messages', () => {
  test('are one entry per user message and one per turn of the agent, with its parts in order', () => {
    const looks: ModelAssistantMessage = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'They want both.' },
        { type: 'text', text: 'Let me look.' },
        call('a', { id: 1 }),
        call('b', { id: 2 }),
      ],
    };

    expect(
      shows([
        UserMessage.make({
          text: 'Refund these',
          files: [{ data: 'iVBORw0=', mediaType: 'image/png', filename: 'a.png' }],
        }),
        step('m1', looks),
        ToolStarted.make({ toolCallId: 'a', toolName: 'refund' }),
        finished('a', { ok: true }),
        finished('b', 'No such order', true),
        answer('m2', 'One is done.'),
      ]),
    ).toEqual([
      {
        id: 'e1',
        role: 'user',
        runId: 'r1',
        contextId: 'chat',
        parts: [
          { type: 'text', text: 'Refund these' },
          { type: 'file', data: 'iVBORw0=', mediaType: 'image/png', filename: 'a.png' },
        ],
      },
      {
        id: 'e1:reply',
        role: 'assistant',
        runId: 'r1',
        contextId: 'chat',
        status: 'done',
        parts: [
          { type: 'reasoning', messageId: 'm1', text: 'They want both.' },
          { type: 'text', messageId: 'm1', text: 'Let me look.' },
          {
            type: 'tool-call',
            messageId: 'm1',
            toolCallId: 'a',
            toolName: 'refund',
            input: { id: 1 },
            state: 'done',
            output: { ok: true },
          },
          {
            type: 'tool-call',
            messageId: 'm1',
            toolCallId: 'b',
            toolName: 'refund',
            input: { id: 2 },
            state: 'failed',
            output: 'No such order',
          },
          { type: 'text', messageId: 'm2', text: 'One is done.' },
        ],
      },
    ]);
  });

  test('tell a turn that is running, and one the user did not wait for', () => {
    const turn = [user('Hi'), step('m1', says('', call('a'), call('b'))), finished('a', 1)];

    const running = shows(turn);
    expect(running[1]).toMatchObject({ status: 'running' });
    expect(callsIn(running).b?.state).toBe('running');

    const left = shows(turn, [user('Never mind')]);
    expect(left[1]).toMatchObject({ status: 'unfinished' });
    expect(callsIn(left).a?.state).toBe('done');
    expect(callsIn(left).b?.state).toBe('outcome-unknown');

    const late = shows(turn, [user('Never mind'), finished('b', 2)]);
    expect(callsIn(late).b).toMatchObject({ state: 'done', output: 2 });
  });

  test('of a run that was cancelled in the middle of the answer have what there is of it', () => {
    const half = AssistantMessage.make({
      messageId: 'm1',
      text: 'Hel',
      message: says('Hel'),
      stopped: 'cancelled',
    });
    const turn = [user('Hi'), delta('m1', 'Hel'), half];
    const [, reply] = shows([...turn, cancelled]);
    expect(reply).toMatchObject({ status: 'cancelled', stopped: 'cancelled' });
    expect(reply?.parts).toEqual([{ type: 'text', messageId: 'm1', text: 'Hel' }]);
    // The end of the run says nothing new, and neither does the next message.
    expect(shows(turn)[1]).toEqual(reply);
    expect(shows([...turn, cancelled], [user('Go on')])[1]).toEqual(reply);
  });

  describe.each([
    ['failed', failed],
    ['cancelled', cancelled],
  ] as const)('of a run that %s', (status, end) => {
    test('say so, with nothing left running, also when the user goes on', () => {
      const turn = [user('Hi'), step('m1', says('', call('a'), call('b'))), finished('a', 1), end];
      const messages = shows(turn);

      expect(messages[1]).toMatchObject({ status, runId: 'r1' });
      expect(callsIn(messages)).toMatchObject({
        a: { state: 'done' },
        b: { state: 'outcome-unknown' },
      });
      expect(shows(turn, [user('Again?')])[1]).toEqual(messages[1]);
      // A result may be on its way still.
      const late = shows([...turn, finished('b', 2)]);
      expect(late[1]).toMatchObject({ status });
      expect(callsIn(late).b).toMatchObject({ state: 'done', output: 2 });
    });

    test('say so when the model never got to say anything', () => {
      expect(shows([user('Hi'), end])).toMatchObject([
        { role: 'user' },
        { id: 'e1:reply', role: 'assistant', status, parts: [] },
      ]);
      // A run that tries again has an entry of its own: the first one still says what it did.
      expect(shows([user('Hi'), end], [answer('m1', 'Hello.')]).slice(1)).toMatchObject([
        { id: 'e1:reply', runId: 'r1', status },
        { id: 'e1:reply:reply', runId: 'r2', status: 'done' },
      ]);
    });

    test('say nothing of it when the turn was over, waits for the user, or is of another run', () => {
      const asked = [user('Hi'), step('m1', says('', call('a'))), asks('a')];

      expect(shows([user('Hi'), answer('m1', 'Hello.'), end])[1]).toMatchObject({ status: 'done' });
      expect(shows([...asked, end])[1]).toMatchObject({ status: 'awaiting-approval' });
      expect(shows([user('Hi')], [end])).toHaveLength(1);
      expect(shows([user('Hi'), step('m1', says('Hm.'))], [end])[1]).toMatchObject({
        status: 'running',
      });
    });

    test('mean the run of the decision once there was one', () => {
      const asked = [user('Hi'), step('m1', says('', call('a'))), asks('a')];
      const decided = shows(asked, [decides('a', true)]);

      expect(decided[1]).toMatchObject({ status: 'running', runId: 'r2' });
      expect(shows(asked, [decides('a', true), end])[1]).toMatchObject({ status, runId: 'r2' });
      expect(callsIn(shows(asked, [decides('a', true), end])).a?.state).toBe('outcome-unknown');
    });

    test('mean the run that they are of where no user has written', () => {
      expect(shows([step('m1', says('One.'))], [step('m2', says('Two.')), end])).toMatchObject([
        { id: 'reply', runId: 'r1', status: 'running' },
        { id: 'reply:reply', runId: 'r2', status },
      ]);
    });
  });

  test('tell why an answer is not whole, and hold its typed value', () => {
    const typed: ModelAssistantMessage = {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 't', toolName: ANSWER_TOOL_NAME, input: { total: 3 } },
      ],
    };
    const [, reply] = shows([
      user('Hi'),
      step('m1', typed),
      finished('t', 'wrong', true),
      AssistantMessage.make({
        messageId: 'm2',
        text: '',
        message: typed,
        output: { total: 3 },
        stopped: 'max-steps',
      }),
    ]);

    expect(reply).toEqual({
      id: 'e1:reply',
      role: 'assistant',
      runId: 'r1',
      contextId: 'chat',
      status: 'done',
      stopped: 'max-steps',
      output: { total: 3 },
      parts: [],
    });
  });

  test('say nothing about a step that broke off: the model tries again', () => {
    const cutOff = AssistantStep.make({
      messageId: 'm1',
      message: says('', call('a')),
      stopped: 'length',
    });
    const [, reply] = shows([user('Hi'), cutOff, finished('a', 'x', true), answer('m2', 'Done.')]);

    expect(reply).toMatchObject({ status: 'done' });
    expect(reply).not.toHaveProperty('stopped');
  });

  test('have no entry for a turn that goes on with nothing to see', () => {
    const silent = step('m2', says(' '));

    expect(shows([user('Hi'), silent])).toHaveLength(1);
    // What was written of it, and is gone.
    expect(follow(historyOf(inRun('r1', user('Hi'), delta('m2', ' '), silent)))).toHaveLength(1);
    const writing = [user('Hi'), silent, delta('m3', 'Hel')];
    expect(follow(historyOf(inRun('r1', ...writing, cancelled)))).toEqual(
      shows([user('Hi'), silent, cancelled]),
    );
  });

  test('have an answer before the message that another agent has asked meanwhile', () => {
    const { payload } = answer('m1', 'This.');
    const first = AssistantMessage.make({ ...payload, unread: 'e2' });
    const messages = shows([user('What?'), user('And?'), first, answer('m2', 'That.')]);

    expect(messages.map(({ id, role }) => [id, role])).toEqual([
      ['e1', 'user'],
      ['e1:reply', 'assistant'],
      ['e2', 'user'],
      ['e2:reply', 'assistant'],
    ]);
    expect(messages.map(({ parts }) => parts)).toMatchObject([
      ...[[{ text: 'What?' }], [{ text: 'This.' }], [{ text: 'And?' }], [{ text: 'That.' }]],
    ]);
    expect(messages.filter(({ role }) => role === 'assistant')).toMatchObject([
      { status: 'done' },
      { status: 'done' },
    ]);
  });

  test('stay as they are when the model says nothing', () => {
    const silent = step('m2', says(' '));
    const working = [user('Hi'), step('m1', says('One.', call('a')))];

    expect(shows([...working, silent])).toEqual(shows(working));
    expect(shows([user('Hi'), answer('m1', 'One.'), silent])[1]).toMatchObject({ status: 'done' });
    expect(shows([...working, failed], [silent])[1]).toMatchObject({ status: 'failed' });
  });

  test('show the input a model wrote that is no JSON, and a message without parts', () => {
    const broken = {
      type: 'tool-call',
      toolCallId: 'x',
      toolName: 'refund',
      invalidInput: '{',
    } as const;
    const messages = shows([
      step('m1', { role: 'assistant', content: 'Hello.' }),
      step('m2', says('', broken)),
    ]);

    expect(messages).toMatchObject([
      {
        id: 'reply',
        parts: [
          { type: 'text', text: 'Hello.' },
          { input: '{', state: 'running' },
        ],
      },
    ]);
  });

  test('name the tool that runs, not the one of `toolSearch` that passes calls on', () => {
    const passes = (toolCallId: string, input: unknown) => ({
      ...call(toolCallId, input),
      toolName: CALL_TOOL_NAME,
    });
    const said = says(
      '',
      passes('a', { name: 'refund', input: { amount: 5 } }),
      passes('b', { name: 'refund' }),
      passes('c', { name: 7 }),
      passes('d', null),
    );

    expect(callsIn(shows([user('Refund me'), step('m1', said)]))).toMatchObject({
      a: { toolName: 'refund', input: { amount: 5 } },
      b: { toolName: 'refund', input: {} },
      c: { toolName: 'call_tool', input: { name: 7 } },
      d: { toolName: 'call_tool', input: {} },
    });
    expect(callsIn(shows([user('Refund me'), step('m1', said), asks('a')]))).toMatchObject({
      a: { toolName: 'refund', input: { shown: 'a' }, state: 'awaiting-approval' },
    });
  });

  describe('of calls that need a yes', () => {
    const open = [user('Hi'), step('m1', says('', call('a'), call('b'))), asks('a', 'b')];

    test('show what is asked for', () => {
      const messages = shows(open);

      expect(messages[1]).toMatchObject({ status: 'awaiting-approval' });
      expect(callsIn(messages).a).toMatchObject({
        state: 'awaiting-approval',
        input: { shown: 'a' },
        reason: 'large',
      });
    });

    test('go on in the same entry once decided', () => {
      const one = shows(open, [decides('a', true), asks('b')]);
      expect(one[1]).toMatchObject({ status: 'awaiting-approval' });
      expect(callsIn(one).a).toMatchObject({ state: 'approved', approved: true });

      const both = shows(open, [decides('a', true), asks('b')], [decides('b', false, 'no')]);
      expect(both).toHaveLength(2);
      expect(both[1]).toMatchObject({ status: 'running' });
      expect(callsIn(both).a).toMatchObject({ state: 'running', approved: true });
      expect(callsIn(both).b).toMatchObject({ state: 'refused', approved: false, reason: 'no' });

      const done = shows(
        open,
        [decides('a', true), asks('b')],
        [decides('b', false), finished('a', 1), answer('m2', 'Done.')],
      );
      expect(done[1]).toMatchObject({ status: 'done' });
      expect(callsIn(done).a?.state).toBe('done');
      expect(callsIn(done).b?.state).toBe('refused');
    });

    test('go on in the same entry, also when the run that decided was writing something', () => {
      const messages = shows(
        [user('Refund it'), step('m1', says('', call('a'))), asks('a')],
        [delta('m2', 'Do'), decides('a', true), finished('a', 1), answer('m2', 'Done.')],
      );

      expect(messages).toHaveLength(2);
      expect(messages[1]).toMatchObject({
        runId: 'r2',
        status: 'done',
        parts: [{ toolCallId: 'a', state: 'done' }, { text: 'Done.' }],
      });
    });

    test('wait once allowed, as long as another one of their step is open', () => {
      const three = [step('m1', says('', call('a'), call('b'), call('c'))), asks('a')];
      const states = (...events: Unbound[]) =>
        Object.values(callsIn(shows([user('Hi'), ...three, decides('a', true), ...events]))).map(
          ({ state }) => state,
        );

      expect(states()).toEqual(['running', 'running', 'running']);
      expect(states(asks('b'))).toEqual(['approved', 'awaiting-approval', 'running']);
      expect(states(asks('b'), finished('c', 1))).toEqual([
        'approved',
        'awaiting-approval',
        'done',
      ]);
      // Nothing is open any more, however that came about.
      expect(states(asks('b'), finished('b', 1))).toEqual(['running', 'done', 'running']);
      expect(states(asks('b'), decides('b', false))).toEqual(['running', 'refused', 'running']);
    });

    test('are refused when the user writes instead, those that waited for the others too', () => {
      const messages = shows(
        open,
        [decides('a', true)],
        [user('Stop')],
        [decides('b', true), finished('b', 'too late')],
      );

      expect(callsIn(messages).a?.state).toBe('refused');
      expect(callsIn(messages).b).toMatchObject({ state: 'refused' });
      expect(messages[1]).toMatchObject({ status: 'unfinished' });
    });
  });
});

describe('applyChatEvent', () => {
  const partsAfter = (...events: Unbound[]) =>
    follow(historyOf(inRun('r1', user('Hi'), ...events)))[1]?.parts;

  test('shows an answer while it is written, then the whole one in its place', () => {
    const writing = [
      ReasoningDelta.make({ messageId: 'm1', text: 'H' }),
      ReasoningDelta.make({ messageId: 'm1', text: 'm.' }),
      delta('m1', ''),
      delta('m1', 'Fo'),
      delta('m1', 'ur'),
    ];

    expect(partsAfter(...writing)).toEqual([
      { type: 'reasoning', messageId: 'm1', text: 'Hm.', streaming: true },
      { type: 'text', messageId: 'm1', text: 'Four', streaming: true },
    ]);
    expect(partsAfter(...writing, answer('m1', 'Four.'), delta('m1', 'late'))).toEqual([
      { type: 'text', messageId: 'm1', text: 'Four.' },
    ]);
  });

  describe('when the process of a run is gone, and another one goes on with it', () => {
    const recovered = { name: 'm4trix:run.recovered', payload: { attempt: 2 } };
    const writing = [ReasoningDelta.make({ messageId: 'm2', text: 'Hm' }), delta('m2', 'Fo')];

    test('takes back what the model was writing: it says that anew', () => {
      expect(partsAfter(...writing, recovered)).toBeUndefined();
      const turn = [step('m1', says('I look.', call('a'))), finished('a', 1)];
      const before = partsAfter(...turn);
      expect(partsAfter(...turn, ...writing, recovered)).toEqual(before);
      expect(partsAfter(...turn, ...writing, recovered, delta('m3', 'Fi'))).toEqual([
        ...(before ?? []),
        { type: 'text', messageId: 'm3', text: 'Fi', streaming: true },
      ]);
    });

    test('changes nothing else, also where nothing was written', () => {
      const turn = historyOf(inRun('r1', user('Hi'), step('m1', says('', call('a')))));
      const messages = follow(turn);
      const [event] = inRun('r1', recovered);
      expect(applyChatEvent(messages, event as StoredChatEvent)).toBe(messages);
      expect(applyChatEvent([], event as StoredChatEvent)).toEqual([]);
      // Another run writes on.
      const [other] = inRun('r2', recovered);
      const all = follow(historyOf(inRun('r1', user('Hi'), ...writing)));
      expect(applyChatEvent(all, other as StoredChatEvent)).toBe(all);
    });

    test('takes it back from a sub-agent, too', () => {
      const events = historyOf(
        inRun('r1', user('Hi'), step('m1', says('', call('a')))),
        inChild('c1', 'r1/a', user('Look'), delta('n1', 'It is')),
      );
      const [shown] = Object.values(callsIn(follow(events)));
      expect(shown?.messages).toHaveLength(2);
      const after = follow(inChild('c1', 'r1/a', recovered), follow(events));
      expect(callsIn(after).a?.messages).toEqual(shown?.messages?.slice(0, 1));
    });

    test('is over with a step that was the answer after all', () => {
      const [, reply] = shows([user('Hi'), step('m1', says('Four.')), answer('m1', 'Four.')]);
      expect(reply).toMatchObject({ status: 'done', parts: [{ messageId: 'm1', text: 'Four.' }] });
      const history = historyOf(inRun('r1', user('Hi'), answer('m1', 'Four.')));
      const messages = follow(history);
      expect(follow(history.slice(1), messages)).toBe(messages);
    });
  });

  test('takes back what a model began before it started over', () => {
    const restart = [delta('m1', 'Fi'), MessageDiscarded.make({ messageId: 'm1' })];

    expect(partsAfter(...restart)).toBeUndefined();
    expect(partsAfter(...restart, delta('m2', 'Four'))).toMatchObject([{ text: 'Four' }]);
    // The notice may get lost, like every transient event.
    expect(partsAfter(delta('m1', 'Fi'), answer('m2', 'Four.'))).toMatchObject([{ text: 'Four.' }]);
  });

  test.each([
    ['m4trix:run.completed', undefined],
    ['m4trix:run.failed', []],
    ['m4trix:run.cancelled', []],
  ])('takes back what is not in the conversation at %s', (name, nothing) => {
    const end = { name, payload: {} };

    expect(partsAfter(delta('m1', 'Fo'), end)).toEqual(nothing);
    expect(partsAfter(step('m1', says('One.')), delta('m2', 'Tw'), end)).toEqual([
      { type: 'text', messageId: 'm1', text: 'One.' },
    ]);
  });

  test('changes nothing for events it knows, that say nothing new, or that are not of a chat', () => {
    const events = historyOf(
      inRun('r1', user('Hi'), step('m1', says('One.', call('a'))), finished('a', 1)),
    );
    const messages = follow(events);

    expect(follow(events, messages)).toEqual(messages);
    for (const event of [
      { name: 'other', payload: { messageId: 'm1' } },
      finished('nobody', 1),
      asks('nobody'),
      decides('nobody', true),
      decides('a', true),
      asks('a'),
    ]) {
      expect(applyChatEvent(messages, event)).toBe(messages);
    }
  });

  test('changes nothing with the word that a call did not run, once the user has declined it', () => {
    const asked = shows(
      [user('Refund it'), step('m1', says('', call('a'))), asks('a')],
      [decides('a', false, 'too much')],
    );
    const refused = { output: 'The user declined.', isError: true, refused: true };

    const told = ToolFinished.make({ toolCallId: 'a', toolName: 'refund', ...refused });

    expect(callsIn(asked).a).toMatchObject({ state: 'refused', approved: false });
    expect(applyChatEvent(asked, told)).toBe(asked);
  });

  test('shows a call as such when nobody knows whether it took effect, and the turn goes on', () => {
    const told = {
      output: 'The server stopped while this call was at work.',
      isError: true,
      outcomeUnknown: true,
    };
    const turn = historyOf(
      inRun('r1', user('Refund it'), step('m1', says('', call('a')))),
      inRun('r1', ToolFinished.make({ toolCallId: 'a', toolName: 'refund', ...told })),
    );
    const messages = follow(turn);

    // The text of the result is for the model.
    expect(callsIn(messages).a).toMatchObject({ state: 'outcome-unknown' });
    expect(callsIn(messages).a).not.toHaveProperty('output');
    expect(messages[1]).toMatchObject({ status: 'running' });
    const whole = follow([
      ...turn,
      ...historyOf(inRun('r1', { name: 'm4trix:run.completed', payload: {} })),
    ]);
    expect(callsIn(whole).a).toMatchObject({ state: 'outcome-unknown' });
  });

  test('changes nothing for a whole turn it has shown, also when the model once said nothing', () => {
    const typed = AssistantMessage.make({
      messageId: 'm3',
      text: 'Here it is',
      message: says('Here it is'),
      output: { id: '7' },
    });
    const turn = historyOf(
      inRun('r1', user('Hi'), step('m1', says('', call('a'))), finished('a', 1)),
      inRun('r1', step('m2', says('')), typed, { name: 'm4trix:run.completed', payload: {} }),
    );
    const messages = follow(turn);

    expect(messages[1]).toMatchObject({ status: 'done', output: { id: '7' } });
    expect(follow(turn, messages)).toEqual(messages);
    // In the middle of a turn, with a call that runs and a text that is being written.
    const working = historyOf(
      inRun('r1', user('Hi'), step('m1', says('')), step('m2', says('', call('a')))),
      inRun('r1', delta('m3', 'Hel')),
    );
    const half = follow(working);
    expect(follow(working.slice(0, 3), half)).toEqual(half);
  });

  test('does not show an old answer again', () => {
    const events = historyOf(
      inRun('r1', user('Hi'), delta('m1', 'One'), answer('m1', 'One.')),
      inRun('r2', user('And?'), answer('m2', 'Two.')),
    );
    const messages = follow(events);

    for (const old of events.slice(1, 3)) expect(applyChatEvent(messages, old)).toBe(messages);
  });

  describe('on a page that shows at once what the user does', () => {
    /** The events of a run without the one that began it, which streams often do not have. */
    const streamed = (runId: string, ...events: Unbound[]) => historyOf(inRun(runId, ...events));
    const sent = applyChatEvent([], user('Hi'));

    test('learns from the first event of the run where that belongs', () => {
      const place = { runId: 'r1', contextId: 'chat' };

      expect(sent[0]).not.toHaveProperty('runId');
      expect(follow(streamed('r1', delta('m1', 'Hel')), sent)).toMatchObject([
        { role: 'user', ...place },
        { role: 'assistant', ...place },
      ]);
      // The same as when the stream has the message of the user.
      const turn = [step('m1', says('One.', call('a'))), finished('a', 1), answer('m2', 'Two.')];
      const [message, reply] = follow(streamed('r1', user('Hi'), ...turn));
      const same = { id: expect.any(String) };
      expect(follow(streamed('r1', ...turn), sent)).toEqual([
        { ...message, ...same },
        { ...reply, ...same },
      ]);
    });

    test('has the message once when the stream has it too', () => {
      const files = [{ data: 'iVBORw0=', mediaType: 'image/png' }];
      const said = UserMessage.make({ text: 'Look', files });
      const kept = {
        ...said,
        payload: { text: 'Look', files: [{ ...files[0], data: 'https://x' }] },
      };
      const events = streamed('r1', kept as Unbound, answer('m1', 'A cat.'));

      expect(follow(events, applyChatEvent([], said))).toEqual(follow(events));
      // Another one is another message, and so is the same one sent again.
      expect(follow(streamed('r1', user('Hello')), sent)).toMatchObject([
        { id: 'message-1' },
        { id: 'e1', runId: 'r1' },
      ]);
      expect(applyChatEvent(follow(streamed('r1', user('Hi')), sent), user('Hi'))).toHaveLength(2);
    });

    test.each([
      ['failed', failed],
      ['cancelled', cancelled],
    ] as const)('says that the turn %s', (status, end) => {
      expect(follow(streamed('r1', end), sent)[1]).toMatchObject({ status, parts: [] });
      expect(follow(streamed('r1', delta('m1', 'Hel'), end), sent)[1]).toMatchObject({ status });
    });

    test('keeps all that the user sends, one after the other', () => {
      const writing = follow(streamed('r1', delta('m1', 'Hel')), sent);
      const messages = [user('No,'), user('wait'), user('wait')].reduce(applyChatEvent, writing);

      expect(messages.map(({ role, parts }) => [role, parts[0]])).toMatchObject([
        ['user', { text: 'Hi' }],
        ['user', { text: 'No,' }],
        ['user', { text: 'wait' }],
        ['user', { text: 'wait' }],
      ]);
      expect(new Set(messages.map(({ id }) => id)).size).toBe(4);
    });

    test('keeps the place that the page has given', () => {
      const own = applyChatEvent([], { ...user('Hi'), meta: { contextId: 'mine' } });

      expect(follow(streamed('r1', delta('m1', 'Hel')), own)).toMatchObject([
        { runId: 'r1', contextId: 'mine' },
        { runId: 'r1', contextId: 'mine' },
      ]);
    });

    test('does not take the end of the last run for that of the new one', () => {
      const before = follow(historyOf(inRun('r1', user('Hi'), answer('m1', 'Hello.'))));
      const asked = applyChatEvent(before, user('And?'));

      const late = applyChatEvent(asked, historyOf(inRun('r1', failed))[0] as StoredChatEvent);
      expect(late).toBe(asked);
      expect(follow(streamed('r2', delta('m2', 'Wel')), late)).toMatchObject([
        { runId: 'r1' },
        { runId: 'r1' },
        { runId: 'r2' },
        { runId: 'r2' },
      ]);
    });

    test('does not show there what a sub-agent says', () => {
      const calls = step('m1', says('', call('a')));
      const child = inChild('c1', 'r1/a', step('s1', says('Private.')), answer('s2', 'Words.'));
      const messages = follow(
        [...streamed('r1', calls), ...child, ...streamed('r1', finished('a', 1))],
        sent,
      );

      expect(messages[1]?.parts).toMatchObject([
        { toolCallId: 'a', state: 'done', messages: [{ status: 'done' }] },
      ]);
    });

    test('changes nothing for an event that says nothing new', () => {
      const asked = follow(
        historyOf(
          inRun('r1', user('Hi'), step('m1', says('', call('a'), call('b'))), asks('a', 'b')),
        ),
      );
      const decided = [decides('a', true), decides('b', false)].reduce(applyChatEvent, asked);

      // The run of the first decision had nothing to do: that of the second one goes on.
      const first = streamed('r2', decides('a', true), {
        name: 'm4trix:run.completed',
        payload: {},
      });
      expect(follow(first, decided)).toBe(decided);
      expect(follow(streamed('r3', decides('b', false), failed), decided)[1]).toMatchObject({
        runId: 'r3',
        status: 'failed',
      });
    });

    test('knows the run that goes on after a decision', () => {
      const asked = follow(
        historyOf(inRun('r1', user('Hi'), step('m1', says('', call('a'))), asks('a'))),
      );
      const decided = applyChatEvent(asked, decides('a', true));

      expect(decided[1]).toMatchObject({ status: 'running', contextId: 'chat' });
      expect(decided[1]).not.toHaveProperty('runId');
      const ends = follow(streamed('r2', failed), decided);
      expect(ends[1]).toMatchObject({ status: 'failed', runId: 'r2' });
      expect(callsIn(ends).a).toMatchObject({ state: 'outcome-unknown' });
      // The stream may have the decision as well.
      const told = follow(streamed('r2', decides('a', true), finished('a', 1)), decided);
      expect(told[1]).toMatchObject({ status: 'running', runId: 'r2' });
      expect(callsIn(told).a).toMatchObject({ state: 'done', approved: true });
    });

    test('gives way to the decision that was first', () => {
      const asked = follow(
        historyOf(
          inRun('r1', user('Hi'), step('m1', says('', call('a'), call('b'))), asks('a', 'b')),
        ),
      );
      const [yes, no] = [decides('a', true), decides('a', false, 'mine')];
      const first = decides('a', false, 'theirs');
      const stateAfter = (guess: Unbound, ...events: Unbound[]) =>
        callsIn(follow(streamed('r2', ...events), applyChatEvent(asked, guess))).a;

      expect(stateAfter(yes)).toMatchObject({ state: 'approved', reason: 'large' });
      expect(stateAfter(yes, first)).toMatchObject({ state: 'refused', reason: 'theirs' });
      expect(stateAfter(no, first)).toMatchObject({ state: 'refused', reason: 'theirs' });
      expect(stateAfter(no, yes)).toMatchObject({ state: 'approved', approved: true });
      expect(stateAfter(no, yes)).not.toHaveProperty('reason');
      // It is no guess any more, so one that comes later is too late.
      expect(stateAfter(yes, first, yes)).toMatchObject({ state: 'refused', reason: 'theirs' });
    });
  });

  describe('with the events of runs that tool calls began', () => {
    const calls = inRun('r1', user('Hi'), step('m1', says('', call('a'), call('b'))));
    const partOf = (messages: ReadonlyArray<ChatMessage>, id: string) => callsIn(messages)[id];
    const task = { name: 'chat.task.research', payload: { text: 'Dig' } };
    const callsX = says('', call('x'));

    test('shows what a sub-agent says and does in the call it works for', () => {
      const events = historyOf(
        calls,
        inChild('c1', 'r1/a', task, delta('s1', 'Loo')),
        inChild('c2', 'r1/b', task, step('s2', says('Looking.', call('x')))),
        inChild('c1', 'r1/a', delta('s1', 'king')),
        inChild('c2', 'r1/b', finished('x', 1), answer('s3', 'Found.')),
        inRun('r1', finished('b', 'Found.')),
      );
      const messages = follow(events);

      expect(partOf(messages, 'a')).toMatchObject({
        state: 'running',
        messages: [
          {
            role: 'assistant',
            status: 'running',
            runId: 'c1',
            contextId: 'chat/m4trix:child/a/c1',
            parts: [{ type: 'text', text: 'Looking', streaming: true }],
          },
        ],
      });
      expect(partOf(messages, 'b')).toMatchObject({
        state: 'done',
        output: 'Found.',
        messages: [
          {
            status: 'done',
            parts: [
              { type: 'text', text: 'Looking.' },
              { type: 'tool-call', toolCallId: 'x', state: 'done' },
              { type: 'text', text: 'Found.' },
            ],
          },
        ],
      });
      // That is live only. Without it, a page that is loaded shows the same.
      const own = events.filter(({ meta }) => meta.contextId === 'chat');
      expect(withoutSubAgents(messages)).toEqual(chatMessages(conversationOf(own)));
      expect(chatMessages(conversationOf(own))).toEqual(follow(own));
    });

    test('shows several at work in one call next to each other, each in a message of its own', () => {
      const working = follow(
        historyOf(
          calls,
          inChild('c1', 'r1/a', task, delta('s1', 'Cats ')),
          inChild('c2', 'r1/a', task, step('t1', says('Looking.', call('x')))),
          inChild('c1', 'r1/a', delta('s1', 'purr.')),
          inChild('c2', 'r1/a', delta('t2', 'Dogs')),
          inChild('c1', 'r1/a', answer('s1', 'Cats purr.')),
          // What another one did under the same id, or its end, is not theirs.
          inChild('c3', 'r1/a', step('t1', says('Me too.', call('x'))), finished('x', 1), failed),
        ),
      );
      const messages = partOf(working, 'a')?.messages ?? [];

      expect(messages).toMatchObject([
        { runId: 'c1', status: 'done', parts: [{ text: 'Cats purr.' }] },
        {
          runId: 'c2',
          status: 'running',
          parts: [{ text: 'Looking.' }, { state: 'running' }, { text: 'Dogs', streaming: true }],
        },
        { runId: 'c3', status: 'failed', parts: [{ text: 'Me too.' }, { state: 'done' }] },
      ]);
      // Good for keys, as all ids are.
      expect(new Set(messages.map(({ id }) => id)).size).toBe(3);

      // None is left at work when the call fails.
      const over = partOf(applyChatEvent(working, finished('a', 'Too long.', true)), 'a');
      expect(over?.messages).toMatchObject([
        { status: 'done' },
        { status: 'failed', parts: [{ text: 'Looking.' }, { state: 'outcome-unknown' }] },
        { status: 'failed' },
      ]);
    });

    test('shows a sub-agent of a sub-agent in the call of that one', () => {
      const messages = follow(
        historyOf(
          calls,
          inChild('c1', 'r1/a', task, step('s1', says('', call('x')))),
          inChild('d1', 'c1/x', task, answer('g1', 'Deep.')),
        ),
      );
      const [reply] = partOf(messages, 'a')?.messages ?? [];

      expect(callsIn(reply ? [reply] : []).x?.messages).toMatchObject([
        { status: 'done', parts: [{ text: 'Deep.' }] },
      ]);
    });

    test('never takes what one says for the chat, whatever the page knows', () => {
      const [, said] = inChild('c1', 'r1/a', task, answer('s1', 'Private.'));
      const sent = applyChatEvent([], user('Hi'));

      expect(applyChatEvent([], said as StoredChatEvent)).toEqual([]);
      expect(applyChatEvent(sent, said as StoredChatEvent)).toBe(sent);
    });

    test('goes on from a page that was loaded in the middle', () => {
      const loaded = chatMessages(conversationOf(historyOf(calls)));
      const messages = follow(
        historyOf(inChild('c1', 'r1/a', finished('x', 1), answer('s2', 'Found.'))),
        loaded,
      );

      expect(partOf(messages, 'a')?.messages).toMatchObject([{ parts: [{ text: 'Found.' }] }]);
    });

    test('shows nothing twice when a stream that goes on sends a sub-agent from its beginning', () => {
      const stored = historyOf(
        inChild('c1', 'r1/a', task, step('s1', says('Looking.', call('x'))), finished('x', 1)),
      );
      const before = follow([...historyOf(calls), ...stored]);

      expect(stored.reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, before)).toBe(before);
      // Half a message is replaced by the whole one.
      const streaming = follow([...historyOf(calls), ...inChild('c1', 'r1/a', delta('s1', 'Loo'))]);
      expect(partOf(follow(stored, streaming), 'a')?.messages).toMatchObject([
        { parts: [{ text: 'Looking.' }, { toolCallId: 'x', state: 'done' }] },
      ]);
    });

    test('says that a sub-agent failed, and not that the turn did', () => {
      const messages = follow(
        historyOf(calls, inChild('c1', 'r1/a', task, step('s1', says('Hm.')), failed)),
      );

      expect(messages[1]).toMatchObject({ status: 'running' });
      expect(partOf(messages, 'a')?.messages).toMatchObject([{ status: 'failed' }]);
    });

    test('leaves no sub-agent at work for a call that failed or was cut off', () => {
      // A stream with a list of `events` may not have the end of a child run.
      const child = inChild(
        'c1',
        'r1/a',
        task,
        step('s1', says('', call('x'))),
        delta('s2', 'Loo'),
      );
      const deeper = inChild('d1', 'c1/x', task, step('g1', says('Deep.')), delta('g2', 'Dee'));
      const working = follow(historyOf(calls, child, deeper));
      const statesIn = (messages: ReadonlyArray<ChatMessage>) => {
        const outer = partOf(messages, 'a');
        const inner = callsIn(outer?.messages ?? []).x;
        return [outer, inner].flatMap((part) => {
          const [reply] = part?.messages ?? [];
          return [part?.state, reply?.role === 'assistant' ? reply.status : undefined];
        });
      };

      expect(statesIn(working)).toEqual(['running', 'running', 'running', 'running']);
      const ends = [finished('a', 'It stopped.', true), ...historyOf(inRun('r1', cancelled))];
      const [failure, cutOff] = ends.map((end) => applyChatEvent(working, end));
      const isLeft = ['outcome-unknown', 'unfinished'];
      expect(statesIn(failure ?? [])).toEqual(['failed', 'failed', ...isLeft]);
      expect(statesIn(cutOff ?? [])).toEqual([...isLeft, ...isLeft]);
      expect(JSON.stringify([failure, cutOff])).not.toMatch('streaming');
      // It stays like that when the turn is followed again.
      expect(follow(historyOf(calls, child, deeper), failure)).toEqual(failure);
    });

    test('keeps what a sub-agent said to its end, whatever became of the call', () => {
      const done = follow(historyOf(calls, inChild('c1', 'r1/a', task, answer('s1', 'Here.'))));
      const said = partOf(done, 'a')?.messages;

      expect(said).toMatchObject([{ status: 'done' }]);
      for (const isError of [true, false]) {
        const after = partOf(applyChatEvent(done, finished('a', 1, isError)), 'a')?.messages;
        expect(after).toHaveLength(1);
        expect(after?.[0]).toBe(said?.[0]);
      }
    });

    test('has no messages for one that has said nothing, or took it back', () => {
      const writing = follow(historyOf(calls, inChild('c1', 'r1/a', task, delta('s1', 'Loo'))));
      const [restart] = inChild('c1', 'r1/a', MessageDiscarded.make({ messageId: 's1' }));

      expect(partOf(writing, 'a')).toHaveProperty('messages');
      expect(partOf(applyChatEvent(writing, restart), 'a')).not.toHaveProperty('messages');
    });

    describe('that go on without them', () => {
      const begun = finished('a', 'It has begun.');
      const ofIt = (...events: Unbound[]) => inDetached('d1', 'a', task, ...events);

      test('shows what one says in the call that began it, also when the turn is over', () => {
        const events = historyOf(
          calls,
          inRun('r1', begun, finished('b', 1), answer('m2', 'I have begun it.')),
          inRun('r1', { name: 'm4trix:run.completed', payload: {} }),
          ofIt(delta('s1', 'Loo')),
          inRun('r2', user('And?'), delta('n1', 'It ')),
          ofIt(answer('s1', 'Looked.')),
        );
        const isLater = ({ meta }: StoredChatEvent) => meta?.runId === 'r2';
        const working = follow(events.slice(0, events.findIndex(isLater)));
        expect(working).toHaveLength(2);
        expect(working[1]).toMatchObject({ status: 'done' });
        expect(partOf(working, 'a')).toMatchObject({
          state: 'done',
          messages: [{ runId: 'd1', status: 'running', parts: [{ text: 'Loo', streaming: true }] }],
        });
        // The next turn changes nothing about it, and gets nothing of it.
        const next = follow(events.slice(events.findIndex(isLater)), working);
        expect(next.slice(2)).toMatchObject([{ role: 'user' }, { parts: [{ text: 'It ' }] }]);
        expect(partOf(next, 'a')?.messages).toMatchObject([
          { status: 'done', parts: [{ text: 'Looked.' }] },
        ]);
      });

      test('shows a sub-agent that one has begun in the call of that one', () => {
        const messages = follow(
          historyOf(
            calls,
            inRun('r1', begun),
            ofIt(step('s1', callsX)),
            inChild('e1', 'd1/x', task, answer('g1', 'Deep.')),
          ),
        );
        const [reply] = partOf(messages, 'a')?.messages ?? [];
        expect(callsIn(reply ? [reply] : []).x?.messages).toMatchObject([
          { status: 'done', parts: [{ text: 'Deep.' }] },
        ]);
      });

      test('shows that one goes on when only its call was cut short', () => {
        const [before, after] = [ofIt(delta('s1', 'Loo')), ofIt(answer('s1', 'Looked.'))];
        for (const end of [finished('a', 'Too long.', true), cancelled]) {
          const messages = follow(historyOf(calls, before, inRun('r1', end), after));
          expect(partOf(messages, 'a')?.messages).toMatchObject([{ parts: [{ text: 'Looked.' }] }]);
          const again = follow(historyOf(calls, inRun('r1', end), after));
          expect(partOf(again, 'a')?.messages).toMatchObject([
            { status: 'done', parts: [{ text: 'Looked.' }] },
          ]);
        }
      });

      test('never takes what one says for the chat, but where it is all that is read', () => {
        const [, said] = ofIt(answer('s1', 'Private.')) as [unknown, StoredChatEvent];
        const sent = applyChatEvent([], user('Hi'));
        const other = follow(historyOf(inRun('r1', user('Hi'), answer('m1', 'Hello.'))));

        expect(applyChatEvent(sent, said)).toBe(sent);
        expect(applyChatEvent(other, said)).toBe(other);

        // The conversation of the run itself is a chat like any other.
        const own = historyOf(ofIt(user('Dig'), answer('s1', 'Dug.')), ofIt(user('More?')));
        expect(follow(own)).toMatchObject([
          { role: 'user', parts: [{ text: 'Dig' }] },
          { role: 'assistant', status: 'done', parts: [{ text: 'Dug.' }] },
          { role: 'user', parts: [{ text: 'More?' }] },
        ]);
      });
    });

    test('changes nothing for any other run', () => {
      const messages = follow(historyOf(calls));
      const other = (contextId: string | undefined, parentRunId?: string) => ({
        ...answer('o1', 'Not here.'),
        meta: { runId: 'o1', contextId, parentRunId },
      });

      const child = (id: string) => `${childContextPrefix('chat')}${id}`;
      // One that code began has no call to be shown in.
      const others = ['elsewhere', 'a/c1', child('c1'), child('a_1/c1'), child('nobody/c1')];
      for (const contextId of [...others, undefined]) {
        expect(applyChatEvent(messages, other(contextId, 'r1'))).toBe(messages);
      }
      expect(applyChatEvent(messages, inChild('c1', 'r1/a', task)[0] as StoredChatEvent)).toBe(
        messages,
      );
      // In the same conversation, what it says is a part of the chat.
      expect(applyChatEvent(messages, other('chat', 'r1'))).toMatchObject([
        ...messages,
        { runId: 'o1', status: 'done' },
      ]);
    });
  });

  test('takes a user message without an id', () => {
    expect(applyChatEvent([], user('Hi'))).toMatchObject([{ id: 'message-1', role: 'user' }]);
    expect(applyChatEvent([], { ...user('Hi'), meta: { runId: 'r1' } })).toMatchObject([
      { id: 'r1' },
    ]);
  });
});
