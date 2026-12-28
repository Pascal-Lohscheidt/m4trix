import { expect, test } from 'vitest';
import type { ModelAssistantMessage, ModelMessage } from './chat-model.js';
import { withoutAnyReasoning, withoutReasoning } from './reasoning.js';

test('takes the reasoning away, and the ids that only mean something next to it', () => {
  const text = (providerData: Record<string, unknown>) =>
    withoutReasoning({
      role: 'assistant',
      model: 'm',
      content: [
        { type: 'reasoning', text: 'Hm.' },
        { type: 'text', text: 'Hi.', providerData },
      ],
    });
  const plain = { type: 'text', text: 'Hi.' };

  expect(text({ openai: { itemId: 'msg_1' } })).toEqual({
    role: 'assistant',
    model: 'm',
    content: [plain],
  });
  expect(
    text({ openai: { itemId: 'msg_1', phase: 'final' }, own: 'x', none: null }).content,
  ).toEqual([{ ...plain, providerData: { openai: { phase: 'final' }, own: 'x', none: null } }]);
});

test('takes the ids from an answer without reasoning too: the provider may have forgotten them', () => {
  const providerData = { openai: { itemId: 'msg_1' } };

  expect(
    withoutReasoning({
      role: 'assistant',
      content: [{ type: 'text', text: 'Hi.', providerData }],
    }).content,
  ).toEqual([{ type: 'text', text: 'Hi.' }]);
});

test('leaves a message that has neither as it is', () => {
  const message: ModelAssistantMessage = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Hi.' },
      // Gemini wants this one back with the call.
      {
        type: 'tool-call',
        toolCallId: 'a',
        toolName: 'add',
        input: {},
        providerData: { google: { thoughtSignature: 'x' } },
      },
    ],
  };

  expect(withoutReasoning(message)).toBe(message);
  expect(withoutReasoning({ role: 'assistant', content: 'Hi.' }).content).toBe('Hi.');
});

test('goes through all messages, and says when there was nothing to take away', () => {
  const hi: ModelMessage = { role: 'user', content: 'Hi' };
  const thought: ModelMessage = {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'Hm.' },
      { type: 'text', text: 'Hi.' },
    ],
  };
  const plain: ModelMessage = { role: 'assistant', content: [{ type: 'text', text: 'Hi.' }] };

  expect(withoutAnyReasoning([hi, thought, hi])).toEqual([hi, plain, hi]);
  expect(withoutAnyReasoning([hi, plain, hi])).toBeUndefined();
});
