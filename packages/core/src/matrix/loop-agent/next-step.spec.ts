import { describe, expect, test } from 'vitest';
import {
  call,
  conversationOf,
  historyOf,
  inRun,
  type StoredChatEvent,
  says,
  type Unbound,
} from '../chat/chat-history.spec-helper.js';
import type { ConversationState } from '../chat/conversation.js';
import { ANSWER_TOOL_NAME } from '../chat/event-names.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  UserMessage,
} from '../chat/events.js';
import { nextStep, turnOf } from './next-step.js';

const user = (text = 'Hi') => UserMessage.make({ text });
const step = (messageId: string, ...ids: string[]) =>
  AssistantStep.make({ messageId, message: says('', ...ids.map((id) => call(id))) });
const answer = (messageId: string) =>
  AssistantMessage.make({ messageId, text: 'Done.', message: says('Done.') });
const result = (toolCallId: string, isError?: boolean) =>
  ToolFinished.make({ toolCallId, toolName: 'refund', output: 'ok', isError });
const request = (...ids: string[]) =>
  ApprovalRequested.make({
    calls: ids.map((toolCallId) => ({ toolCallId, toolName: 'refund', input: { shown: true } })),
  });
const decide = (toolCallId: string, approved: boolean) =>
  ApprovalDecided.make({ toolCallId, approved });

const runs = (...all: Unbound[][]): StoredChatEvent[] =>
  historyOf(...all.map((events, index) => inRun(`r${index + 1}`, ...events)));

/** What the run that the event `eventId` started does next. */
const nextOf = (history: StoredChatEvent[], eventId: string, maxSteps = 50) => {
  const trigger = history.find(({ meta }) => meta.eventId === eventId);
  if (!trigger) throw new Error(`no event ${eventId}`);
  return nextStep(turnOf(conversationOf(history), trigger.meta), maxSteps);
};

