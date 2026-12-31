import { describe, expect, test } from 'vitest';
import type { ModelAssistantMessage, ModelMessage } from '../model/chat-model.js';
import {
  call,
  conversationOf,
  historyOf,
  inRun,
  says,
  type Unbound,
} from './chat-history.spec-helper.js';
import {
  ApprovalDecided,
  ApprovalRequested,
  AssistantMessage,
  AssistantStep,
  ToolFinished,
  UserMessage,
} from './events.js';
import { modelMessages } from './model-messages.js';
import { brokenRules } from './provider-rules.spec-helper.js';

const user = (text: string) => UserMessage.make({ text });
const step = (messageId: string, message: ModelAssistantMessage, followUp?: string) =>
  AssistantStep.make({ messageId, message, followUp });
const answer = (text: string) =>
  AssistantMessage.make({ messageId: `answer:${text}`, text, message: says(text) });
const finished = (toolCallId: string, output: unknown, isError?: boolean) =>
  ToolFinished.make({ toolCallId, toolName: 'refund', output, isError });
const asks = (...ids: string[]) =>
  ApprovalRequested.make({
    calls: ids.map((toolCallId) => ({ toolCallId, toolName: 'refund', input: {} })),
  });
const decides = (toolCallId: string, approved: boolean, reason?: string) =>
  ApprovalDecided.make({ toolCallId, approved, reason });

/** The request a user's next message makes of `runs`; checked against the rules of the APIs. */
const requestAfter = (...runs: Unbound[][]): ModelMessage[] => {
  const events = historyOf(...runs.map((events, i) => inRun(`r${i + 1}`, ...events)), [
    ...inRun('next', user('And now?')),
  ]);
  const messages = modelMessages(conversationOf(events));
  expect(brokenRules(messages)).toEqual([]);
  return messages;
};

/** The results of the calls in the request, by call id. */
const resultsIn = (messages: ReadonlyArray<ModelMessage>) =>
  Object.fromEntries(
    messages.flatMap((message) =>
      message.role === 'tool'
        ? message.content.map(({ toolCallId, output, isError }) => [
            toolCallId,
            isError ? `error: ${output}` : output,
          ])
        : [],
    ),
  );

