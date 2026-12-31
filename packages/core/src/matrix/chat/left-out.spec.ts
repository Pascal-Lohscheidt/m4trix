import { describe, expect, test } from 'vitest';
import type { ModelAssistantMessage } from '../model/chat-model.js';
import { call, conversationOf, historyOf, inRun, says } from './chat-history.spec-helper.js';
import type { ConversationState } from './conversation.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  TaskFinished,
  ToolFinished,
  UserMessage,
} from './events.js';
import { turnUpTo, withoutOlderFiles, withoutRefused } from './left-out.js';

const user = (text: string, ...filenames: string[]) =>
  UserMessage.make({
    text,
    files:
      filenames.length === 0
        ? undefined
        : filenames.map((filename) => ({ data: 'aGk=', mediaType: 'image/png', filename })),
  });

const thinks = (thought: string, { role, content }: ModelAssistantMessage) => ({
  role,
  content: [
    { type: 'reasoning' as const, text: thought, providerData: { claude: { signature: 's' } } },
    ...(typeof content === 'string' ? [] : content),
  ],
});

type Ending = Partial<Pick<Parameters<typeof AssistantMessage.make>[0], 'stopped' | 'leftOut'>>;

const answer = (text: string, ending: Ending = {}) =>
  AssistantMessage.make({
    messageId: text,
    text,
    message: thinks('Hm.', says(text)),
    ...ending,
  });
const step = (toolCallId: string, leftOut?: 'reasoning' | 'files') =>
  AssistantStep.make({
    messageId: toolCallId,
    message: thinks('Hm.', says('', call(toolCallId))),
    leftOut,
  });
const finished = (toolCallId: string, ...filenames: string[]) =>
  ToolFinished.make({
    toolCallId,
    toolName: 'refund',
    output: 'ok',
    ...(filenames.length > 0 && {
      content: filenames.map((filename) => ({
        type: 'file' as const,
        data: 'aGk=',
        mediaType: 'image/png',
        filename,
      })),
    }),
  });
const begun = (toolCallId: string) =>
  ToolFinished.make({ toolCallId, toolName: 'dig', output: 'It has begun.', background: true });
const over = (toolCallId: string) =>
  TaskFinished.make({ toolCallId, toolName: 'dig', output: 'Found.' });
const asks = (toolCallId: string) =>
  ApprovalRequested.make({ calls: [{ toolCallId, toolName: 'refund', input: {} }] });
const decides = (toolCallId: string) => ApprovalDecided.make({ toolCallId, approved: true });
const declined = { stopped: 'content-filter' } as const;

const conversation = (...runs: Parameters<typeof historyOf>): ConversationState =>
  conversationOf(historyOf(...runs));

/** What is in a conversation, one text for each segment. */
const textsOf = (state: ConversationState | undefined) =>
  state?.segments.map(({ data }) => {
    if (data.kind === 'user') {
      return [data.text, ...(data.files ?? []).map(({ filename }) => `<${filename}>`)].join(' ');
    }
    if (data.kind === 'task') return `<task ${data.toolCallId}>`;
    const { content } = data.message;
    if (typeof content === 'string') return content;
    return content
      .map((part) => (part.type === 'tool-call' ? `[${part.toolCallId}]` : part.text))
      .join(' ');
  });

/** What tools have shown the model, one text for each step. */
const shownIn = (state: ConversationState | undefined) =>
  state?.segments.flatMap(({ data }) =>
    data.kind === 'step'
      ? [
          data.results
            .flatMap(({ content = [] }) => content)
            .map((part) => (part.type === 'file' ? `<${part.filename}>` : part.text))
            .join(' '),
        ]
      : [],
  );
const leftOut = (filename: string) => `(The file "${filename}" was left out.)`;

