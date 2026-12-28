import { describe, expect, test } from 'vitest';
import {
  childContextPrefix,
  isChildContext,
  newChildContext,
  toolCallOfContext,
} from './child-context.js';

describe('the conversation of a child run', () => {
  test('is named after the one it belongs to and the tool call that began it', () => {
    const id = newChildContext('chat-1', 'call-1');

    expect(id).toMatch(/^chat-1\/m4trix:child\/call-1\/[0-9a-f-]{36}$/);
    expect(id.startsWith(childContextPrefix('chat-1'))).toBe(true);
    expect(toolCallOfContext(id)).toBe('call-1');
    // The same call may be made again, and some providers start their ids anew in every answer.
    expect(newChildContext('chat-1', 'call-1')).not.toBe(id);
  });

  test('has no call in it when no tool began the run', () => {
    const id = newChildContext('chat-1');

    expect(id).toMatch(/^chat-1\/m4trix:child\/[0-9a-f-]{36}$/);
    expect(toolCallOfContext(id)).toBeUndefined();
  });

  test('belongs to the conversation at the top, however deep the run is', () => {
    let id = 'chat-1';
    for (let depth = 0; depth < 50; depth++) id = newChildContext(id, `call-${depth}`);

    expect(id).toMatch(/^chat-1\/m4trix:child\/call-49\/[0-9a-f-]{36}$/);
  });

  test.each([
    'a/b',
    '/',
    'x/m4trix:child/y',
    '%_\\',
    '👋',
  ])('keeps a call with the id %j', (call) => {
    expect(toolCallOfContext(newChildContext('chat/1', call))).toBe(call);
  });

  test('has no call in it whose id is too long for the index of a database', () => {
    // Some proxies put what a model thought into the ids of its calls.
    const id = newChildContext('chat-1', `call_1__thought__${'x'.repeat(5_000)}`);

    expect(id).toMatch(/^chat-1\/m4trix:child\/[0-9a-f-]{36}$/);
    expect(toolCallOfContext(newChildContext('chat-1', 'x'.repeat(200)))).toHaveLength(200);
  });

  test('is told apart from every other one', () => {
    for (const id of [
      'chat-1',
      '',
      'chat/m4trix',
      'm4trix:child',
      'call-1/0b1c',
      'a/m4trix:children/b',
    ]) {
      expect([id, isChildContext(id), toolCallOfContext(id)]).toEqual([id, false, undefined]);
    }
    expect(isChildContext(newChildContext('chat-1'))).toBe(true);
  });
});
