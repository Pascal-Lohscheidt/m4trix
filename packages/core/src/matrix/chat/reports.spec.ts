/**
 * What an agent says in a run that no message of the user began, such as the report of a job that
 * went on after the answer. It may come at any moment, so it is nobody's answer.
 */
import { describe, expect, test } from 'vitest';
import { applyChatEvent } from './apply-chat-event.js';
import {
  call,
  conversationOf,
  historyOf,
  inRun,
  type StoredChatEvent,
  says,
} from './chat-history.spec-helper.js';
import type { ChatMessage } from './chat-message.js';
import { chatMessages } from './chat-messages.js';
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

const follow = (...runs: StoredChatEvent[][]) =>
  historyOf(...runs).reduce<ReadonlyArray<ChatMessage>>(applyChatEvent, []);

/** What the page shows after these runs: live, and the same when it is loaded again. */
const shown = (...runs: StoredChatEvent[][]): ReadonlyArray<ChatMessage> => {
  const live = follow(...runs);
  expect(chatMessages(conversationOf(historyOf(...runs)))).toEqual(live);
  return live;
};
/** Each entry in a line. */
const lines = (messages: ReadonlyArray<ChatMessage>): string[] =>
  messages.map((message) => {
    const parts = message.parts.map((part) =>
      part.type === 'tool-call'
        ? `${part.toolCallId} ${part.state}`
        : part.type === 'text' && part.text,
    );
    const status = message.role === 'user' ? 'user' : message.status;
    return `${message.id} (${message.runId}) ${status}: ${parts.join(', ')}`;
  });

const answer = (messageId: string, text: string) =>
  AssistantMessage.make({ messageId, text, message: says(text) });
const asks = (runId: string, ...ids: string[]) =>
  inRun(
    runId,
    UserMessage.make({ text: 'Refund it' }),
    AssistantStep.make({
      messageId: `s-${runId}`,
      message: says('', ...ids.map((id) => call(id))),
    }),
    ApprovalRequested.make({
      calls: ids.map((toolCallId) => ({ toolCallId, toolName: 'refund', input: {} })),
    }),
  );
const report = inRun('report', answer('m-report', 'The build is done.'));
const decides = (runId: string, toolCallId: string, approved = true) =>
  inRun(runId, ApprovalDecided.make({ toolCallId, approved }));
const isRefunded = (runId: string) =>
  inRun(
    runId,
    ToolFinished.make({ toolCallId: 'a', toolName: 'refund', output: 'ok' }),
    answer(`m-${runId}`, 'Refunded.'),
  );
const ends = (runId: string, how: string) =>
  inRun(runId, { name: `m4trix:run.${how}`, payload: {} });

describe('what an agent says in a run that no message began', () => {
  test('is an entry of its own, not a part of the answer before it', () => {
    const question = inRun('r1', UserMessage.make({ text: 'Hi' }), answer('m1', 'Hello.'));

    expect(lines(shown(question, report))).toEqual([
      'e1 (r1) user: Hi',
      'e1:reply (r1) done: Hello.',
      'e1:reply:reply (report) done: The build is done.',
    ]);
    const more = inRun('more', answer('m-more', 'And the tests.'));
    const next = inRun('r2', UserMessage.make({ text: 'Thanks' }), answer('m2', 'Sure.'));
    expect(lines(shown(question, report, more, next)).slice(2)).toEqual([
      'e1:reply:reply (report) done: The build is done.',
      'e1:reply:reply:reply (more) done: And the tests.',
      'e5 (r2) user: Thanks',
      'e5:reply (r2) done: Sure.',
    ]);
  });

  test('is there while it is written, and is gone when its run fails', () => {
    const question = inRun('r1', UserMessage.make({ text: 'Hi' }), answer('m1', 'Hello.'));
    const writes = inRun('report', TextDelta.make({ messageId: 'm-report', text: 'The bu' }));

    expect(lines(follow(question, writes)).slice(1)).toEqual([
      'e1:reply (r1) done: Hello.',
      'e1:reply:reply (report) running: The bu',
    ]);
    expect(lines(shown(question, writes, ends('report', 'failed'))).slice(1)).toEqual([
      'e1:reply (r1) done: Hello.',
    ]);
  });
});

