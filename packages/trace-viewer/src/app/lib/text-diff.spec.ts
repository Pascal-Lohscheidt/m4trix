import { describe, expect, it } from 'vitest';
import { computeLineDiff, summarizeDiff } from './text-diff';

describe('computeLineDiff', () => {
  it('returns empty diff for two empty strings', () => {
    const diff = computeLineDiff('', '');
    expect(diff).toEqual([]);
    expect(summarizeDiff(diff)).toEqual({
      added: 0,
      removed: 0,
      unchanged: 0,
      hasChanges: false,
    });
  });

  it('marks identical multiline strings as unchanged', () => {
    const diff = computeLineDiff('alpha\nbeta\ngamma', 'alpha\nbeta\ngamma');
    expect(diff).toEqual([
      { kind: 'same', text: 'alpha', oldLine: 1, newLine: 1 },
      { kind: 'same', text: 'beta', oldLine: 2, newLine: 2 },
      { kind: 'same', text: 'gamma', oldLine: 3, newLine: 3 },
    ]);
    expect(summarizeDiff(diff)).toEqual({
      added: 0,
      removed: 0,
      unchanged: 3,
      hasChanges: false,
    });
  });

  it('detects single-line replacement with shared prefix and suffix', () => {
    const diff = computeLineDiff('line 1\nold line\nline 3', 'line 1\nnew line\nline 3');
    expect(diff).toEqual([
      { kind: 'same', text: 'line 1', oldLine: 1, newLine: 1 },
      { kind: 'remove', text: 'old line', oldLine: 2 },
      { kind: 'add', text: 'new line', newLine: 2 },
      { kind: 'same', text: 'line 3', oldLine: 3, newLine: 3 },
    ]);
    expect(summarizeDiff(diff)).toEqual({
      added: 1,
      removed: 1,
      unchanged: 2,
      hasChanges: true,
    });
  });

  it('handles pure insertions and pure deletions', () => {
    const inserted = computeLineDiff('', 'first\nsecond');
    expect(inserted.map((line) => [line.kind, line.text])).toEqual([
      ['add', 'first'],
      ['add', 'second'],
    ]);

    const deleted = computeLineDiff('first\nsecond', '');
    expect(deleted.map((line) => [line.kind, line.text])).toEqual([
      ['remove', 'first'],
      ['remove', 'second'],
    ]);
  });

  it('normalizes CRLF line endings', () => {
    const diff = computeLineDiff('a\r\nb\r\nc', 'a\nb\nd');
    expect(diff.map((line) => [line.kind, line.text])).toEqual([
      ['same', 'a'],
      ['same', 'b'],
      ['remove', 'c'],
      ['add', 'd'],
    ]);
  });
});
