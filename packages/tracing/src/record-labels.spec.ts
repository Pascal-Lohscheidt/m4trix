import { describe, expect, it } from 'vitest';
import { readAnnotationHistory } from './audit-history.js';
import {
  buildRecordTimeAnnotation,
  extractRecordTimeAnnotation,
  mergeRecordTimeLabelsIfAbsent,
  sanitizeRecordTimeLabels,
  TRACER_LABEL_AUTHOR,
  tracerLabelHistoryId,
} from './record-labels.js';
import type { TagGroupDefinition, TraceAnnotation } from './types.js';

describe('record-labels', () => {
  const definitions: TagGroupDefinition[] = [
    { name: 'quality', values: ['good', 'bad'] },
    { name: 'issues', values: ['hallucination', 'tone', 'latency'], multiple: true },
  ];

  it('produces trimmed deterministic tracer label history ids', () => {
    expect(TRACER_LABEL_AUTHOR).toBe('tracer');
    expect(tracerLabelHistoryId('pii')).toBe('tracer:label:pii');
    expect(tracerLabelHistoryId('  user-tier  ')).toBe('tracer:label:user-tier');
  });

  describe('sanitizeRecordTimeLabels', () => {
    it('returns empty results for undefined labels', () => {
      expect(sanitizeRecordTimeLabels(undefined)).toEqual({ valid: {}, errors: [] });
    });

    it('allows all four built-in pii values and rejects invalid pii values', () => {
      for (const pii of ['unreviewed', 'freeOfPII', 'containsPII', 'redacted'] as const) {
        expect(sanitizeRecordTimeLabels({ pii })).toEqual({
          valid: { pii },
          errors: [],
        });
      }

      const invalid = sanitizeRecordTimeLabels({ pii: 'safe' });
      expect(invalid.valid).toEqual({});
      expect(invalid.errors).toHaveLength(1);
      expect(invalid.errors[0]).toMatchObject({
        group: 'pii',
        message: expect.stringMatching(/Invalid value "safe"/),
        error: expect.any(Error),
      });
    });

    it('silently omits null, empty string, and empty array values for suppression', () => {
      const result = sanitizeRecordTimeLabels(
        {
          pii: null,
          quality: '',
          issues: [],
          env: 'prod',
        },
        definitions,
      );

      expect(result).toEqual({
        valid: { env: 'prod' },
        errors: [],
      });
    });

    it('collects invalid entries without dropping valid sibling entries', () => {
      const result = sanitizeRecordTimeLabels(
        {
          pii: 'freeOfPII',
          quality: 'terrible',
          issues: ['tone', 'tone'],
          'user-tier': 'enterprise',
        },
        definitions,
      );

      expect(result.valid).toEqual({
        pii: 'freeOfPII',
        issues: ['tone'],
        'user-tier': 'enterprise',
      });
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.group).toBe('quality');
      expect(result.errors[0]?.error).toBeInstanceOf(Error);
    });

    it('rejects multiple values for single-value groups while preserving other entries', () => {
      const result = sanitizeRecordTimeLabels(
        {
          pii: ['freeOfPII', 'redacted'],
          quality: 'good',
        },
        definitions,
      );

      expect(result.valid).toEqual({ quality: 'good' });
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.group).toBe('pii');
    });
  });

  describe('buildRecordTimeAnnotation', () => {
    it('returns undefined when labels has no keys', () => {
      expect(buildRecordTimeAnnotation({}, '2026-01-01T00:00:00.000Z')).toBeUndefined();
    });

    it('builds deterministic labels and history entries for string and string[] values', () => {
      const ts = '2026-01-01T00:00:00.000Z';
      const first = buildRecordTimeAnnotation(
        { pii: 'freeOfPII', issues: ['hallucination', 'tone'] },
        ts,
      );
      const second = buildRecordTimeAnnotation(
        { pii: 'freeOfPII', issues: ['hallucination', 'tone'] },
        ts,
      );

      expect(first).toEqual(second);
      expect(first).toEqual({
        labels: {
          pii: 'freeOfPII',
          issues: ['hallucination', 'tone'],
        },
        history: {
          'tracer:label:pii': {
            id: 'tracer:label:pii',
            kind: 'label',
            target: 'labels.pii',
            oldValue: null,
            newValue: 'freeOfPII',
            author: 'tracer',
            timestamp: ts,
          },
          'tracer:label:issues': {
            id: 'tracer:label:issues',
            kind: 'label',
            target: 'labels.issues',
            oldValue: null,
            newValue: ['hallucination', 'tone'],
            author: 'tracer',
            timestamp: ts,
          },
        },
      });
      expect(readAnnotationHistory(first)).toHaveLength(2);
    });
  });

  describe('extractRecordTimeAnnotation', () => {
    const ts = '2026-01-01T00:00:00.000Z';

    it('returns undefined for undefined or non-tracer annotations', () => {
      expect(extractRecordTimeAnnotation(undefined)).toBeUndefined();
      expect(extractRecordTimeAnnotation({ local: true })).toBeUndefined();
      expect(
        extractRecordTimeAnnotation({
          labels: { pii: 'freeOfPII' },
          history: {
            'human-1': {
              id: 'human-1',
              kind: 'label',
              target: 'pii',
              oldValue: null,
              newValue: 'freeOfPII',
              author: 'alice',
              timestamp: ts,
            },
          },
        }),
      ).toBeUndefined();
    });

    it('extracts only tracer-seeded pairs and strips local edits, human labels, and extra fields', () => {
      const seed = buildRecordTimeAnnotation(
        { pii: 'freeOfPII', issues: ['tone'], env: 'staging' },
        ts,
      );
      const mixed: TraceAnnotation = {
        local: true,
        scores: { quality: { value: 1 } },
        labels: {
          ...(seed?.labels as Record<string, unknown>),
          // Human overrode `env` locally, so value no longer matches tracer history `newValue`.
          env: 'prod',
          // Human added a new label without tracer history.
          quality: 'good',
        },
        history: {
          ...(seed?.history as Record<string, unknown>),
          'human-1': {
            id: 'human-1',
            kind: 'label',
            target: 'quality',
            oldValue: null,
            newValue: 'good',
            author: 'alice',
            timestamp: ts,
          },
        },
      };

      expect(extractRecordTimeAnnotation(mixed)).toEqual(
        buildRecordTimeAnnotation({ pii: 'freeOfPII', issues: ['tone'] }, ts),
      );
    });

    it('rejects entries with wrong author, kind, target, or array mismatch', () => {
      const forged: TraceAnnotation = {
        labels: {
          wrongAuthor: 'a',
          wrongKind: 'b',
          wrongTarget: 'c',
          arrayMismatch: ['x', 'y'],
        },
        history: {
          'tracer:label:wrongAuthor': {
            id: 'tracer:label:wrongAuthor',
            kind: 'label',
            target: 'labels.wrongAuthor',
            oldValue: null,
            newValue: 'a',
            author: 'alice',
            timestamp: ts,
          },
          'tracer:label:wrongKind': {
            id: 'tracer:label:wrongKind',
            kind: 'score',
            target: 'labels.wrongKind',
            oldValue: null,
            newValue: 'b',
            author: 'tracer',
            timestamp: ts,
          },
          'tracer:label:wrongTarget': {
            id: 'tracer:label:wrongTarget',
            kind: 'label',
            target: 'wrongTarget',
            oldValue: null,
            newValue: 'c',
            author: 'tracer',
            timestamp: ts,
          },
          'tracer:label:arrayMismatch': {
            id: 'tracer:label:arrayMismatch',
            kind: 'label',
            target: 'labels.arrayMismatch',
            oldValue: null,
            newValue: ['x', 'z'],
            author: 'tracer',
            timestamp: ts,
          },
        },
      };

      expect(extractRecordTimeAnnotation(forged)).toBeUndefined();
    });
  });

  describe('mergeRecordTimeLabelsIfAbsent', () => {
    const ts = '2026-01-01T00:00:00.000Z';

    it('merges absent groups into an existing annotation while preserving all other fields', () => {
      const seed = buildRecordTimeAnnotation({ pii: 'freeOfPII', env: 'prod' }, ts);
      if (!seed) throw new Error('expected seed');

      const existing: TraceAnnotation = {
        scores: { helpful: { value: 0.9 } },
        correction: { outputRef: 'ref-1', author: 'bob', createdAt: ts },
        keep: true,
        custom: 'preserved',
        labels: { pii: 'unreviewed' },
        history: {
          'corr-1': {
            id: 'corr-1',
            kind: 'label',
            target: 'pii',
            oldValue: 'freeOfPII',
            newValue: 'unreviewed',
            author: 'bob',
            timestamp: ts,
          },
        },
      };

      const { annotation, changed } = mergeRecordTimeLabelsIfAbsent(existing, seed);

      expect(changed).toBe(true);
      expect(annotation).toEqual({
        scores: { helpful: { value: 0.9 } },
        correction: { outputRef: 'ref-1', author: 'bob', createdAt: ts },
        keep: true,
        custom: 'preserved',
        labels: {
          pii: 'unreviewed',
          env: 'prod',
        },
        history: {
          'corr-1': {
            id: 'corr-1',
            kind: 'label',
            target: 'pii',
            oldValue: 'freeOfPII',
            newValue: 'unreviewed',
            author: 'bob',
            timestamp: ts,
          },
          'tracer:label:env': {
            id: 'tracer:label:env',
            kind: 'label',
            target: 'labels.env',
            oldValue: null,
            newValue: 'prod',
            author: 'tracer',
            timestamp: ts,
          },
        },
      });
      // Must not copy history for the skipped `pii` group.
      expect((annotation.history as Record<string, unknown>)['tracer:label:pii']).toBeUndefined();
    });

    it('returns changed: false when all seed groups are already present (including explicit null)', () => {
      const seed = buildRecordTimeAnnotation({ pii: 'freeOfPII', env: 'prod' }, ts);
      if (!seed) throw new Error('expected seed');

      const existing: TraceAnnotation = {
        labels: { pii: null, env: 'staging' },
        history: {},
      };

      const { annotation, changed } = mergeRecordTimeLabelsIfAbsent(existing, seed);
      expect(changed).toBe(false);
      expect(annotation).toBe(existing);
    });

    it('seeds cleanly when existing annotation has scores but no labels or history map', () => {
      const seed = buildRecordTimeAnnotation({ pii: 'freeOfPII' }, ts);
      if (!seed) throw new Error('expected seed');

      const existing: TraceAnnotation = { scores: { quality: { value: 1 } } };
      const { annotation, changed } = mergeRecordTimeLabelsIfAbsent(existing, seed);

      expect(changed).toBe(true);
      expect(annotation).toEqual({
        scores: { quality: { value: 1 } },
        ...seed,
      });
    });
  });
});
