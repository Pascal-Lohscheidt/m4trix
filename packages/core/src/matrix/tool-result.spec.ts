import { Result } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { base64Of, sizeOfBase64 } from './base64.js';
import { modelContentOf, partsOfReturn, ToolResult } from './tool-result.js';

const file = (data: unknown, more: object = {}) => ({
  type: 'file',
  mediaType: 'image/png',
  data,
  ...more,
});
/** What a model gets for `parts`, or what is wrong with them. */
const shown = (parts: unknown) => {
  const result = modelContentOf(parts);
  return Result.isSuccess(result)
    ? result.success
    : result.failure.map(({ path, message }) => `${path}: ${message}`);
};

describe('modelContentOf', () => {
  test('is the texts and files in their order, the files as base64', () => {
    const bytes = new TextEncoder().encode('xhix');

    expect(
      shown([
        { type: 'text', text: 'Before' },
        file(new TextEncoder().encode('hi')),
        { type: 'text', text: 'After' },
        // A part of a larger buffer, as `Buffer` gives them.
        file(bytes.subarray(1, 3), { filename: 'after.png' }),
        file(Buffer.from('hi')),
        file('aGk='),
        file('data:image/png;base64,aGk='),
        file('aG\nk=\n'),
      ]),
    ).toEqual([
      { type: 'text', text: 'Before' },
      file('aGk='),
      { type: 'text', text: 'After' },
      file('aGk=', { filename: 'after.png' }),
      file('aGk='),
      file('aGk='),
      file('aGk='),
      file('aGk='),
    ]);
  });

  test('takes nothing else along: it is stored, and goes to a provider', () => {
    expect(
      shown([{ type: 'text', text: 'Hi', secret: 1 }, file('aGk=', { secret: 1, size: 2 })]),
    ).toEqual([{ type: 'text', text: 'Hi' }, file('aGk=')]);
  });

  test('has no empty texts, which providers refuse, and is nothing without the rest', () => {
    expect(shown([{ type: 'text', text: ' \n' }, file('aGk=')])).toEqual([file('aGk=')]);
    expect(shown([{ type: 'text', text: '' }])).toBeUndefined();
    expect(shown([])).toBeUndefined();
    expect(shown(undefined)).toBeUndefined();
  });

  test('says all that is wrong with it, and where', () => {
    expect(
      shown([
        { type: 'text', text: 'Fine' },
        { type: 'text', text: 7 },
        { type: 'image', image: 'aGk=' },
        null,
        file('aGk=', { mediaType: 'png' }),
        file('aGk=', { filename: 7 }),
        file('https://example.com/a.png'),
        file(new Uint8Array()),
        file('data:image/png;base64,'),
        file('not base64!'),
        file(new ArrayBuffer(2)),
      ]),
    ).toEqual([
      'content[1].text: Expected a string',
      'content[2].type: Expected "text" or "file"',
      'content[3].type: Expected "text" or "file"',
      'content[4].mediaType: Expected a media type, such as "image/png"',
      'content[5].filename: Expected a string',
      'content[6].data: Expected a Uint8Array, or base64, got a URL: read what is behind it',
      'content[7].data: The file is empty',
      'content[8].data: The file is empty',
      'content[9].data: Expected a Uint8Array, or base64: this string is something else',
      'content[10].data: Expected a Uint8Array, or base64',
    ]);
    expect(shown('Hi')).toEqual(['content: Expected a list of texts and files']);
  });
});

describe('partsOfReturn', () => {
  test('knows a result by its mark, not by how it looks', () => {
    const content = [{ type: 'text', text: 'Hi' }] as const;
    const read = { output: 1, content };

    expect(partsOfReturn(new ToolResult(1, content))).toEqual({ output: 1, content });
    // Something that a tool has read, which may come from anybody.
    expect(partsOfReturn(read)).toEqual({ output: read });
    expect(partsOfReturn(JSON.parse(JSON.stringify(new ToolResult(1, content))))).toEqual({
      output: read,
    });
    for (const output of [null, undefined, 'text', 0]) {
      expect(partsOfReturn(output)).toEqual({ output });
    }
  });

  test('knows one that another copy of this package has made', async () => {
    vi.resetModules();
    const other = await import('./tool-result.js');

    expect(other.ToolResult).not.toBe(ToolResult);
    expect(partsOfReturn(new other.ToolResult('ok', []))).toEqual({ output: 'ok', content: [] });
  });
});

describe('base64', () => {
  test.each([1, 2, 3, 4, 0x8000 - 1, 0x8000, 0x8000 * 2 + 1])('of %i bytes', (length) => {
    const bytes = Uint8Array.from({ length }, (_, index) => index % 256);
    const base64 = base64Of(bytes);

    expect(base64).toBe(Buffer.from(bytes).toString('base64'));
    expect(sizeOfBase64(base64)).toBe(length);
    // Some leave the end of it out.
    expect(sizeOfBase64(base64.replace(/=+$/, ''))).toBe(length);
  });

  test('of nothing', () => {
    expect(base64Of(new Uint8Array())).toBe('');
    expect(sizeOfBase64('')).toBe(0);
  });
});
