import { describe, expect, test } from 'vitest';
import {
  asks,
  call,
  conversationOf,
  historyOf,
  inRun,
  type StoredChatEvent,
  saidFor,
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
  TaskFinished,
  ToolFinished,
  ToolStarted,
  UserMessage,
} from '../chat/events.js';
import { doneIn, isOver, nextStep, type Trigger, turnOf } from './next-step.js';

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

const begun = (toolCallId: string) =>
  ToolFinished.make({
    toolCallId,
    toolName: 'research',
    output: 'It has begun.',
    background: true,
  });
const over = (toolCallId: string) =>
  TaskFinished.make({ toolCallId, toolName: 'research', output: 'Found.' });

const runs = (...all: Unbound[][]): StoredChatEvent[] =>
  historyOf(...all.map((events, index) => inRun(`r${index + 1}`, ...events)));

/** The event `eventId` as what begins a turn. */
const triggerIn = (history: StoredChatEvent[], eventId: string): Trigger => {
  const event = history.find(({ meta }) => meta.eventId === eventId);
  if (!event) throw new Error(`no event ${eventId}`);
  const { toolCallId: decides } = event.payload as { toolCallId: string };
  return { ...event.meta, ...(event.name === ApprovalDecided.name && { decides }) } as Trigger;
};