describe('a report between a question to the user and the decision', () => {
  test('leaves the question open', () => {
    expect(lines(shown(asks('r1', 'a'), report))).toEqual([
      'e1 (r1) user: Refund it',
      'e1:reply (r1) awaiting-approval: a awaiting-approval',
      'e1:reply:reply (report) done: The build is done.',
    ]);
  });

  test('changes nothing about a yes: the call runs, and its answer is where it was asked', () => {
    const yes = decides('yes', 'a');

    expect(lines(shown(asks('r1', 'a'), report, yes))[1]).toBe('e1:reply (yes) running: a running');
    expect(lines(shown(asks('r1', 'a'), report, yes, isRefunded('yes')))).toEqual([
      'e1 (r1) user: Refund it',
      'e1:reply (yes) done: a done, Refunded.',
      'e1:reply:reply (report) done: The build is done.',
    ]);
  });

  test('changes nothing about a no', () => {
    const no = [decides('no', 'a', false), inRun('no', answer('m2', 'As you like.'))];

    expect(lines(shown(asks('r1', 'a'), report, ...no))[1]).toBe(
      'e1:reply (no) done: a refused, As you like.',
    );
  });

  test('may come between two decisions', () => {
    const events = [asks('r1', 'a', 'b'), decides('one', 'a'), report];

    expect(lines(shown(...events))[1]).toBe(
      'e1:reply (one) awaiting-approval: a approved, b awaiting-approval',
    );
    expect(lines(shown(...events, decides('two', 'b')))[1]).toBe(
      'e1:reply (two) running: a running, b running',
    );
  });

  test.each(['failed', 'cancelled'])('the run of the decision may have %s', (status) => {
    expect(lines(shown(asks('r1', 'a'), report, decides('yes', 'a'), ends('yes', status)))).toEqual(
      [
        'e1 (r1) user: Refund it',
        `e1:reply (yes) ${status}: a outcome-unknown`,
        'e1:reply:reply (report) done: The build is done.',
      ],
    );
  });

  test('the run of the report may fail after it: that says nothing about the question', () => {
    expect(lines(shown(asks('r1', 'a'), report, ends('report', 'failed'))).slice(1)).toEqual([
      'e1:reply (r1) awaiting-approval: a awaiting-approval',
      'e1:reply:reply (report) done: The build is done.',
    ]);
  });

  test('the user may write something else instead', () => {
    const instead = inRun('r2', UserMessage.make({ text: 'Never mind' }));
    const late = [decides('yes', 'a'), isRefunded('yes').slice(0, 1)];

    for (const more of [[], late]) {
      expect(lines(shown(asks('r1', 'a'), report, instead, ...more)).slice(1)).toEqual([
        'e1:reply (r1) unfinished: a refused',
        'e1:reply:reply (report) done: The build is done.',
        'e5 (r2) user: Never mind',
      ]);
    }
  });

  test('a message that waits for its turn closes nothing', () => {
    const instead = inRun('r2', UserMessage.make({ text: 'Never mind' }));
    const waits = inRun('r2', { name: RUN_QUEUED, payload: { position: 1 } });
    const before = lines(follow(asks('r1', 'a'), report));

    expect(lines(follow(asks('r1', 'a'), report, instead)).slice(1, 3)).not.toEqual(
      before.slice(1, 3),
    );
    expect(lines(follow(asks('r1', 'a'), report, instead, waits)).slice(0, 3)).toEqual(before);
  });

  test('counts as no step of the turn, and does not begin it again', () => {
    const events = [asks('r1', 'a'), report, decides('yes', 'a')];
    const next = AssistantStep.make({ messageId: 's2', message: says('', call('b')) });
    const { segments } = conversationOf(historyOf(...events, inRun('yes', next)));

    expect(segments.flatMap(({ data }) => (data.kind === 'step' ? [data.number] : []))).toEqual([
      1, 2,
    ]);
  });
});
