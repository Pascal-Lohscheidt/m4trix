// @vitest-environment node
import { describe, expect, expectTypeOf, test } from 'vitest';
import type { SerializedRunError } from '../agent-network/run-lifecycle.js';
import { ApprovalDecided, UserMessage } from './events.js';
import { approvalDecided, isRunEnd, userMessage } from './page-events.js';

describe('the events a page sends', () => {
  const file = { data: 'aGk=', mediaType: 'text/plain', filename: 'hi.txt' };

  test.each([
    ['a message', UserMessage, userMessage('Hi')],
    ['a message with files', UserMessage, userMessage('Hi', { files: [file] })],
    ['a yes', ApprovalDecided, approvalDecided('call-1', true)],
    ['a no with a reason', ApprovalDecided, approvalDecided('call-1', false, 'Too much')],
  ])('%s is the event the server knows', (_name, definition, { name, payload }) => {
    expect(name).toBe(definition.name);
    expect(definition.fromJson(payload as never).payload).toEqual(payload);
  });

  test('leave out what was not given', () => {
    expect(userMessage('Hi').payload).toEqual({ text: 'Hi' });
    expect(userMessage('Hi', { files: [] }).payload).toEqual({ text: 'Hi' });
    expect(approvalDecided('call-1', true).payload).toEqual({
      toolCallId: 'call-1',
      approved: true,
    });
  });
});

describe('isRunEnd', () => {
  test.each([
    'm4trix:run.completed',
    'm4trix:run.failed',
    'm4trix:run.cancelled',
  ])('%s ends a run', (name) => {
    expect(isRunEnd({ name, payload: {} })).toBe(true);
  });

  test.each([
    'm4trix:child.ended',
    'm4trix:agent.error',
    'chat.assistant-message',
  ])('%s does not', (name) => {
    expect(isRunEnd({ name, payload: {} })).toBe(false);
  });

  test('tells the payloads apart by the name', () => {
    const check = (event: { name: string; payload?: unknown }): void => {
      if (!isRunEnd(event)) return;
      if (event.name === 'm4trix:run.failed') {
        expectTypeOf(event.payload.error).toEqualTypeOf<SerializedRunError>();
      }
      if (event.name === 'm4trix:run.cancelled') {
        expectTypeOf(event.payload.reason).toExtend<string>();
      }
    };
    check({ name: 'other' });
  });
});
