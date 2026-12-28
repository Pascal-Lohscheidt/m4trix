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
import { Conversation, stepsSoFar, toolCallsOf } from './conversation.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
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
const request = (...ids: string[]) =>
  ApprovalRequested.make({
    calls: ids.map((toolCallId) => ({ toolCallId, toolName: 'refund', input: { id: toolCallId } })),
  });
const decide = (toolCallId: string, approved: boolean, reason?: string) =>
  ApprovalDecided.make({ toolCallId, approved, reason });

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

  test('counts the steps since the user wrote, also when a decision continues in another run', () => {
    const history = historyOf(
      inRun('r1', user('Hi'), step('m1', 'a'), step('m2', 'b'), request('b')),
      inRun('r2', decide('b', true), step('m3', 'c'), user('And?'), step('m4', 'd')),
      inRun('r3', user('Next'), step('m5', 'e')),
    );
    const { segments } = conversationOf(history);

    expect(segments.flatMap(({ data }) => (data.kind === 'step' ? [data.number] : []))).toEqual([
      1, 2, 3, 1, 1,
    ]);
    expect(stepsSoFar(segments, 'r3')).toBe(1);
    expect(stepsSoFar(segments.slice(0, 5), 'r2')).toBe(0);
    expect(stepsSoFar(segments, 'r4')).toBe(1);
    expect(stepsSoFar([], 'r1')).toBe(0);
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
    expect(segments.map(({ data }) => (data.kind === 'step' ? data.number : 0))).toEqual([
      0, 1, 2, 0, 0, 1, 0,
    ]);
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

  test('does not count the steps of a turn that goes on at the same time', () => {
    const history = historyOf(
      inRun('r1', user('Hi'), step('m1', 'a')),
      inRun('r2', user('Quick question')),
      inRun('r1', step('m2', 'b')),
      inRun('r2', step('m3', 'c')),
    );
    const { segments } = conversationOf(history);

    expect(segments.flatMap(({ data }) => (data.kind === 'step' ? [data.number] : []))).toEqual([
      1, 2, 1,
    ]);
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