describe('modelMessages', () => {
  test('is what was said, a step directly followed by its results in the order of the calls', () => {
    const looks = says('Let me look.', call('a', { id: 1 }), call('b', { id: 2 }));

    expect(
      requestAfter([
        user('Hi'),
        step('m1', looks),
        finished('b', { refunded: 2 }),
        finished('a', 'No such order', true),
        answer('Done.'),
      ]),
    ).toEqual([
      { role: 'user', content: 'Hi' },
      looks,
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'a',
            toolName: 'refund',
            output: 'No such order',
            isError: true,
          },
          { type: 'tool-result', toolCallId: 'b', toolName: 'refund', output: { refunded: 2 } },
        ],
      },
      says('Done.'),
      { role: 'user', content: 'And now?' },
    ]);
  });

  test('says of a call without a result that it was interrupted and may have done something', () => {
    const results = resultsIn(
      requestAfter([user('Hi'), step('m1', says('', call('a'), call('b'))), finished('a', 'ok')]),
    );

    expect(results.a).toBe('ok');
    expect(results.b).toMatch(/^error: .*interrupted.*may have taken effect/i);
  });

  describe('calls that need a yes', () => {
    const open = [user('Hi'), step('m1', says('', call('a'), call('b'))), asks('a', 'b')];

    test('are refused with the reason, or without one', () => {
      const results = resultsIn(
        requestAfter(open, [decides('a', false, 'too much')], [decides('b', false)]),
      );

      expect(results.a).toMatch(/^error: .*refused.*too much/i);
      expect(results.b).toMatch(/^error: .*refused/i);
      expect(results.a).not.toMatch(/taken effect/);
    });

    test('did not run when the user wrote instead of deciding, an approved one included', () => {
      const results = resultsIn(requestAfter(open, [decides('a', true)]));

      for (const result of [results.a, results.b]) {
        expect(result).toMatch(/^error: .*not run.*new message/i);
      }
    });

    test('may have done something once all were decided', () => {
      const results = resultsIn(requestAfter(open, [decides('a', true)], [decides('b', true)]));

      expect(results.a).toMatch(/may have taken effect/);
    });
  });

  test('answers the call that gave a typed answer', () => {
    const typed = says('', call('a', { total: 3 }));
    const messages = requestAfter([
      user('Hi'),
      AssistantMessage.make({ messageId: 'm1', text: '', message: typed, output: { total: 3 } }),
    ]);

    expect(resultsIn(messages).a).toMatch(/^received/i);
  });

  test('tells the model what it was told after a step', () => {
    expect(requestAfter([user('Hi'), step('m1', says('Four.'), 'Call the tool.')])).toEqual([
      { role: 'user', content: 'Hi' },
      says('Four.'),
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Call the tool.' },
          { type: 'text', text: 'And now?' },
        ],
      },
    ]);
  });

  test('starts with a user message, whatever the conversation starts with', () => {
    const [first, second] = requestAfter([answer('Hello, I am the agent.')]);

    expect(first).toMatchObject({ role: 'user' });
    expect(second).toEqual(says('Hello, I am the agent.'));
  });

  test('starts with the summary of what came before, which does not pass for the user', () => {
    const { segments } = conversationOf(historyOf(inRun('r1', user('Hi'))));

    expect(modelMessages({ summary: 'They talked.', segments })).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: expect.stringMatching(/not a message of the user.*They talked\.$/s),
          },
          { type: 'text', text: 'Hi' },
        ],
      },
    ]);
  });

  test('joins messages of one role and leaves empty ones out', () => {
    const silent: ModelAssistantMessage = {
      role: 'assistant',
      content: [
        { type: 'text', text: ' \n' },
        { type: 'reasoning', text: 'Hm.', providerData: { anthropic: { signature: 's' } } },
      ],
    };

    expect(
      requestAfter(
        [answer('Hi.'), step('m1', { role: 'assistant', content: 'Anyone?' })],
        [user('  ')],
        [user('Yes'), step('m2', silent), step('m3', { role: 'assistant', content: '' })],
      ).slice(1),
    ).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Hi.' },
          { type: 'text', text: 'Anyone?' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '(empty message)' },
          { type: 'text', text: 'Yes' },
          { type: 'text', text: 'And now?' },
        ],
      },
    ]);
  });

  test('gives the provider back the ids it gave, whatever ours are', () => {
    const own = (toolCallId: string, providerCallId: string) => ({
      ...call(toolCallId),
      providerCallId,
    });
    const messages = requestAfter([
      user('Hi'),
      step('m1', says('', own('call_1', 'toolu_1'), own('call_2', 'refund:0'))),
      finished('call_2', 'first'),
      finished('call_1', 'one'),
      step('m2', says('', own('call_3', 'refund:0'))),
      finished('call_3', 'second'),
    ]);

    expect(resultsIn(messages)).toEqual({
      toolu_1: 'one',
      refund_0: 'first',
      refund_0_2: 'second',
    });
    expect(messages[1]?.content).toEqual([call('toolu_1'), call('refund_0')]);
  });

  test('gives calls ids and inputs every API takes', () => {
    const messages = requestAfter([
      user('Hi'),
      step('m1', says('', call('refund:0'), call('refund_0', [1]))),
      finished('refund:0', 'first'),
      step('m2', says('', call('refund:0', undefined))),
      finished('refund:0', 'second'),
      step(
        'm3',
        says('', { type: 'tool-call', toolCallId: '', toolName: 'refund', invalidInput: '{' }),
      ),
    ]);

    expect(resultsIn(messages)).toMatchObject({ refund_0: 'first', refund_0_3: 'second' });
    expect(messages[5]).toMatchObject({ content: [{ toolCallId: 'call', invalidInput: '{' }] });
  });

  test.each([
    ['functions.refund', 'functions_refund'],
    ['1st refund!', '_1st_refund_'],
    ['', '_'],
    ['x'.repeat(200), 'x'.repeat(64)],
  ])('gives the call of a tool that the model made up a name every API takes: %s', (made, sent) => {
    const messages = requestAfter([
      user('Hi'),
      step('m1', says('', { ...call('a'), toolName: made })),
      ToolFinished.make({ toolCallId: 'a', toolName: made, output: 'No such tool', isError: true }),
    ]);

    expect(messages[1]?.content).toEqual([{ ...call('a'), toolName: sent }]);
    expect(messages[2]?.content).toMatchObject([{ toolName: sent, output: 'No such tool' }]);
  });

  describe('reasoning', () => {
    const thought = {
      type: 'reasoning',
      text: 'Hm.',
      providerData: { openai: { itemId: 'rs_1', encrypted: 'x' } },
    } as const;
    const text = {
      type: 'text',
      text: 'Four, because',
      providerData: { openai: { itemId: 'msg_1' }, other: { itemId: 'i', kept: true } },
    } as const;
    const message: ModelAssistantMessage = { role: 'assistant', content: [thought, text] };
    const ending = (stopped?: 'max-steps' | 'cancelled' | 'length') =>
      requestAfter([
        user('Hi'),
        AssistantMessage.make({ messageId: 'm1', text: text.text, message, stopped }),
      ])[1];

    test('goes back unchanged with a whole answer', () => {
      expect(ending()).toEqual(message);
      expect(ending('max-steps')).toEqual(message);
    });

    test('of an answer that was cut off is left out, with the ids that need it', () => {
      const without = {
        role: 'assistant',
        content: [{ type: 'text', text: 'Four, because', providerData: { other: { kept: true } } }],
      };

      expect(ending('cancelled')).toEqual(without);
      expect(ending('length')).toEqual(without);
    });
  });

  describe('an answer that was stopped in the middle', () => {
    const stopped = (text: string, how: 'cancelled' | 'max-steps' | 'length' = 'cancelled') =>
      AssistantMessage.make({
        messageId: 'm1',
        text,
        message: { role: 'assistant', content: text },
        stopped: how,
      });
    const note = {
      type: 'text',
      text: expect.stringMatching(/^\(A note .* Your answer .* was cut off/),
    };

    test('is followed by a note, in the next message of the user', () => {
      const messages = requestAfter([user('Hi'), stopped('Hel')], [user('Hm?'), answer('Yes?')]);
      expect(messages).toMatchObject([
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hel' },
        { role: 'user', content: [note, { type: 'text', text: 'Hm?' }] },
        { role: 'assistant' },
        { role: 'user', content: 'And now?' },
      ]);
    });

    test('has none until there is a next message', () => {
      const events = historyOf(inRun('r1', user('Hi'), stopped('Hel')));
      expect(modelMessages(conversationOf(events))).toHaveLength(2);
    });

    test('has none when there is nothing of it, or when it says so itself', () => {
      expect(requestAfter([user('Hi'), stopped(' ')])).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Hi' },
            { type: 'text', text: 'And now?' },
          ],
        },
      ]);
      for (const how of ['max-steps', 'length'] as const) {
        const [, , next] = requestAfter([user('Hi'), stopped('Hel', how)]);
        expect(next).toEqual({ role: 'user', content: 'And now?' });
      }
    });
  });

  describe('files', () => {
    const image = { data: 'iVBORw0=', mediaType: 'image/png' };
    const withFiles = (...files: Array<typeof image & { filename?: string }>) =>
      UserMessage.make({ text: 'Look', files });

    test('go along with the text, or without one', () => {
      const inline = { data: 'data:image/png;base64,iVBORw0=', mediaType: 'image/png' };

      expect(requestAfter([withFiles(image, inline), answer('Nice.')])[0]).toEqual({
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'file', ...image },
          { type: 'file', ...inline },
        ],
      });
      expect(
        requestAfter([UserMessage.make({ text: '', files: [image] }), answer('Nice.')])[0],
      ).toEqual({ role: 'user', content: [{ type: 'file', ...image }] });
    });

    test('behind a URL are left out: the server would fetch what a user names', () => {
      for (const data of [
        'https://169.254.169.254/latest',
        ' https://example.com/a.png',
        'ht\ntps://example.com/a.png',
        'file:///etc/passwd',
      ]) {
        const [first] = requestAfter([
          withFiles({ data, mediaType: 'image/png', filename: 'a.png' }),
          answer('?'),
        ]);

        expect(JSON.stringify(first)).not.toContain('"file"');
        expect(JSON.stringify(first)).toMatch(/a\.png.*left out/);
      }
    });

    test('behind a URL you allow go along', () => {
      const file = { data: 'https://files.example.com/a.png', mediaType: 'image/png' };
      const conversation = conversationOf(historyOf(inRun('r1', withFiles(file))));
      const allowFileUrl = (url: string) => url.startsWith('https://files.example.com/');

      expect(modelMessages(conversation, { allowFileUrl })[0]?.content).toContainEqual({
        type: 'file',
        ...file,
      });
    });

    test('that two turns in a row failed on are left out, so that the next one can work', () => {
      const failed = withFiles({ ...image, data: 'broken' });

      expect(JSON.stringify(requestAfter([failed])[0])).toContain('"file"');
      expect(JSON.stringify(requestAfter([failed], [user('Again')])[0])).toMatch(/left out/);
    });
  });

  describe('what a tool has shown the model', () => {
    type Content = NonNullable<Parameters<typeof ToolFinished.make>[0]['content']>;
    const png = { type: 'file', data: 'iVBORw0=', mediaType: 'image/png' } as const;
    const shows = (content: Content, isError?: boolean) =>
      ToolFinished.make({ ...finished('a', { width: 800 }, isError).payload, content });
    const looks = step('m1', says('', call('a')));
    /** The result of the call in the request after a turn with `content`, and other turns. */
    const resultAfter = (content: Content, ...later: Unbound[][]) => {
      const [, , { content: [result] = [] } = {}] = requestAfter(
        [user('Look'), looks, shows(content), ...(later.length > 0 ? [] : [answer('Nice.')])],
        ...later,
      );
      return result;
    };

    test('goes to it in every request, in the order that the tool gave', () => {
      const content = [
        { type: 'text', text: 'Before' },
        png,
        { type: 'text', text: 'After' },
        { ...png, filename: 'after.png' },
      ] as const;

      expect(resultAfter([...content])).toEqual({
        type: 'tool-result',
        toolCallId: 'a',
        toolName: 'refund',
        output: { width: 800 },
        content,
      });
      expect(resultAfter([...content], [answer('Nice.')], [user('And?'), answer('Yes.')])).toEqual(
        resultAfter([...content]),
      );
    });

    test('is not there where there is nothing in it, or the call has failed', () => {
      expect(resultAfter([])).not.toHaveProperty('content');
      expect(resultAfter([{ type: 'text', text: ' ' }])).not.toHaveProperty('content');
      const [, , failed] = requestAfter([user('Look'), looks, shows([png], true), answer('Oh.')]);
      expect(failed?.content[0]).not.toHaveProperty('content');
    });

    test('has a note for a file that is not there, or behind a URL', () => {
      const { data: _, ...gone } = png;
      const note = (name: string) => ({
        type: 'text',
        text: `(The file "${name}" was left out.)`,
      });

      expect(
        resultAfter([
          { ...gone, size: 5 },
          { ...png, data: 'https://169.254.169.254/latest', filename: 'a.png' },
          png,
        ]),
      ).toHaveProperty('content', [note('image/png'), note('a.png'), png]);
    });

    test('has a note for a file that two turns in a row failed on', () => {
      const texts = [{ type: 'text', text: '(The file "image/png" was left out.)' }];

      expect(resultAfter([png], [])).toHaveProperty('content', [png]);
      expect(resultAfter([png], [user('Again')])).toHaveProperty('content', texts);
      // Whatever else has failed since: it was not this one.
      expect(resultAfter([png], [answer('Nice.')], [user('Again')], [user('Hm')])).toHaveProperty(
        'content',
        [png],
      );
    });
  });
});