describe('nextStep', () => {
  test('calls the model for a user message, and once all results are there', () => {
    expect(nextOf(runs([user()]), 'e1')).toEqual({ kind: 'call-model', callsLeft: 50 });
    expect(nextOf(runs([user(), step('m1', 'a'), result('a')]), 'e1')).toEqual({
      kind: 'call-model',
      callsLeft: 49,
    });
  });

  test('runs the calls of a step that have no result', () => {
    expect(nextOf(runs([user(), step('m1', 'a', 'b'), result('a')]), 'e1')).toEqual({
      kind: 'run-calls',
      calls: [{ call: call('b') }],
    });
  });

  test('does nothing once there is an answer', () => {
    expect(nextOf(runs([user(), answer('m1')]), 'e1')).toEqual({ kind: 'nothing' });
  });

  test('says which model call is the last one, over all runs of a turn', () => {
    const turn = [user(), step('m1', 'a'), result('a')];
    expect(nextOf(runs(turn), 'e1', 2)).toMatchObject({ callsLeft: 1 });
    expect(nextOf(runs(turn), 'e1', 3)).toMatchObject({ callsLeft: 2 });
    expect(nextOf(runs([user()]), 'e1', 1)).toMatchObject({ callsLeft: 1 });

    const decided = runs(
      [...turn, step('m2', 'b'), request('b')],
      [decide('b', true), result('b')],
    );
    expect(nextOf(decided, 'e6', 3)).toMatchObject({ kind: 'call-model', callsLeft: 1 });
    expect(nextOf(decided, 'e6', 4)).toMatchObject({ kind: 'call-model', callsLeft: 2 });
  });

  describe('of calls that need an approval', () => {
    const asked = [user(), step('m1', 'a', 'b', 'c'), result('c'), request('a', 'b')];

    test('asks for those that are open', () => {
      const open = { kind: 'ask', calls: [{ toolCallId: 'a' }, { toolCallId: 'b' }] };
      expect(nextOf(runs(asked), 'e1')).toMatchObject(open);
      expect(nextOf(runs(asked, [decide('a', true)]), 'e5')).toEqual({
        kind: 'ask',
        calls: [{ toolCallId: 'b', toolName: 'refund', input: { shown: true } }],
      });
    });

    test('runs the approved ones, with the input that was shown, once all are decided', () => {
      const all = runs(asked, [decide('a', true)], [decide('b', false)]);
      expect(nextOf(all, 'e6')).toEqual({
        kind: 'run-calls',
        calls: [{ call: call('a'), approved: { toolName: 'refund', input: { shown: true } } }],
      });
      const refused = runs(asked, [decide('a', false)], [decide('b', false)]);
      expect(nextOf(refused, 'e6')).toMatchObject({ kind: 'call-model' });
    });

    test('goes on in one run only when the decisions come at once', () => {
      const both = runs(asked, [decide('a', true)], [decide('b', true)]);
      expect(nextOf(both, 'e5')).toEqual({ kind: 'nothing' });
      expect(nextOf(both, 'e6')).toMatchObject({ kind: 'run-calls' });
    });

    test('does nothing about a call that is unknown, decided, or that the user left', () => {
      expect(nextOf(runs(asked, [decide('nobody', true)]), 'e5')).toEqual({ kind: 'nothing' });
      const twice = runs(asked, [decide('a', true), decide('b', true)], [decide('b', false)]);
      expect(nextOf(twice, 'e7')).toEqual({ kind: 'nothing' });
      const left = runs(asked, [user('Never mind')], [decide('a', true)]);
      expect(nextOf(left, 'e6')).toEqual({ kind: 'nothing' });
      expect(nextOf(left, 'e5')).toMatchObject({ kind: 'call-model' });
    });
  });

  test('leaves two runs of a conversation their own work', () => {
    const history = historyOf(
      inRun('r1', user('One'), step('m1', 'a')),
      inRun('r2', user('Two'), step('m2', 'b')),
      inRun('r1', result('a')),
    );
    const [first, second] = [1, 3].map((at) => history[at - 1] as StoredChatEvent);

    expect(nextOf(history, 'e1')).toMatchObject({ kind: 'call-model' });
    expect(nextOf(history, 'e3')).toMatchObject({
      kind: 'run-calls',
      calls: [{ call: call('b') }],
    });
    const ids = (event: StoredChatEvent | undefined) =>
      turnOf(conversationOf(history), event?.meta as never)?.conversation.segments.map(
        ({ id }) => id,
      );
    expect(ids(first)).toEqual(['e1', 'm1']);
    expect(ids(second)).toEqual(['e1', 'm1', 'e3', 'm2']);
  });

  test('goes on where a summary took the user message with it', () => {
    const { segments } = conversationOf(runs([user(), step('m1', 'a')]));
    const compacted: ConversationState = { summary: 'They said hi.', segments: segments.slice(1) };
    const turn = turnOf(compacted, { eventId: 'e1', runId: 'r1' });

    expect(nextStep(turn, 50)).toMatchObject({ kind: 'run-calls' });
    expect(turnOf(compacted, { eventId: 'e9', runId: 'r9' })).toBeUndefined();
  });

  test('gives up after three answers that are not of the wanted type', () => {
    const typed = (messageId: string, ...others: string[]) =>
      AssistantStep.make({
        messageId,
        message: says(
          '',
          { ...call(messageId), toolName: ANSWER_TOOL_NAME },
          ...others.map((id) => call(id)),
        ),
      });
    const text = AssistantStep.make({ messageId: 'm2', message: says('4'), followUp: 'Use it.' });
    const two = [user(), typed('m1'), result('m1', true), text];

    expect(nextOf(runs(two), 'e1')).toMatchObject({ kind: 'call-model' });
    // Next to other calls it was only too early.
    const early = [...two, typed('m3', 'a'), result('m3', true), result('a')];
    expect(nextOf(runs(early), 'e1')).toMatchObject({ kind: 'call-model' });
    const three = [...early, typed('m4'), result('m4', true)];
    expect(nextOf(runs(three), 'e1')).toEqual({ kind: 'give-up', problem: 'ok' });
    const wrote = [user(), text, text, text];
    expect(nextOf(runs(wrote), 'e1')).toMatchObject({ problem: 'It wrote text instead.' });
    // The next turn starts from zero.
    expect(nextOf(runs(three, [user('Again')]), 'e10')).toMatchObject({ kind: 'call-model' });
  });
});
