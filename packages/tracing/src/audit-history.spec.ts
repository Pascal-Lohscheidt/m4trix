import { describe, expect, it } from 'vitest';
import { mergeTraceAnnotation } from './annotation-merge.js';
import {
  type AnnotationHistoryEntry,
  createHistoryEntry,
  HISTORY_ANNOTATION_KEY,
  historyAnnotationPatch,
  readAnnotationHistory,
} from './audit-history.js';

describe('audit-history', () => {
  const t1 = new Date('2026-06-01T10:00:00.000Z');
  const t2 = new Date('2026-06-01T10:00:05.000Z');

  describe('createHistoryEntry', () => {
    it('creates an entry with timestamp-prefixed unique id and trimmed fields', () => {
      const entry = createHistoryEntry(
        {
          kind: 'label',
          target: ' pii ',
          oldValue: null,
          newValue: 'freeOfPII',
          author: ' alice ',
          note: ' verified clean ',
        },
        t1,
      );

      expect(entry).toEqual({
        id: expect.stringMatching(/^2026-06-01T10:00:00\.000Z_[0-9a-f]{8}$/),
        kind: 'label',
        target: 'pii',
        oldValue: null,
        newValue: 'freeOfPII',
        author: 'alice',
        note: 'verified clean',
        timestamp: '2026-06-01T10:00:00.000Z',
      });
    });

    it('omits blank optional author/note and normalizes undefined values to null', () => {
      const entry = createHistoryEntry(
        {
          kind: 'keep',
          target: 'keep',
          oldValue: undefined,
          newValue: false,
          author: '   ',
          note: '',
          id: 'custom-id',
        },
        t1,
      );

      expect(entry).toEqual({
        id: 'custom-id',
        kind: 'keep',
        target: 'keep',
        oldValue: null,
        newValue: false,
        timestamp: '2026-06-01T10:00:00.000Z',
      });
      expect(entry).not.toHaveProperty('author');
      expect(entry).not.toHaveProperty('note');
    });

    it('preserves falsy non-undefined values like 0 and empty string', () => {
      const entry = createHistoryEntry(
        { kind: 'score', target: 'accuracy', oldValue: 0, newValue: '' },
        t1,
      );
      expect(entry.oldValue).toBe(0);
      expect(entry.newValue).toBe('');
    });

    it('rejects empty targets and unknown kinds', () => {
      expect(() =>
        createHistoryEntry({ kind: 'label', target: '   ', oldValue: null, newValue: 'x' }, t1),
      ).toThrow('target must not be empty');
      expect(() =>
        createHistoryEntry(
          {
            kind: 'unknown' as AnnotationHistoryEntry['kind'],
            target: 'x',
            oldValue: null,
            newValue: 'y',
          },
          t1,
        ),
      ).toThrow('Invalid history entry kind');
    });
  });

  describe('historyAnnotationPatch', () => {
    it('builds a map keyed by entry id under annotation.history', () => {
      const entry = createHistoryEntry(
        { kind: 'label', target: 'pii', oldValue: null, newValue: 'redacted', id: 'e1' },
        t1,
      );
      expect(historyAnnotationPatch(entry)).toEqual({
        [HISTORY_ANNOTATION_KEY]: { e1: entry },
      });
    });

    it('supports multiple entries and returns an empty patch for an empty array', () => {
      const first = createHistoryEntry(
        { kind: 'correction', target: 'correction', oldValue: null, newValue: 'ref1', id: 'e1' },
        t1,
      );
      const second = createHistoryEntry(
        { kind: 'label', target: 'pii', oldValue: 'freeOfPII', newValue: 'unreviewed', id: 'e2' },
        t1,
      );

      expect(historyAnnotationPatch([first, second])).toEqual({
        history: { e1: first, e2: second },
      });
      expect(historyAnnotationPatch([])).toEqual({});
    });

    it('deep-merges concurrent history edits without losing entries', () => {
      const first = createHistoryEntry(
        { kind: 'label', target: 'pii', oldValue: null, newValue: 'freeOfPII', author: 'alice' },
        t1,
      );
      const second = createHistoryEntry(
        { kind: 'score', target: 'quality', oldValue: null, newValue: 0.9, author: 'bob' },
        t2,
      );

      let annotation = mergeTraceAnnotation({ existing: true }, historyAnnotationPatch(first));
      annotation = mergeTraceAnnotation(annotation, historyAnnotationPatch(second));

      expect(annotation).toMatchObject({ existing: true });
      expect(readAnnotationHistory(annotation)).toEqual([first, second]);
    });

    it('rejects entries with empty ids', () => {
      expect(() =>
        historyAnnotationPatch({
          id: '  ',
          kind: 'label',
          target: 'pii',
          oldValue: null,
          newValue: 'redacted',
          timestamp: t1.toISOString(),
        }),
      ).toThrow('id must not be empty');
    });
  });

  describe('readAnnotationHistory', () => {
    it('sorts entries ascending by timestamp, then id', () => {
      const late = createHistoryEntry(
        { kind: 'label', target: 'split', oldValue: null, newValue: 'eval', id: 'z-late' },
        t2,
      );
      const earlyB = createHistoryEntry(
        { kind: 'label', target: 'pii', oldValue: null, newValue: 'redacted', id: 'b-early' },
        t1,
      );
      const earlyA = createHistoryEntry(
        { kind: 'keep', target: 'keep', oldValue: false, newValue: true, id: 'a-early' },
        t1,
      );

      const annotation = {
        history: {
          [late.id]: late,
          [earlyB.id]: earlyB,
          [earlyA.id]: earlyA,
        },
      };

      expect(readAnnotationHistory(annotation)).toEqual([earlyA, earlyB, late]);
    });

    it('ignores malformed entries and handles missing/non-object history', () => {
      expect(readAnnotationHistory(undefined)).toEqual([]);
      expect(readAnnotationHistory({})).toEqual([]);
      expect(readAnnotationHistory({ history: [] })).toEqual([]);
      expect(readAnnotationHistory({ history: 'corrupt' })).toEqual([]);

      const parsed = readAnnotationHistory({
        history: {
          validWithKeyId: {
            kind: 'label',
            target: 'pii',
            oldValue: null,
            newValue: 'freeOfPII',
            timestamp: t1.toISOString(),
          },
          badKind: {
            id: 'bad-kind',
            kind: 'bogus',
            target: 'pii',
            oldValue: null,
            newValue: 'x',
            timestamp: t1.toISOString(),
          },
          missingTarget: {
            id: 'no-target',
            kind: 'label',
            target: '  ',
            oldValue: null,
            newValue: 'x',
            timestamp: t1.toISOString(),
          },
          missingTimestamp: {
            id: 'no-ts',
            kind: 'label',
            target: 'pii',
            oldValue: null,
            newValue: 'x',
          },
          notObject: 42,
        },
      });

      expect(parsed).toEqual([
        {
          id: 'validWithKeyId',
          kind: 'label',
          target: 'pii',
          oldValue: null,
          newValue: 'freeOfPII',
          timestamp: t1.toISOString(),
        },
      ]);
    });
  });
});
