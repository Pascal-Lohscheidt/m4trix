import { describe, expect, test } from 'vitest';
import {
  asks,
  call,
  conversationOf,
  historyOf,
  inRun,
  saidFor,
  says,
} from './chat-history.spec-helper.js';
import { Conversation, callsSoFar, toolCallsOf } from './conversation.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  TaskFinished,
  TextDelta,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from './events.js';

const user = (text: string) => UserMessage.make({ text });
const step = (messageId: string, ...ids: string[]) =>
  AssistantStep.make({ messageId, message: says('', ...ids.map((id) => call(id))) });
const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });
const result = (toolCallId: string, output: unknown) =>
  ToolFinished.make({ toolCallId, toolName: 'refund', output });
const over = (toolCallId: string) =>
  TaskFinished.make({ toolCallId, toolName: 'refund', output: 'Found.' });
const request = (...ids: string[]) =>
  ApprovalRequested.make({
    calls: ids.map((toolCallId) => ({ toolCallId, toolName: 'refund', input: { id: toolCallId } })),
  });
const decide = (toolCallId: string, approved: boolean, reason?: string) =>
  ApprovalDecided.make({ toolCallId, approved, reason });

/** Which call of the model each entry says it comes from: 0 for the messages of the user. */
const numbersIn = ({ segments }: ReturnType<typeof conversationOf>) =>
  segments.map(({ data }) => (data.kind === 'user' ? 0 : data.number));

/** The step with this id, as the conversation holds it. */
const stepOf = (conversation: ReturnType<typeof conversationOf>, id: string) => {
  const data = conversation.segments.find((segment) => segment.id === id)?.data;
  if (data?.kind !== 'step') throw new Error(`no step ${id}`);
  return data;
};

