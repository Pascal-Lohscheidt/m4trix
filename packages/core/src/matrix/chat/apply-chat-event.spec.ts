import { describe, expect, test } from 'vitest';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { applyChatEvent } from './apply-chat-event.js';
import {
  call,
  conversationOf,
  historyOf,
  inChild,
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
    expect(left[1]).toMatchObject({ status: 'interrupted' });
    expect(callsIn(left).a?.state).toBe('done');
    expect(callsIn(left).b?.state).toBe('interrupted');

    const late = shows(turn, [user('Never mind'), finished('b', 2)]);
    expect(callsIn(late).b).toMatchObject({ state: 'done', output: 2 });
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
        b: { state: 'interrupted' },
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
      // An agent of your own may try again in the same turn.
      expect(shows([user('Hi'), end], [answer('m1', 'Hello.')])[1]).toMatchObject({
        id: 'e1:reply',
        status: 'done',
      });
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
      expect(callsIn(shows(asked, [decides('a', true), end])).a?.state).toBe('interrupted');
    });

    test('mean the newest run where no user has written', () => {
      expect(shows([step('m1', says('One.'))], [step('m2', says('Two.')), end])).toMatchObject([
        { id: 'reply', runId: 'r2', status },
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
    expect(shows([user('Hi'), answer('m1', ''), silent])).toHaveLength(1);
    const writing = [user('Hi'), answer('m1', ''), silent, delta('m3', 'Hel')];
    expect(follow(historyOf(inRun('r1', ...writing, cancelled)))).toEqual(
      shows([user('Hi'), answer('m1', ''), silent, cancelled]),
    );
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
      expect(messages[1]).toMatchObject({ status: 'interrupted' });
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

  test('does not show an old answer again', () => {
    const events = historyOf(
      inRun('r1', user('Hi'), delta('m1', 'One'), answer('m1', 'One.')),
      inRun('r2', user('And?'), answer('m2', 'Two.')),
    );
    const messages = follow(events);

    for (const old of events.slice(1, 3)) expect(applyChatEvent(messages, old)).toBe(messages);
  });

  describe('with the events of runs that tool calls began', () => {
    const calls = inRun('r1', user('Hi'), step('m1', says('', call('a'), call('b'))));
    const partOf = (messages: ReadonlyArray<ChatMessage>, id: string) => callsIn(messages)[id];
    const task = { name: 'chat.task.research', payload: { text: 'Dig' } };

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
            contextId: 'a/c1',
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

    test('changes nothing for any other run', () => {
      const messages = follow(historyOf(calls));
      const other = (contextId: string | undefined, parentRunId?: string) => ({
        ...answer('o1', 'Not here.'),
        meta: { runId: 'o1', contextId, parentRunId },
      });

      // One that code began has no call to be shown in.
      for (const contextId of ['elsewhere', 'a_1/c1', 'nobody/c1', undefined]) {
        expect(applyChatEvent(messages, other(contextId, 'r1'))).toBe(messages);
      }
      expect(applyChatEvent(messages, inChild('c1', 'r1/a', task)[0] as StoredChatEvent)).toBe(
        messages,
      );
      // In the same conversation, what it says is a part of the chat.
      expect(applyChatEvent(messages, other('chat', 'r1'))[1]).toMatchObject({ status: 'done' });
    });
  });

  test('takes a user message without an id', () => {
    expect(applyChatEvent([], user('Hi'))).toMatchObject([{ id: 'message-1', role: 'user' }]);
    expect(applyChatEvent([], { ...user('Hi'), meta: { runId: 'r1' } })).toMatchObject([
      { id: 'r1' },
    ]);
  });
});
