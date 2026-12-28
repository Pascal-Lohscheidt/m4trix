import { describe, expect, test } from 'vitest';
import { cutError, cutJson, cutText, oneLine, toJson } from './text.js';

describe('a text for a model', () => {
  test('is cut with a note of what is missing, but not within a character', () => {
    expect(cutText('abcdef', 6)).toBe('abcdef');
    expect(cutText('abcdef', 4)).toBe('abcd\n[cut here: 2 more characters]');
    // An emoji takes two places.
    expect(cutText('abc😀f', 4)).toBe('abc\n[cut here: 3 more characters]');
    expect(cutText('abc😀f', 5)).toBe('abc😀\n[cut here: 1 more characters]');
  });

  test('is put on one line', () => {
    expect(oneLine('  a\n\tb c\0d  ')).toBe('a b c d');
    expect(oneLine('abcdef', 4)).toBe('abc…');
    expect(oneLine('ab😀def', 4)).toBe('ab…');
    expect(oneLine('a\ud83db')).toBe('a\ufffdb');
  });

  test('replaces an error only when its message is too long', () => {
    const short = new Error('no');

    expect(cutError(short)).toBe(short);
    expect(cutError('text')).toBe('text');
    expect(cutError(new Error('x'.repeat(100_001)))).toMatchObject({
      message: expect.stringMatching(/^x+\n\[cut here: 1 more characters\]$/),
    });
  });

  test('takes the place of JSON that is too long', () => {
    const short = { a: [1] };

    expect(cutJson(short)).toEqual(short);
    expect(cutJson('x'.repeat(100_001))).toMatch(/^x+\n\[cut here: 1 more characters\]$/);
    expect(cutJson(['x'.repeat(100_000)])).toMatch(/^\["x+\n\[cut here: 4 more characters\]$/);
    expect(cutJson(undefined)).toBeNull();
  });

  test('has no half of a character in it, also not as JSON', () => {
    expect(toJson({ '\ud83d': ['a\udc00', '\\ud83d', '😀'], at: new Date(0) })).toEqual({
      '\ufffd': ['a\ufffd', '\\ud83d', '😀'],
      at: '1970-01-01T00:00:00.000Z',
    });
    expect(toJson(undefined)).toBeNull();
  });
});
