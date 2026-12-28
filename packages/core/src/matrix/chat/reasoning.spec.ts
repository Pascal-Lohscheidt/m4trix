import { expect, test } from 'vitest';
import { withoutReasoning } from './reasoning.js';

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

test('leaves a message without reasoning as it is', () => {
  const message = {
    role: 'assistant' as const,
    content: [
      { type: 'text' as const, text: 'Hi.', providerData: { openai: { itemId: 'msg_1' } } },
    ],
  };

  expect(withoutReasoning(message)).toBe(message);
  expect(withoutReasoning({ role: 'assistant', content: 'Hi.' }).content).toBe('Hi.');
});