const NOTE = expect.stringMatching(
  /^\(A note .*\. A message of the user and what came of it were left/,
);

describe('withoutRefused', () => {
  test('is the same conversation when nothing in it was refused', () => {
    const state = conversation(inRun('r1', user('Look', 'a.png'), step('a'), answer('Done.')));

    expect(withoutRefused(state)).toBe(state);
  });

  test('has no thoughts before an answer that was only possible without them', () => {
    const state = conversation(
      inRun('r1', user('Hi', 'a.png'), step('a'), finished('a'), answer('One.')),
      inRun('r2', user('And?'), step('b', 'reasoning'), finished('b'), answer('Two.')),
      inRun('r3', user('So?')),
    );

    expect(textsOf(withoutRefused(state))).toEqual([
      'Hi <a.png>',
      '[a]',
      'One.',
      'And?',
      'Hm. [b]',
      'Hm. Two.',
      'So?',
    ]);
  });

  test('has no files before the message of an answer that was only possible without them', () => {
    const state = conversation(
      inRun('r1', user('Hi', 'a.png', 'b.png'), answer('One.')),
      inRun('r2', user('', 'c.png'), answer('Two.', { leftOut: 'files' })),
      inRun('r3', user('And?', 'd.png'), answer('Three.', { leftOut: 'reasoning' })),
      inRun('r4', user('So?')),
    );

    expect(textsOf(withoutRefused(state))).toEqual([
      'Hi\n(The file "a.png" was left out.)\n(The file "b.png" was left out.)',
      'One.',
      ' <c.png>',
      'Two.',
      'And? <d.png>',
      'Hm. Three.',
      'So?',
    ]);
  });

  test('has no files of tools before an answer that was only possible without them', () => {
    const state = conversation(
      inRun('r1', user('Hi'), step('a'), finished('a', 'a.png'), answer('One.')),
      inRun('r2', user('And?'), step('b'), finished('b', 'b.png', 'c.png'), step('c')),
      inRun('r2', finished('c', 'd.png'), answer('Two.', { leftOut: 'files' })),
      inRun('r3', user('So?'), step('d'), finished('d', 'e.png'), answer('Three.')),
    );

    // It was about the results of the newest calls, so it has read these.
    expect(shownIn(withoutRefused(state))).toEqual([
      leftOut('a.png'),
      `${leftOut('b.png')} ${leftOut('c.png')}`,
      '<d.png>',
      '<e.png>',
    ]);
    const thoughtless = conversation(
      inRun('r1', user('Hi'), step('a'), finished('a', 'a.png'), answer('One.')),
      inRun('r2', user('And?'), answer('Two.', { leftOut: 'reasoning' })),
    );
    expect(shownIn(withoutRefused(thoughtless))).toEqual(['<a.png>']);
  });

  describe('when the model declined to answer', () => {
    test('has a note in place of the turn, which says what tools did', () => {
      const state = conversation(
        inRun('r1', user('Hi'), answer('Hello.')),
        inRun('r2', user('Bad', 'a.png'), step('a'), finished('a'), answer('No.', declined)),
        inRun('r3', user('Sorry')),
      );
      const [, , note, end] = withoutRefused(state).segments;

      expect(textsOf(withoutRefused(state))).toEqual(['Hi', 'Hm. Hello.', NOTE, '', 'Sorry']);
      expect(note?.data).toMatchObject({ kind: 'user', runId: 'r2' });
      expect(note?.data).toHaveProperty('text', expect.stringMatching(/tools were called.*refund/));
      // The run that was declined finds its end, so it does not begin anew.
      expect(end?.data).toMatchObject({ kind: 'answer', runId: 'r2', number: 2 });
      expect(end?.data).not.toHaveProperty('stopped');
      expect(withoutRefused(withoutRefused(state))).toEqual(withoutRefused(state));
    });

    test('goes back to the message of the user, over an approval', () => {
      const state = conversation(
        inRun('r1', user('Bad'), step('a'), asks('a')),
        inRun('r2', decides('a'), finished('a'), answer('No.', declined)),
        inRun('r3', user('Sorry')),
      );

      expect(textsOf(withoutRefused(state))).toEqual([NOTE, '', 'Sorry']);
    });

    test('goes back to what came of a task, when it had answered the user before that', () => {
      const turn = [user('Hi'), step('a'), begun('a'), answer('Later.')];
      const state = conversation(
        inRun('r1', ...turn, over('a'), step('b'), finished('b'), answer('No.', declined)),
        inRun('r2', user('Sorry')),
      );

      expect(textsOf(withoutRefused(state))).toEqual([
        ...['Hi', 'Hm. [a]', 'Hm. Later.'],
        expect.stringMatching(
          /^\(A note .*\. A note about a task and what came of it were left out/,
        ),
        ...['', 'Sorry'],
      ]);
    });

    test('has none of the messages before it that were never answered', () => {
      const state = conversation(
        inRun('r1', user('Hi')),
        inRun('r2', user('Bad, and cancelled')),
        inRun('r1', answer('Hello.')),
        inRun('r3', user('Still there?'), answer('', declined)),
        inRun('r4', user('And now?')),
      );

      expect(textsOf(withoutRefused(state))).toEqual(['Hi', 'Hm. Hello.', NOTE, '', 'And now?']);
    });

    test('keeps what other runs did at the time', () => {
      const state = conversation(
        inRun('r1', user('Hi'), step('a')),
        inRun('r2', user('Bad'), step('b')),
        inRun('r1', finished('a'), answer('Done.')),
        inRun('r2', finished('b'), answer('', declined)),
      );

      expect(textsOf(withoutRefused(state))).toEqual(['Hi', 'Hm. [a]', NOTE, 'Hm. Done.', '']);
    });
  });
});

describe('withoutOlderFiles', () => {
  test('is the conversation without thoughts, and with the files of the newest message only', () => {
    const turn = [user('And?', 'b.png'), step('a'), finished('a')];
    const state = conversation(
      inRun('r1', user('Hi', 'a.png'), answer('One.')),
      inRun('r2', ...turn, step('b'), finished('b')),
    );

    expect(textsOf(withoutOlderFiles(state))).toEqual([
      'Hi\n(The file "a.png" was left out.)',
      'One.',
      'And? <b.png>',
      '[a]',
      // The results that come next need the thought before their calls.
      'Hm. [b]',
    ]);
  });

  test('keeps the thought before the newest calls, whatever has come after them', () => {
    const state = conversation(
      inRun('r1', user('Hi', 'a.png'), step('a'), begun('a'), step('b'), finished('b')),
      inRun('r1', over('a'), user('Be brief', 'b.png'), user('Please')),
    );

    expect(textsOf(withoutOlderFiles(state))).toEqual([
      'Hi\n(The file "a.png" was left out.)',
      '[a]',
      'Hm. [b]',
      '<task a>',
      'Be brief\n(The file "b.png" was left out.)',
      'Please',
    ]);
    // It has said something since, so nothing hangs on that thought any more.
    const answered = conversation(
      inRun('r1', user('Hi', 'a.png'), step('b'), finished('b'), answer('One.')),
      inRun('r2', user('And?')),
    );
    expect(textsOf(withoutOlderFiles(answered))?.slice(1, 3)).toEqual(['[b]', 'One.']);
  });

  test('has the files of the newest calls only, when tools returned some', () => {
    const turn = [user('Hi'), step('a'), finished('a', 'a.png'), step('b')];

    expect(
      shownIn(withoutOlderFiles(conversation(inRun('r1', ...turn, finished('b', 'b.png'))))),
    ).toEqual([leftOut('a.png'), '<b.png>']);
    // Those are what it is to read now, whatever it was that made them so many.
    expect(
      withoutOlderFiles(
        conversation(inRun('r1', user('Hi'), step('a'), finished('a', 'a.png', 'b.png'))),
      ),
    ).toBeUndefined();
    const answered = conversation(
      inRun('r1', user('Hi'), step('a'), finished('a', 'a.png'), answer('One.')),
      inRun('r2', user('And?')),
    );
    expect(shownIn(withoutOlderFiles(answered))).toEqual([leftOut('a.png')]);
  });

  test('is nothing when there are no older files', () => {
    expect(withoutOlderFiles(conversation(inRun('r1', user('Hi', 'a.png'))))).toBeUndefined();
    expect(
      withoutOlderFiles(
        conversation(inRun('r1', user('Hi'), answer('One.'), user('And?', 'a.png'))),
      ),
    ).toBeUndefined();
  });
});

describe('turnUpTo', () => {
  const state = conversation(
    inRun('r1', user('Hi'), step('a'), asks('a')),
    inRun('r2', decides('a'), finished('a'), step('b'), finished('b')),
    inRun('r3', user('Meanwhile')),
    inRun('r2', answer('Done.')),
  );

  test('begins with the message of the user, over an approval and without other runs', () => {
    expect(turnUpTo(state.segments, 4)).toEqual([0, 1, 2, 4]);
    expect(turnUpTo(state.segments, 1)).toEqual([0, 1]);
    expect(turnUpTo(state.segments, 3)).toEqual([3]);
  });

  test('begins with what came of a task when its run had given an answer before that', () => {
    const { segments } = conversation(
      inRun('r1', user('Hi'), step('a'), begun('a'), answer('Later.'), over('a'), step('b')),
      inRun('r1', finished('b'), answer('Done.'), user('And?'), answer('Yes.')),
    );

    expect(turnUpTo(segments, 2)).toEqual([0, 1, 2]);
    expect(turnUpTo(segments, 3)).toEqual([3]);
    expect(turnUpTo(segments, 5)).toEqual([3, 4, 5]);
    expect(turnUpTo(segments, 7)).toEqual([6, 7]);
  });

  test('begins with what is left of it when a summary took the message', () => {
    expect(turnUpTo(state.segments.slice(2), 2)).toEqual([0, 2]);
    expect(turnUpTo([], 0)).toEqual([]);
  });
});
