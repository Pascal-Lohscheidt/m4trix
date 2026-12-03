import { describe, expect, it } from 'vitest';
import { mergeTraceAnnotation } from './annotation-merge.js';
import { readAnnotationHistory } from './audit-history.js';
import {
  CORRECTION_ANNOTATION_KEY,
  correctionAnnotationPatch,
  correctionPayloadPath,
  readCorrection,
} from './corrections.js';
import { isExportSafePii, labelAnnotationPatch, readLabels } from './labels.js';

describe('corrections', () => {
  const t1 = new Date('2026-06-01T10:00:00.000Z');
  const t2 = new Date('2026-06-01T10:05:00.000Z');
  const t3 = new Date('2026-06-01T10:10:00.000Z');

  describe('correctionPayloadPath', () => {
    it('formats the correction payload path', () => {
      expect(CORRECTION_ANNOTATION_KEY).toBe('correction');
      expect(correctionPayloadPath('trace-1', 'run-2', 'abc123')).toBe(
        'traces/trace-1/payloads/run-2/correction-abc123.json',
      );
      expect(correctionPayloadPath(' t1 ', ' r1 ', ' c1 ')).toBe(
        'traces/t1/payloads/r1/correction-c1.json',
      );
    });

    it('rejects empty traceId, runId, or id', () => {
      expect(() => correctionPayloadPath(' ', 'r1', 'c1')).toThrow('traceId must not be empty');
      expect(() => correctionPayloadPath('t1', ' ', 'c1')).toThrow('runId must not be empty');
      expect(() => correctionPayloadPath('t1', 'r1', ' ')).toThrow(
        'Correction id must not be empty',
      );
    });
  });

  describe('correctionAnnotationPatch', () => {
    it('validates outputRef and author', () => {
      expect(() =>
        correctionAnnotationPatch({ outputRef: '  ', author: 'alice' }, undefined, t1),
      ).toThrow('outputRef must not be empty');
      expect(() =>
        correctionAnnotationPatch(
          { outputRef: 'traces/t1/payloads/r1/correction-1.json', author: '  ' },
          undefined,
          t1,
        ),
      ).toThrow('author must not be empty');
    });

    it('sets correction, resets pii to unreviewed, and logs only correction history when pii was already unreviewed', () => {
      const ref = correctionPayloadPath('t1', 'r1', '1');
      const patch = correctionAnnotationPatch(
        { outputRef: ref, author: ' alice ', note: ' fixed hallucination ' },
        undefined,
        t1,
      );

      const merged = mergeTraceAnnotation(undefined, patch);
      expect(readCorrection(merged)).toEqual({
        outputRef: ref,
        author: 'alice',
        createdAt: t1.toISOString(),
        note: 'fixed hallucination',
      });
      expect(readLabels(merged)).toEqual({ pii: 'unreviewed' });
      expect(isExportSafePii(merged)).toBe(false);

      const history = readAnnotationHistory(merged);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        kind: 'correction',
        target: 'correction',
        oldValue: null,
        newValue: {
          outputRef: ref,
          author: 'alice',
          createdAt: t1.toISOString(),
          note: 'fixed hallucination',
        },
        author: 'alice',
        note: 'fixed hallucination',
        timestamp: t1.toISOString(),
      });
    });

    it('resets export-safe pii to unreviewed and appends both correction and pii reset history entries', () => {
      const piiPatch = labelAnnotationPatch(
        { traceId: 't1', runId: 'r1', group: 'pii', value: 'freeOfPII', author: 'reviewer' },
        undefined,
        t1,
      ).patch;
      const splitPatch = labelAnnotationPatch(
        { traceId: 't1', runId: 'r1', group: 'split', value: 'eval', author: 'reviewer' },
        mergeTraceAnnotation(undefined, piiPatch),
        t1,
      ).patch;
      const existing = mergeTraceAnnotation(mergeTraceAnnotation(undefined, piiPatch), splitPatch);
      expect(isExportSafePii(existing)).toBe(true);

      const ref = correctionPayloadPath('t1', 'r1', '2');
      const corrPatch = correctionAnnotationPatch(
        { outputRef: ref, author: 'editor', note: 'updated tool args' },
        existing,
        t2,
      );

      const merged = mergeTraceAnnotation(existing, corrPatch);

      expect(isExportSafePii(merged)).toBe(false);
      expect(readLabels(merged)).toEqual({
        pii: 'unreviewed',
        split: 'eval',
      });
      expect(readCorrection(merged)).toEqual({
        outputRef: ref,
        author: 'editor',
        createdAt: t2.toISOString(),
        note: 'updated tool args',
      });

      const history = readAnnotationHistory(merged);
      const t2Entries = history.filter((entry) => entry.timestamp === t2.toISOString());
      expect(t2Entries).toHaveLength(2);
      expect(t2Entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'correction',
            target: 'correction',
            oldValue: null,
            newValue: {
              outputRef: ref,
              author: 'editor',
              createdAt: t2.toISOString(),
              note: 'updated tool args',
            },
            author: 'editor',
            note: 'updated tool args',
          }),
          expect.objectContaining({
            kind: 'label',
            target: 'pii',
            oldValue: 'freeOfPII',
            newValue: 'unreviewed',
            author: 'editor',
          }),
        ]),
      );
    });

    it('clears previous note when replacing a correction without a note and records prior correction in history', () => {
      const firstRef = correctionPayloadPath('t1', 'r1', '1');
      const secondRef = correctionPayloadPath('t1', 'r1', '2');

      const firstAnnotation = mergeTraceAnnotation(
        undefined,
        correctionAnnotationPatch(
          { outputRef: firstRef, author: 'alice', note: 'initial fix' },
          undefined,
          t1,
        ),
      );

      const secondAnnotation = mergeTraceAnnotation(
        firstAnnotation,
        correctionAnnotationPatch({ outputRef: secondRef, author: 'bob' }, firstAnnotation, t3),
      );

      expect(readCorrection(secondAnnotation)).toEqual({
        outputRef: secondRef,
        author: 'bob',
        createdAt: t3.toISOString(),
      });
      expect(readCorrection(secondAnnotation)).not.toHaveProperty('note');

      const history = readAnnotationHistory(secondAnnotation);
      expect(history).toHaveLength(2);
      expect(history[1]).toMatchObject({
        kind: 'correction',
        target: 'correction',
        oldValue: {
          outputRef: firstRef,
          author: 'alice',
          createdAt: t1.toISOString(),
          note: 'initial fix',
        },
        newValue: {
          outputRef: secondRef,
          author: 'bob',
          createdAt: t3.toISOString(),
        },
        author: 'bob',
      });
    });
  });

  describe('readCorrection', () => {
    it('returns undefined for missing or malformed correction entries', () => {
      expect(readCorrection(undefined)).toBeUndefined();
      expect(readCorrection({})).toBeUndefined();
      expect(readCorrection({ correction: 'bad' })).toBeUndefined();
      expect(readCorrection({ correction: { outputRef: 'x', author: 'a' } })).toBeUndefined();
      expect(
        readCorrection({ correction: { outputRef: '', author: 'a', createdAt: t1.toISOString() } }),
      ).toBeUndefined();
    });
  });
});
