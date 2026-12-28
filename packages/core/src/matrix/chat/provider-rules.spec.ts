import { describe, expect, test } from 'vitest';
import type { ModelAssistantMessage, ModelMessage } from '../model/chat-model.js';
import { call, says } from './chat-history.spec-helper.js';
import { brokenRules } from './provider-rules.spec-helper.js';

const hi: ModelMessage = { role: 'user', content: 'Hi' };
const results = (...ids: string[]): ModelMessage => ({
  role: 'tool',
  content: ids.map((toolCallId) => ({
    type: 'tool-result',
    toolCallId,
    toolName: 'refund',
    output: 'ok',
  })),
});
const thinks = (...content: ModelAssistantMessage['content'] & object): ModelMessage => ({
  role: 'assistant',
  content: [{ type: 'reasoning', text: 'Hm.' }, ...content],
});

/** The checker of the other specs notices what it is there for. */
describe('brokenRules', () => {
  test('accepts a conversation with tools', () => {
    expect(brokenRules([hi, says('', call('a'), call('b')), results('a', 'b')])).toEqual([]);
  });

  test.each<[string, RegExp, ModelMessage[]]>([
    ['nothing', /needs a message/, []],
    ['the model first', /first message/, [says('Hi'), hi]],
    ['the model last', /ends with an assistant/, [hi, says('Hi')]],
    ['two user messages', /two of a role/, [hi, hi]],
    ['an empty text', /empty text/, [{ role: 'user', content: ' ' }]],
    ['an empty text part', /empty text/, [{ role: 'user', content: [{ type: 'text', text: '' }] }]],
    ['no parts', /empty message/, [{ role: 'user', content: [] }]],
    [
      'a file on the web',
      /behind a URL/,
      [{ role: 'user', content: [{ type: 'file', data: 'https://a.b', mediaType: 'a/b' }] }],
    ],
    ['an open call', /unanswered/, [hi, says('', call('a')), hi]],
    ['a missing result', /not one result/, [hi, says('', call('a'), call('b')), results('a')]],
    [
      'results out of order',
      /not one result/,
      [hi, says('', call('a'), call('b')), results('b', 'a')],
    ],
    ['two results', /not one result/, [hi, says('', call('a')), results('a', 'a')]],
    ['a result of nothing', /nobody asked/, [hi, results('a')]],
    [
      'a call id twice',
      /used twice/,
      [hi, says('', call('a')), results('a'), says('', call('a')), results('a')],
    ],
    ['a strange call id', /malformed/, [hi, says('', call('a:0')), results('a:0')]],
    [
      'a strange tool name',
      /malformed tool name/,
      [hi, says('', { ...call('a'), toolName: 'functions.refund' }), results('a')],
    ],
    ['an input that is a list', /no object/, [hi, says('', call('a', [])), results('a')]],
    ['unsigned reasoning', /unsigned/, [hi, thinks({ type: 'text', text: 'Four.' }), hi]],
    ['reasoning alone', /what it led to/, [hi, thinks(), hi]],
    [
      'an item id alone',
      /without its reasoning/,
      [
        hi,
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hi', providerData: { openai: { itemId: 'm' } } }],
        },
        hi,
      ],
    ],
  ])('refuses %s', (_name, rule, messages) => {
    expect(brokenRules(messages).join('\n')).toMatch(rule);
  });
});
