import { expect, test } from 'vitest';
import type { ChatMessage } from './chat-message.js';
import { userMessage } from './page-events.js';
import { isIn, isShown, type Sending } from './sending.js';

const parts = [{ type: 'text' as const, text: 'Hi' }];
const sending = (runId: string): Sending => ({
  runId,
  event: userMessage('Hi'),
  state: 'arrived',
  line: new AbortController(),
  resolve: () => {},
  reject: () => {},
});

test('a message is there in its own run, or in the one that has taken it', () => {
  const messages: ChatMessage[] = [
    { id: 'e1', role: 'user', runId: 'second', sentAs: 'first', parts },
    { id: 'a1', role: 'assistant', runId: 'second', parts: [], status: 'running' },
  ];
  expect(isShown(messages, sending('first'))).toBe(true);
  // The run that has taken the first message is about to say what it has begun with.
  expect(isShown(messages, sending('second'))).toBe(false);
  const both: ChatMessage[] = [...messages, { id: 'e2', role: 'user', runId: 'second', parts }];
  expect(isIn(both, sending('second'))).toBe(true);
});

test('one that waits is shown, but not in the chat yet', () => {
  const messages: ChatMessage[] = [
    { id: 'e1', role: 'user', runId: 'first', parts, isWaiting: true },
  ];
  expect(isShown(messages, sending('first'))).toBe(true);
  expect(isIn(messages, sending('first'))).toBe(false);
});
