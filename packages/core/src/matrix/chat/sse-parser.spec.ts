// @vitest-environment node
import { describe, expect, test } from 'vitest';
import { formatSSE, SSE_HEARTBEAT } from '../io/protocols/sse.js';
import { sseParser } from './sse-parser.js';

const parse = (...chunks: string[]) => {
  const parser = sseParser();
  return chunks.flatMap((chunk) => parser(chunk));
};

/** `text` cut at every place, and into single characters. */
const cuts = (text: string): string[][] => [
  ...Array.from(text, (_, at) => [text.slice(0, at), text.slice(at)]),
  [...text],
];

describe('sseParser', () => {
  test.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('reads frames whose lines end with %s, wherever the chunks are cut', (_name, end) => {
    const text = ['id: 1', 'event: a', 'data: one', '', ': ping', '', 'data: two', '', ''].join(
      end,
    );
    const frames = [
      { id: '1', data: 'one' },
      { id: '1', data: 'two' },
    ];
    expect(parse(text)).toEqual(frames);
    for (const chunks of cuts(text)) {
      expect(parse(...chunks)).toEqual(frames);
      // A chunk may bring no more than a part of a character.
      expect(parse(...chunks.flatMap((chunk) => ['', chunk]))).toEqual(frames);
    }
  });

  test('joins several data lines with a newline', () => {
    expect(parse('data: {\ndata:   "a": 1\ndata: }\n\n')).toEqual([{ data: '{\n  "a": 1\n}' }]);
  });

  test('takes a value with or without the space, and only one space off', () => {
    expect(parse('data:a\n\ndata: a\n\ndata:  a\n\n')).toEqual([
      { data: 'a' },
      { data: 'a' },
      { data: ' a' },
    ]);
  });

  test('takes a field without a colon as empty, and skips fields it does not know', () => {
    expect(parse('data\n\nretry: 10\nfoo\ndata: a\n\n')).toEqual([{ data: '' }, { data: 'a' }]);
  });

  test('tells of an id without data: a position before the first event', () => {
    expect(parse('id: a/b/c\n\n')).toEqual([{ id: 'a/b/c' }]);
  });

  test('says nothing for comments and empty lines', () => {
    expect(parse(SSE_HEARTBEAT, '\n\n\n', SSE_HEARTBEAT)).toEqual([]);
  });

  test('keeps the id for the events after it, until another or an empty one comes', () => {
    expect(parse('id: 1\ndata: a\n\ndata: b\n\nid: 2\ndata: c\n\nid\ndata: d\n\n')).toEqual([
      { id: '1', data: 'a' },
      { id: '1', data: 'b' },
      { id: '2', data: 'c' },
      { data: 'd' },
    ]);
  });

  test('ignores an id with a NUL in it', () => {
    expect(parse('id: 1\ndata: a\n\nid: 2\0\ndata: b\n\n')).toEqual([
      { id: '1', data: 'a' },
      { id: '1', data: 'b' },
    ]);
  });

  test('does not count a frame that the end of the connection cut off', () => {
    expect(parse('id: 1\ndata: a\n\nid: 2\ndata: b')).toEqual([{ id: '1', data: 'a' }]);
    expect(parse('id: 1\ndata: a\n\nid: 2\ndata: b\n')).toEqual([{ id: '1', data: 'a' }]);
  });

  test('reads what formatSSE writes', () => {
    const envelope = {
      name: 'chat.text-delta',
      meta: { runId: 'r', contextId: 'c' },
      payload: { text: 'a\r\nb\n\nc   äöü 🙂' },
    };
    const [frame, ...more] = parse(...formatSSE(envelope, { id: 'c/r/1' }));
    expect(more).toEqual([]);
    expect(frame?.id).toBe('c/r/1');
    expect(JSON.parse(frame?.data ?? '')).toEqual(envelope);
  });
});