/** What the run that the event `eventId` started does next. */
const nextOf = (history: StoredChatEvent[], eventId: string, maxSteps = 50) =>
  nextStep(turnOf(conversationOf(history), triggerIn(history, eventId)), maxSteps);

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

  test('knows the calls of an answer that broke off, which may be half of what they should be', () => {
    const message = says('', call('a'));
    const cutOff = AssistantStep.make({ messageId: 'm1', message, stopped: 'length' });
    expect(nextOf(runs([user(), cutOff]), 'e1')).toEqual({
      kind: 'run-calls',
      calls: [{ call: call('a'), isCutOff: true }],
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
      // Also where that is one run: what it is at has nothing to do with the decision.
      const inOne = runs([...asked, user('Never mind'), step('m2', 'd'), decide('a', true)]);
      expect(nextOf(inOne, 'e7')).toEqual({ kind: 'nothing' });
      const later = [...asked, user('Hm'), step('m2', 'd'), request('d')];
      const both = runs([...later, decide('a', true), decide('d', true)]);
      expect(nextOf(both, 'e8')).toEqual({ kind: 'nothing' });
      expect(nextOf(both, 'e9')).toMatchObject({ kind: 'run-calls' });
    });
  });

  describe('when the user writes while the agent is at work', () => {
    const typed = (messageId: string) =>
      AssistantStep.make({
        messageId,
        message: says('', { ...call(messageId), toolName: ANSWER_TOOL_NAME }),
      });

    test('goes on with that, and has all of its steps for it', () => {
      const turn = [user(), step('m1', 'a'), result('a'), user('And?')];
      expect(nextOf(runs(turn), 'e1', 2)).toEqual({ kind: 'call-model', callsLeft: 2 });
      expect(nextOf(runs([...turn, step('m2', 'b'), result('b')]), 'e1', 2)).toMatchObject({
        callsLeft: 1,
      });
      // As many wrong answers as before, too.
      const wrong = [typed('m1'), result('m1', true), typed('m2'), result('m2', true)];
      const more = [user(), ...wrong, user('And?'), typed('m3'), result('m3', true)];
      expect(nextOf(runs(more), 'e1')).toMatchObject({ kind: 'call-model' });
    });

    test('runs the calls of the step before first, unless somebody was asked about one', () => {
      const early = [user(), step('m1', 'a'), user('And?')];
      expect(nextOf(runs(early), 'e1')).toMatchObject({ kind: 'run-calls' });
      expect(nextOf(runs([...early, result('a')]), 'e1')).toMatchObject({ kind: 'call-model' });

      const asked = [user(), step('m1', 'a', 'b'), request('a', 'b')];
      const instead = runs(asked, [decide('a', true), user('Never mind')]);
      expect(nextOf(instead, 'e4')).toEqual({ kind: 'call-model', callsLeft: 50 });
    });

    test('goes on from any of the decisions that one run has read', () => {
      const asked = [user(), step('m1', 'a', 'b'), request('a', 'b')];
      const both = runs(asked, [decide('a', true), decide('b', true)]);
      expect(nextOf(both, 'e4')).toMatchObject({ kind: 'run-calls', calls: [{}, {}] });
      expect(nextOf(both, 'e5')).toMatchObject({ kind: 'run-calls', calls: [{}, {}] });
    });

    test('has an answer that was only a step because of a message that never came', () => {
      const said = AssistantStep.make({ messageId: 'm1', message: says('Done.') });
      expect(nextOf(runs([user(), said]), 'e1')).toMatchObject({
        kind: 'answer',
        messageId: 'm1',
        step: { message: says('Done.') },
      });
      const cutOff = AssistantStep.make({
        messageId: 'm1',
        message: says('Do'),
        stopped: 'length',
      });
      expect(nextOf(runs([user(), cutOff]), 'e1')).toMatchObject({ kind: 'call-model' });
    });
  });

  describe('when a task in the background is over', () => {
    const turn = [user(), step('m1', 'a'), begun('a')];
    const report = [over('a')];

    test('has the model say something about it, with the calls that the user left it', () => {
      const own = runs([...turn, answer('m2')], report);
      expect(nextOf(own, 'e5', 4)).toEqual({ kind: 'call-model', callsLeft: 2 });
      // Always one more, so that the user hears of it.
      expect(nextOf(own, 'e5', 2)).toEqual({ kind: 'call-model', callsLeft: 1 });
      const again = runs([...turn, answer('m2')], [...report, step('m3', 'b'), result('b')]);
      expect(nextOf(again, 'e5', 4)).toEqual({ kind: 'call-model', callsLeft: 1 });
      const looksUp = runs([...turn, answer('m2')], [...report, step('m3', 'b')]);
      expect(nextOf(looksUp, 'e5', 3)).toMatchObject({ kind: 'run-calls' });
      const said = runs([...turn, answer('m2')], [...report, answer('m3')]);
      expect(nextOf(said, 'e5')).toEqual({ kind: 'nothing' });
      const wrote = runs([...turn, answer('m2')], [...report, answer('m3'), user('And?')]);
      expect(nextOf(wrote, 'e5')).toMatchObject({ kind: 'call-model' });
    });

    test('is told of it in the run of an earlier answer, too', () => {
      const history = runs([...turn, answer('m2'), ...report]);
      const next = (trigger: Partial<Trigger>, more: Unbound[] = []) => {
        const state = conversationOf([...history, ...inRun('r1', ...more)]);
        return nextStep(turnOf(state, { eventId: 'ended:t1', runId: 'r1', ...trigger }), 50);
      };
      expect(next({ task: 'a' })).toMatchObject({ kind: 'call-model' });
      expect(next({ task: 'a' }, [answer('m3')])).toEqual({ kind: 'nothing' });
      // It is not the first thing that the run did, so nobody could tell without that.
      expect(next({})).toEqual({ kind: 'nothing' });
      // Another run has told of it, and says something about it.
      expect(next({ task: 'a', runId: 'r2' })).toEqual({ kind: 'nothing' });
    });

    test('counts the steps of a turn that goes on as before', () => {
      expect(nextOf(runs([...turn, ...report]), 'e1', 3)).toEqual({
        kind: 'call-model',
        callsLeft: 2,
      });
      const early = runs([user(), step('m1', 'a', 'b'), begun('a'), over('a')]);
      expect(nextOf(early, 'e1')).toEqual({ kind: 'run-calls', calls: [{ call: call('b') }] });
    });

    test('leaves it at that while the user has a question to answer', () => {
      const asked = [user(), step('m1', 'a', 'b', 'c'), begun('a'), request('b', 'c')];
      const waits = runs(asked, report);
      expect(nextOf(waits, 'e5')).toEqual({ kind: 'nothing' });
      expect(nextOf(runs(asked, [decide('b', true)], report), 'e6')).toEqual({ kind: 'nothing' });

      // Whoever goes on with the turn reads it, and asks again for what is open.
      const one = runs(asked, report, [decide('b', true)]);
      expect(nextOf(one, 'e6')).toMatchObject({ kind: 'ask', calls: [{ toolCallId: 'c' }] });
      const both = [decide('b', false), decide('c', false)];
      const all = runs(asked, report, both);
      expect(nextOf(all, 'e7')).toMatchObject({ kind: 'call-model' });
      const { conversation, others } = turnOf(conversationOf(all), all[6]?.meta as never) ?? {};
      expect(conversation?.segments.map(({ data }) => data.kind)).toEqual(['user', 'step', 'task']);
      expect(others).toEqual([]);
      expect(nextOf(runs(asked, [...report, user('No')]), 'e5')).toMatchObject({
        kind: 'call-model',
      });
    });

    test('leaves it to a decision that came in the same run', () => {
      const asked = [user(), step('m1', 'a', 'b'), begun('a'), request('b')];
      const nextIn = (history: StoredChatEvent[], runId = 'r2') =>
        nextStep(turnOf(conversationOf(history), { eventId: 'e5', runId, task: 'a' }), 50);
      for (const approved of [true, false]) {
        const both = runs(asked, [...report, decide('b', approved)]);
        expect(nextIn(both)).toEqual({ kind: 'nothing' });
        // Also with a message after it: the calls come first.
        expect(nextIn(runs(asked, [...report, decide('b', approved), user('And?')]))).toEqual({
          kind: 'nothing',
        });
        expect(nextOf(both, 'e6')).toMatchObject({ kind: approved ? 'run-calls' : 'call-model' });
      }
      // The run of the decision did not get to an answer, so this one gives it.
      const failed = runs(asked, [decide('b', false)], report);
      expect(nextIn(failed, 'r3')).toMatchObject({ kind: 'call-model' });
    });

    test('is not kept waiting by a question that nobody can answer any more', () => {
      const asked = [user(), step('m1', 'a', 'b'), begun('a'), request('b')];
      const stopped = { name: 'm4trix:run.cancelled', payload: { reason: 'requested' } };
      const own = runs(asked, [decide('b', true), stopped], report);
      expect(nextOf(own, 'e7')).toMatchObject({ kind: 'call-model' });
      const left = runs(asked, [user('Never mind'), answer('m2')], report);
      expect(nextOf(left, 'e7')).toMatchObject({ kind: 'call-model' });
    });
  });

  test('leaves two runs of a conversation their own work', () => {
    const history = historyOf(
      inRun('r1', user('One'), step('m1', 'a')),
      inRun('r2', user('Two'), step('m2', 'b')),
      inRun('r1', result('a')),
    );

    expect(nextOf(history, 'e1')).toMatchObject({ kind: 'call-model' });
    expect(nextOf(history, 'e3')).toMatchObject({
      kind: 'run-calls',
      calls: [{ call: call('b') }],
    });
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

/** What another process finds in the log, by the table above `nextStep`. */
describe('when the process is gone', () => {
  const started = (toolCallId: string) => ToolStarted.make({ toolCallId, toolName: 'refund' });
  /** What the run `r1` does next about the event `eventId`; `undefined` when that is dealt with. */
  const goesOn = (history: StoredChatEvent[], eventId = 'e1') => {
    const trigger = triggerIn(history, eventId);
    const own = history.filter(({ meta }) => meta.runId === trigger.runId);
    const before = doneIn(own as never, { agent: 'support', trigger });
    const state = conversationOf(history);
    if (isOver(state, trigger, before)) return undefined;
    return nextStep(turnOf(state, trigger), 50, before.begun);
  };
  /** What the agent says in the run while it handles the event. */
  const said = (eventId: string, ...events: Unbound[]) =>
    saidFor('r1', eventId, ...events).map((event) => ({
      ...event,
      meta: { ...event.meta, agentId: 'support' },
    }));
  const first = inRun('r1', user());

  test('before the model has answered: it is asked', () => {
    expect(goesOn(historyOf(first))).toEqual({ kind: 'call-model', callsLeft: 50 });
    const again = [...first, ...said('e1', step('m1', 'a'), started('a'), result('a'))];
    expect(goesOn(historyOf(again))).toEqual({ kind: 'call-model', callsLeft: 49 });
  });

  test('before all calls of a step have a result: those run, and it is known which have begun', () => {
    const history = (...events: Unbound[]) =>
      historyOf(first, said('e1', step('m1', 'a', 'b', 'c'), ...events));
    expect(goesOn(history())).toEqual({
      kind: 'run-calls',
      calls: [{ call: call('a') }, { call: call('b') }, { call: call('c') }],
    });
    expect(goesOn(history(started('a'), started('b'), result('b')))).toEqual({
      kind: 'run-calls',
      calls: [{ call: call('a'), hasBegun: true }, { call: call('c') }],
    });
    expect(goesOn(history(started('a'), result('a'), result('b'), result('c')))).toEqual({
      kind: 'call-model',
      callsLeft: 49,
    });
  });

  test('while an approval is open: it is asked for once', () => {
    const open = said('e1', step('m1', 'a', 'b'), started('b'), result('b'));
    expect(goesOn(historyOf(first, open))).toMatchObject({ kind: 'run-calls', calls: [{}] });
    expect(goesOn(historyOf(first, open, said('e1', request('a'))))).toBeUndefined();
  });

  test('after a decision: the call runs, or the next one is asked for once', () => {
    const asked = [...first, ...said('e1', step('m1', 'a', 'b'), request('a', 'b'))];
    const one = historyOf(asked, inRun('r1', decide('a', true)));
    expect(goesOn(one, 'e4')).toMatchObject({ kind: 'ask', calls: [{ toolCallId: 'b' }] });
    const more = [...one, ...said('e4', request('b'))];
    expect(goesOn(historyOf(more), 'e4')).toBeUndefined();
    const both = historyOf(more, inRun('r1', decide('b', true)), said('e6', started('b')));
    expect(goesOn(both, 'e6')).toMatchObject({
      kind: 'run-calls',
      calls: [
        { call: { toolCallId: 'a' }, approved: {} },
        { call: { toolCallId: 'b' }, approved: {}, hasBegun: true },
      ],
    });
  });

  test('after the user was asked: so are the other events that the model had read by then', () => {
    const more = inRun('r1', user('And?'));
    const asks = said('e1', request('a'));
    const both = historyOf(first, more, said('e1', step('m1', 'a')), asks);
    expect(goesOn(both, 'e1')).toBeUndefined();
    expect(goesOn(both, 'e2')).toBeUndefined();
    // This one came later, and is there in place of a decision.
    const later = historyOf(first, said('e1', step('m1', 'a')), more, asks);
    expect(goesOn(later, 'e1')).toBeUndefined();
    expect(goesOn(later, 'e3')).toMatchObject({ kind: 'call-model' });

    const asked = [...first, ...said('e1', step('m1', 'a', 'b', 'c'), request('a', 'b', 'c'))];
    const decided = [...asked, ...inRun('r1', decide('a', true), decide('b', true))];
    const open = historyOf(decided, said('e4', request('c')));
    expect(goesOn(open, 'e4')).toBeUndefined();
    expect(goesOn(open, 'e5')).toBeUndefined();
    // It was asked for once more, although somebody had decided by then.
    const crossed = historyOf(decided, said('e4', request('b', 'c')));
    expect(goesOn(crossed, 'e4')).toBeUndefined();
    expect(goesOn(crossed, 'e5')).toMatchObject({ kind: 'ask', calls: [{ toolCallId: 'c' }] });
  });

  test('after the answer: the event is dealt with, and so are those that it was about, too', () => {
    const answered = historyOf(first, inRun('r1', user('And?')), said('e1', answer('m1')));
    expect(goesOn(answered, 'e1')).toBeUndefined();
    expect(goesOn(answered, 'e2')).toBeUndefined();
  });

  test('an answer says nothing about what the model had not read, or another agent was asked', () => {
    const early = AssistantMessage.make({ ...answer('m1').payload, unread: 'e2' });
    const unread = historyOf(first, inRun('r1', user('And?')), said('e1', early));
    expect(goesOn(unread, 'e1')).toBeUndefined();
    expect(goesOn(unread, 'e2')).toMatchObject({ kind: 'call-model' });

    const byOther = saidFor('r1', 'e1', answer('m1'));
    expect(goesOn(historyOf(first, inRun('r1', user('And?')), byOther), 'e2')).toMatchObject({
      kind: 'call-model',
    });
  });

  test('after the first of two messages was read: the turn goes on with both', () => {
    const steered = [...first, ...said('e1', step('m1', 'a')), ...inRun('r1', user('And?'))];
    expect(goesOn(historyOf(steered))).toMatchObject({ kind: 'run-calls' });
    const read = historyOf(steered, said('e1', result('a')));
    expect(goesOn(read)).toMatchObject({ kind: 'call-model' });
  });

  test('after an answer that waited for a message which did not come: it is the answer', () => {
    const text = AssistantStep.make({ messageId: 'm1', message: says('Done.') });
    expect(goesOn(historyOf(first, said('e1', text)))).toMatchObject({ kind: 'answer' });
    const after = historyOf(first, said('e1', text), inRun('r1', user('And?')));
    expect(goesOn(after)).toMatchObject({ kind: 'call-model' });
  });

  test('after what came of a task was told: the model speaks about it', () => {
    const turn = inRun('r0', user(), step('m0', 'a'), begun('a'), answer('m1'));
    const ended = inRun('r1', { name: 'm4trix:child.ended', payload: {} });
    const told = historyOf(turn, ended, said('e5', over('a')));
    const trigger = { eventId: 'e5', runId: 'r1', task: 'a' };
    const state = conversationOf(told);
    const before = doneIn(told.slice(4) as never, { agent: 'support', trigger });
    expect(before.told).toEqual(new Set(['a']));
    expect(isOver(state, trigger, before)).toBe(false);
    expect(nextStep(turnOf(state, trigger), 50)).toMatchObject({ kind: 'call-model' });
  });
});

describe('turnOf', () => {
  const ids = (segments: ConversationState['segments'] = []) => segments.map(({ id }) => id);
  const turnIn = (state: ConversationState, eventId: string, runId: string) => {
    const turn = turnOf(state, { eventId, runId });
    return {
      ...turn,
      ids: ids(turn?.conversation.segments),
      others: ids(turn?.others),
    };
  };

  test('is the conversation before a message and what came of it, without other runs since', () => {
    const state = conversationOf(
      historyOf(
        inRun('r1', user('One'), step('m1', 'a')),
        inRun('r2', user('Two'), step('m2', 'b')),
        inRun('r1', result('a'), answer('m3')),
      ),
    );

    expect(turnIn(state, 'e1', 'r1')).toMatchObject({
      ids: ['e1', 'm1', 'm3'],
      start: 0,
      asked: [0],
      others: ['e3', 'm2'],
    });
    expect(turnIn(state, 'e3', 'r2')).toMatchObject({
      ids: ['e1', 'm1', 'e3', 'm2'],
      start: 2,
      asked: [2],
      others: ['m3'],
    });
  });

  test('goes back over an approval to the message', () => {
    const history = historyOf(
      inRun('r1', user('One')),
      inRun('r2', user('Two'), answer('m2')),
      inRun('r1', step('m1', 'a'), request('a')),
      inRun('r3', decide('a', true), result('a'), step('m3', 'b')),
    );

    expect(turnIn(conversationOf(history), 'e6', 'r3')).toMatchObject({
      ids: ['e1', 'm1', 'm3'],
      start: 1,
      asked: [0],
      others: ['e2', 'm2'],
    });
  });

  test('goes on where a summary took the beginning of it', () => {
    const { segments } = conversationOf(
      runs([user(), step('m1', 'a'), request('a')], [decide('a', true), step('m2', 'b')]),
    );
    const turnFrom = (first: number) =>
      turnIn({ summary: 'They said hi.', segments: segments.slice(first) }, 'e4', 'r2');

    expect(turnFrom(1)).toMatchObject({ ids: ['m1', 'm2'], start: 0, asked: [] });
    expect(turnFrom(2)).toMatchObject({ ids: ['m2'], start: 0, asked: [] });
    expect(turnOf({ segments: [] }, { eventId: 'e4', runId: 'r2' })).toBeUndefined();
  });

  test('is about all that the user wrote in it, but for what the agent has answered', () => {
    const said = AssistantStep.make({ messageId: 'm2', message: says('One is this.') });
    const turn = [user('One'), user('Two'), step('m1', 'a'), result('a'), user('Three')];
    const state = (more: Unbound[]) =>
      conversationOf(runs([user('Zero'), answer('m0')], [...turn, ...more]));

    expect(turnIn(state([]), 'e3', 'r2')).toMatchObject({ start: 2, asked: [2, 3, 5] });
    const later = state([said, user('Four')]);
    expect(turnIn(later, 'e3', 'r2')).toMatchObject({ start: 2, asked: [7] });
    // The next event of the same run begins a turn of its own.
    const next = conversationOf(runs([...turn, answer('m3'), user('Five')]));
    expect(turnIn(next, 'e7', 'r1')).toMatchObject({ start: 5, asked: [5] });
  });

  test('leaves what other agents ask meanwhile to turns of their own', () => {
    const questions = ['q1', 'q2', 'q3'].flatMap((id) => asks('r1', id, user(`${id}?`)));
    const all = conversationOf([
      ...questions,
      ...saidFor('r1', 'q1', step('m1', 'a'), result('a')),
      ...inRun('r1', user('Be brief')),
    ]);
    const first = turnIn(all, 'q1', 'r1');
    expect(first).toMatchObject({ ids: ['q1', 'm1', 'r1'], asked: [0, 2], others: ['q2', 'q3'] });

    // An answer to another one says nothing about this, wherever it is.
    const state = conversationOf([...questions, ...saidFor('r1', 'q1', answer('m1'))]);
    const second = turnOf(state, { eventId: 'q2', runId: 'r1' });
    expect(ids(second?.conversation.segments)).toEqual(['q1', 'q2']);
    expect(second).toMatchObject({ start: 1, asked: [1] });
    expect(ids(second?.others)).toEqual(['q3', 'm1']);
    expect(nextStep(second, 50)).toEqual({ kind: 'call-model', callsLeft: 50 });
  });

  test('is about what came of a task that began it, and what the user wrote since', () => {
    const turn = [user('One'), step('m1', 'a'), begun('a'), answer('m2')];
    const state = conversationOf(runs(turn, [over('a'), user('Two')]));

    expect(turnIn(state, 'e5', 'r2')).toMatchObject({ start: 3, asked: [3, 4] });
    // One that comes in the middle is a result like others.
    const during = conversationOf(runs([user('One'), step('m1', 'a'), begun('a'), over('a')]));
    expect(turnIn(during, 'e1', 'r1')).toMatchObject({ start: 0, asked: [0] });
  });

  test('begins with what came of a task when its run had given an answer before that', () => {
    const { segments } = conversationOf(
      historyOf(
        inRun('r1', user('One'), step('m1', 'a'), begun('a'), answer('m2')),
        inRun('r2', user('Two'), answer('m3')),
        inRun('r1', over('a'), step('m4', 'b')),
      ),
    );
    const turn = turnOf({ segments }, { eventId: 'ended:t1', runId: 'r1', task: 'a' });

    expect(ids(turn?.conversation.segments)).toEqual(ids(segments));
    expect(turn).toMatchObject({ start: 5, asked: [5], others: [] });
  });

  test('has what came of a task between two decisions where the model has read it', () => {
    const asked = [user('One'), step('m1', 'a', 'b'), begun('a'), request('b')];
    const more = [decide('b', true), result('b'), step('m2', 'c'), request('c')];
    const state = conversationOf(runs(asked, [over('a')], more, [decide('c', true)]));

    expect(turnIn(state, 'e10', 'r4')).toMatchObject({
      ids: ['e1', 'm1', 'e5', 'm2'],
      start: 3,
      asked: [0],
      others: [],
    });
  });

  test('has what other runs had to leave out, and not what it left out itself', () => {
    const files = [{ data: 'aGk=', mediaType: 'image/png' }];
    const look = UserMessage.make({ text: 'Look', files });
    const thought = { type: 'reasoning', text: 'Hm.' } as const;
    const thinks = (messageId: string, leftOut?: 'files') =>
      AssistantStep.make({
        messageId,
        message: { role: 'assistant', content: [thought, call(messageId)] },
        leftOut,
      });
    const own = [look, thinks('a')];
    const others = AssistantMessage.make({
      messageId: 'm2',
      text: 'Done.',
      message: says('Done.'),
      leftOut: 'files',
    });
    const before = [
      inRun('r0', look, answer('m0')),
      inRun('r1', ...own),
      inRun('r2', look, others),
    ];
    const partsOf = (...more: StoredChatEvent[]) => {
      const { conversation } = turnIn(conversationOf(historyOf(...before, more)), 'e3', 'r1');
      const text = JSON.stringify(conversation);
      return {
        files: text.split('"image/png"').length - 1,
        thoughts: text.split('Hm.').length - 1,
      };
    };

    expect(partsOf()).toEqual({ files: 2, thoughts: 1 });
    // Its own picture is still what it is about, although there is a newer one.
    expect(partsOf(...inRun('r1', result('a'), thinks('b', 'files')))).toEqual({
      files: 1,
      thoughts: 1,
    });
  });
});