describe('Conversation', () => {
  test('is what was said: user messages, steps with their results, answers', () => {
    const conversation = conversationOf(
      historyOf(
        inRun(
          'r1',
          user('Hi'),
          TextDelta.make({ messageId: 'm1', text: 'Let' }),
          step('m1', 'a', 'b'),
          ToolStarted.make({ toolCallId: 'a', toolName: 'refund' }),
          result('b', 2),
          result('a', 1),
          answer('m2', 'Done.'),
        ),
        inRun('r2', user('Thanks')),
      ),
    );

    expect(conversation.segments.map(({ id, data }) => [id, data.kind, data.runId])).toEqual([
      ['e1', 'user', 'r1'],
      ['m1', 'step', 'r1'],
      ['m2', 'answer', 'r1'],
      ['e8', 'user', 'r2'],
    ]);
    expect(stepOf(conversation, 'm1').results.map(({ toolCallId }) => toolCallId)).toEqual([
      'b',
      'a',
    ]);
  });

  test('gives a result to the newest step with that call, and the first one counts', () => {
    const conversation = conversationOf(
      historyOf(
        inRun(
          'r1',
          user('Hi'),
          step('m1', 'a'),
          result('a', 'first'),
          step('m2', 'a'),
          result('a', 'second'),
          result('a', 'again'),
          result('nobody', 'asked'),
        ),
      ),
    );

    expect(stepOf(conversation, 'm1').results).toMatchObject([{ output: 'first' }]);
    expect(stepOf(conversation, 'm2').results).toMatchObject([{ output: 'second' }]);
  });

  test('has the ids of the provider, and what an answer says about itself', () => {
    const own = { ...call('a'), providerCallId: 'refund:0' };
    const message = says('', own);
    const conversation = conversationOf(
      historyOf(
        inRun(
          'r1',
          user('Hi'),
          AssistantStep.make({ messageId: 'm1', message, stopped: 'length', leftOut: 'files' }),
        ),
      ),
    );

    expect(stepOf(conversation, 'm1')).toMatchObject({ stopped: 'length', leftOut: 'files' });
    expect(toolCallsOf(stepOf(conversation, 'm1').message)).toMatchObject([
      { toolCallId: 'a', providerCallId: 'refund:0' },
    ]);
  });

  test('has a step that was the answer after all as the answer, in its place', () => {
    const first = [user('Hi'), step('m1', 'a'), result('a', 1)];
    const said = AssistantStep.make({
      messageId: 'm2',
      message: says('Four.'),
      tokens: 12,
      unread: 'gone',
    });
    const whole = { messageId: 'm2', text: 'Four.', message: says('Four.'), tokens: 12 };
    const { segments } = conversationOf(
      historyOf(inRun('r1', ...first), saidFor('r1', 'e1', said, AssistantMessage.make(whole))),
    );
    expect(segments).toHaveLength(3);
    expect(segments[2]).toEqual({
      id: 'm2',
      data: {
        kind: 'answer',
        runId: 'r1',
        contextId: 'chat',
        causationId: 'e1',
        number: 2,
        message: says('Four.'),
        text: 'Four.',
        tokens: 12,
      },
    });
  });

  describe('counts the calls of the model since the user wrote', () => {
    test('also when a decision continues in another run', () => {
      const conversation = conversationOf(
        historyOf(
          inRun('r1', user('Hi'), step('m1', 'a'), step('m2', 'b'), request('b')),
          inRun('r2', decide('b', true), step('m3', 'c'), user('And?'), answer('m4', 'Yes.')),
          inRun('r3', user('Next'), step('m5', 'e')),
        ),
      );
      expect(numbersIn(conversation)).toEqual([0, 1, 2, 3, 0, 1, 0, 1]);

      const { segments } = conversation;
      expect(callsSoFar(segments, 'r3')).toBe(1);
      expect(callsSoFar(segments.slice(0, 5), 'r2')).toBe(0);
      expect(callsSoFar(segments, 'r4')).toBe(1);
      expect(callsSoFar([], 'r1')).toBe(0);
    });

    test('and goes on when the agent tells what came of its tasks', () => {
      const conversation = conversationOf(
        historyOf(
          inRun('r1', user('Hi'), step('m1', 'a', 'b'), over('a'), answer('m2', 'Begun.')),
          inRun('r2', over('b'), step('m3', 'c', 'd'), answer('m4', 'More.')),
          // Two at once: the model reads both in its next call.
          inRun('r3', over('c'), over('d'), step('m5', 'e'), user('And?'), answer('m6', 'Yes.')),
          inRun('r4', over('e'), answer('m7', 'Told.')),
        ),
      );
      expect(numbersIn(conversation)).toEqual([0, 1, 1, 2, 2, 3, 4, 4, 4, 5, 0, 1, 1, 2]);
    });
  });

  test('has a step before the message that the model had not read for it', () => {
    const unread = (messageId: string, id: string) =>
      AssistantStep.make({ messageId, message: says('', call(messageId)), unread: id });
    const history = historyOf(
      inRun('r1', user('One'), step('m1', 'a'), user('Two'), user('Three'), unread('m2', 'e3')),
      inRun('r1', result('m2', 1), unread('m3', 'e9'), user('Four')),
    );
    const { segments } = conversationOf(history);

    expect(segments.map(({ id }) => id)).toEqual(['e1', 'm1', 'm2', 'e3', 'e4', 'm3', 'e8']);
    expect(numbersIn(conversationOf(history))).toEqual([0, 1, 2, 0, 0, 1, 0]);
    expect(stepOf(conversationOf(history), 'm2')).not.toHaveProperty('unread');
    expect(stepOf(conversationOf(history), 'm2').results).toHaveLength(1);
  });

  test('has an answer before the message that the model had not read for it, too', () => {
    const unread = (messageId: string, id: string) => ({
      ...answer(messageId, 'Done.'),
      payload: { ...answer(messageId, 'Done.').payload, unread: id },
    });
    const history = historyOf(
      inRun('r1', user('One'), user('Two'), user('Three'), unread('m1', 'e2'), unread('m2', 'e3')),
      // Somebody has seen to it by now, and nobody knows this one.
      inRun('r1', unread('m3', 'e2'), unread('m4', 'e9')),
    );
    const { segments } = conversationOf(history);

    expect(segments.map(({ id }) => id)).toEqual(['e1', 'm1', 'e2', 'm2', 'e3', 'm3', 'm4']);
    expect(segments[1]?.data).not.toHaveProperty('unread');
  });

  test('knows what another agent has asked, and for which event something was said', () => {
    // What comes of a question has its correlation, too.
    const caused = asks('r1', 'q', user('And?')).map(({ meta, ...event }) => ({
      ...event,
      meta: { ...meta, eventId: 'e2' },
    }));
    const { segments } = conversationOf([
      ...asks('r1', 'q', user('What?')),
      ...caused,
      ...saidFor('r1', 'q', step('m1', 'a')),
      ...saidFor('r1', 'e2', answer('m2', 'This.')),
      ...inRun('r1', answer('m3', 'By hand.')),
    ]);

    expect(segments.filter(({ data }) => 'asked' in data).map(({ id }) => id)).toEqual(['q']);
    expect(segments[0]?.data).toMatchObject({ text: 'What?', asked: true });
    expect(
      segments.map(({ data }) => ('causationId' in data ? data.causationId : undefined)),
    ).toEqual([undefined, undefined, 'q', 'e2', undefined]);
  });

  test('does not count what is said in a turn that goes on at the same time', () => {
    const history = historyOf(
      inRun('r1', user('Hi'), step('m1', 'a'), request('a')),
      inRun('r2', decide('a', true)),
      inRun('r3', user('Quick question')),
      inRun('r2', step('m2', 'b')),
      inRun('r3', step('m3', 'c')),
      inRun('r2', answer('m4', 'Done.')),
    );
    expect(numbersIn(conversationOf(history))).toEqual([0, 1, 0, 2, 1, 3]);
  });

  describe('decisions', () => {
    const open = [user('Refund both'), step('m1', 'a', 'b'), request('a', 'b')];
    const decisionsAfter = (...events: Parameters<typeof inRun>[1][]) =>
      stepOf(
        conversationOf(historyOf(inRun('r1', ...open), inRun('r2', ...events))),
        'm1',
      ).approvals.map(({ decision }) => decision);

    test('belong to the call they are about, the first one counts', () => {
      expect(
        decisionsAfter(decide('b', false, 'too much'), decide('a', true), decide('b', true)),
      ).toEqual([{ approved: true }, { approved: false, reason: 'too much' }]);
    });

    test('leave behind which event decided last, one that changed nothing left out', () => {
      const decidedBy = (...events: Parameters<typeof inRun>[1][]) =>
        stepOf(conversationOf(historyOf(inRun('r1', ...open), inRun('r2', ...events))), 'm1')
          .decidedBy;

      expect(decidedBy()).toBeUndefined();
      expect(decidedBy(decide('b', false), decide('a', true))).toBe('e5');
      expect(decidedBy(decide('b', false), decide('b', true), decide('c', true))).toBe('e4');
    });

    test('about a call nobody asked about change nothing', () => {
      expect(decisionsAfter(decide('c', true))).toEqual([undefined, undefined]);
    });

    test('come too late once the user wrote something else', () => {
      expect(decisionsAfter(user('Never mind'), decide('a', true))).toEqual([undefined, undefined]);
    });

    test('still count when all that came after the calls is a step without a word', () => {
      expect(decisionsAfter(step('m2'), decide('a', true))).toEqual([
        { approved: true },
        undefined,
      ]);
    });

    test('come too late once their run has gone on without them', () => {
      const wentOn = [...open, step('m2', 'c')];
      const state = conversationOf(
        historyOf(inRun('r1', ...wentOn), inRun('r2', decide('a', true))),
      );

      expect(stepOf(state, 'm1').approvals.map(({ decision }) => decision)).toEqual([
        undefined,
        undefined,
      ]);
      // What another run says, such as a report, has nothing to do with them.
      expect(decisionsAfter(step('m2', 'c'), decide('a', true))).toEqual([
        { approved: true },
        undefined,
      ]);
    });

    test('survive that the calls are asked about again', () => {
      expect(decisionsAfter(decide('a', true), request('a', 'b'))).toEqual([
        { approved: true },
        undefined,
      ]);
    });

    test('about a call that has its result change nothing', () => {
      expect(decisionsAfter(result('a', 1), decide('a', true))).toEqual([undefined, undefined]);
    });
  });

  test('ignores a request for approval of a call it does not have, or that is over', () => {
    const conversation = conversationOf(
      historyOf(
        inRun('r1', user('Hi'), request('a'), step('m1', 'a', 'b'), result('a', 1), request('a')),
        inRun('r2', user('Go on'), request('b')),
      ),
    );

    expect(stepOf(conversation, 'm1').approvals).toEqual([]);
  });

  test('has an id for a user message without one', () => {
    const [event] = inRun('r1', user('Hi'));

    expect(Conversation.apply(Conversation.initialState(), event as never).segments[0]?.id).toBe(
      'r1',
    );
  });
});
