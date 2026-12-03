import { describe, expect, it } from 'vitest';
import { mergeTraceAnnotation } from './annotation-merge.js';
import { readAnnotationHistory } from './audit-history.js';
import {
  BUILTIN_PII_GROUP_NAME,
  BUILTIN_PII_TAG_GROUP,
  DEFAULT_PROJECT_ID,
  EXPORT_ALLOWED_PII_LABELS,
  effectiveLabel,
  effectiveRunLabels,
  ensureBuiltInTagGroups,
  isExportSafePii,
  LABELS_ANNOTATION_KEY,
  labelAnnotationPatch,
  matchesLabelFilter,
  normalizeLabelValue,
  readLabels,
  validateTagGroupsConfig,
} from './labels.js';
import type { TagGroupDefinition } from './types.js';

describe('labels', () => {
  const now = new Date('2026-06-01T12:00:00.000Z');
  const customGroups: TagGroupDefinition[] = [
    { name: 'split', values: ['train', 'eval'], defaultValue: 'train' },
    {
      name: 'issue',
      values: ['hallucination', 'tool_error', 'latency'],
      multiple: true,
      description: 'Failure modes',
    },
    { name: 'notes', values: [] },
  ];

  it('exports the expected built-in constants', () => {
    expect(LABELS_ANNOTATION_KEY).toBe('labels');
    expect(BUILTIN_PII_GROUP_NAME).toBe('pii');
    expect(DEFAULT_PROJECT_ID).toBe('_default');
    expect([...EXPORT_ALLOWED_PII_LABELS]).toEqual(['freeOfPII', 'redacted']);
    expect(BUILTIN_PII_TAG_GROUP).toEqual({
      name: 'pii',
      values: ['unreviewed', 'freeOfPII', 'containsPII', 'redacted'],
      multiple: false,
      defaultValue: 'unreviewed',
      builtIn: true,
      description: 'Personal data review status; export requires freeOfPII or redacted.',
    });
  });

  describe('ensureBuiltInTagGroups', () => {
    it('always includes built-in pii first even when omitted or ordered later', () => {
      expect(ensureBuiltInTagGroups()).toEqual([BUILTIN_PII_TAG_GROUP]);
      expect(ensureBuiltInTagGroups([])).toEqual([BUILTIN_PII_TAG_GROUP]);

      const withCustom = ensureBuiltInTagGroups([
        { name: ' split ', values: [' train ', 'eval'], defaultValue: ' train ' },
        BUILTIN_PII_TAG_GROUP,
      ]);
      expect(withCustom).toEqual([
        BUILTIN_PII_TAG_GROUP,
        { name: 'split', values: ['train', 'eval'], defaultValue: 'train' },
      ]);
    });

    it('allows any non-empty defaultValue when values is empty', () => {
      expect(
        ensureBuiltInTagGroups([{ name: 'bucket', values: [], defaultValue: 'general' }]),
      ).toEqual([BUILTIN_PII_TAG_GROUP, { name: 'bucket', values: [], defaultValue: 'general' }]);
    });

    it('rejects invalid custom groups', () => {
      expect(() => ensureBuiltInTagGroups([{ name: '  ', values: ['a'] }])).toThrow(
        'name must not be empty',
      );
      expect(() =>
        ensureBuiltInTagGroups([
          { name: 'quality', values: ['good'] },
          { name: ' quality ', values: ['bad'] },
        ]),
      ).toThrow('Duplicate tag group "quality"');
      expect(() => ensureBuiltInTagGroups([{ name: 'quality', values: ['good', '  '] }])).toThrow(
        'empty value',
      );
      expect(() =>
        ensureBuiltInTagGroups([{ name: 'quality', values: ['good', ' good '] }]),
      ).toThrow('duplicate value "good"');
      expect(() =>
        ensureBuiltInTagGroups([{ name: 'quality', values: ['good'], defaultValue: 'bad' }]),
      ).toThrow('must be one of its allowed values');
      expect(() =>
        ensureBuiltInTagGroups([{ name: 'quality', values: [], defaultValue: '   ' }]),
      ).toThrow('defaultValue must not be empty');
      expect(() =>
        ensureBuiltInTagGroups([{ name: 'quality', values: ['good'], builtIn: true }]),
      ).toThrow('cannot be marked builtIn');
    });

    it('forbids altering the built-in pii group', () => {
      expect(() =>
        ensureBuiltInTagGroups([{ name: 'pii', values: ['unreviewed', 'freeOfPII'] }]),
      ).toThrow('values cannot be altered');
      expect(() =>
        ensureBuiltInTagGroups([
          {
            ...BUILTIN_PII_TAG_GROUP,
            values: [...BUILTIN_PII_TAG_GROUP.values, 'extra'],
          },
        ]),
      ).toThrow('values cannot be altered');
      expect(() => ensureBuiltInTagGroups([{ ...BUILTIN_PII_TAG_GROUP, multiple: true }])).toThrow(
        'cannot allow multiple values',
      );
      expect(() =>
        ensureBuiltInTagGroups([{ ...BUILTIN_PII_TAG_GROUP, defaultValue: 'freeOfPII' }]),
      ).toThrow('defaultValue cannot be altered');
      expect(() => ensureBuiltInTagGroups([{ ...BUILTIN_PII_TAG_GROUP, builtIn: false }])).toThrow(
        'cannot be removed or disabled',
      );
      expect(() => ensureBuiltInTagGroups([BUILTIN_PII_TAG_GROUP, BUILTIN_PII_TAG_GROUP])).toThrow(
        'Duplicate tag group "pii"',
      );
    });
  });

  describe('validateTagGroupsConfig', () => {
    it('creates a versioned ProjectTagGroupsConfig with built-in pii first', () => {
      const config = validateTagGroupsConfig(
        {
          projectId: ' prod-app ',
          groups: customGroups,
          previousVersion: 2,
          updatedBy: ' pascal ',
        },
        now,
      );

      expect(config).toEqual({
        schemaVersion: 1,
        projectId: 'prod-app',
        version: 3,
        updatedAt: '2026-06-01T12:00:00.000Z',
        updatedBy: 'pascal',
        groups: [BUILTIN_PII_TAG_GROUP, ...customGroups],
      });
    });

    it('defaults version to 1 and omits blank updatedBy', () => {
      const config = validateTagGroupsConfig(
        { projectId: DEFAULT_PROJECT_ID, groups: [], updatedBy: '  ' },
        now,
      );

      expect(config).toEqual({
        schemaVersion: 1,
        projectId: '_default',
        version: 1,
        updatedAt: '2026-06-01T12:00:00.000Z',
        groups: [BUILTIN_PII_TAG_GROUP],
      });
      expect(config).not.toHaveProperty('updatedBy');
    });

    it('rejects empty projectId and invalid previousVersion', () => {
      expect(() => validateTagGroupsConfig({ projectId: ' ', groups: [] }, now)).toThrow(
        'Project ID must not be empty',
      );
      expect(() =>
        validateTagGroupsConfig({ projectId: 'p', groups: [], previousVersion: -1 }, now),
      ).toThrow('non-negative integer');
      expect(() =>
        validateTagGroupsConfig({ projectId: 'p', groups: [], previousVersion: 1.5 }, now),
      ).toThrow('non-negative integer');
    });
  });

  describe('normalizeLabelValue', () => {
    it('always validates pii even when tagGroups is omitted', () => {
      expect(normalizeLabelValue('pii', 'freeOfPII')).toBe('freeOfPII');
      expect(normalizeLabelValue(' pii ', ' redacted ')).toBe('redacted');
      expect(() => normalizeLabelValue('pii', 'safe')).toThrow('Invalid value "safe"');
      expect(() => normalizeLabelValue('pii', ['freeOfPII'])).toThrow(
        'does not allow multiple values',
      );
    });

    it('enforces multiple vs single-value and allowlists when defined', () => {
      expect(normalizeLabelValue('split', 'eval', customGroups)).toBe('eval');
      expect(() => normalizeLabelValue('split', 'test', customGroups)).toThrow(
        'Invalid value "test"',
      );
      expect(() => normalizeLabelValue('split', ['train'], customGroups)).toThrow(
        'does not allow multiple values',
      );

      expect(normalizeLabelValue('issue', 'hallucination', customGroups)).toEqual([
        'hallucination',
      ]);
      expect(
        normalizeLabelValue(
          'issue',
          [' tool_error ', 'hallucination', 'tool_error', '  '],
          customGroups,
        ),
      ).toEqual(['tool_error', 'hallucination']);
      expect(() => normalizeLabelValue('issue', ['unknown'], customGroups)).toThrow(
        'Invalid value "unknown"',
      );

      expect(normalizeLabelValue('notes', 'anything goes', customGroups)).toBe('anything goes');
      expect(normalizeLabelValue('adhoc', ['a', 'b', 'a'])).toEqual(['a', 'b']);
    });

    it('clears on null, undefined, empty string, or empty array', () => {
      expect(normalizeLabelValue('pii', null)).toBeNull();
      expect(normalizeLabelValue('pii', undefined)).toBeNull();
      expect(normalizeLabelValue('pii', '   ')).toBeNull();
      expect(normalizeLabelValue('pii', [])).toBeNull();
      expect(normalizeLabelValue('issue', ['  ', ''], customGroups)).toBeNull();
    });

    it('rejects empty group names', () => {
      expect(() => normalizeLabelValue('  ', 'x')).toThrow('Label group name must not be empty');
    });
  });

  describe('labelAnnotationPatch', () => {
    it('writes a deep-merge patch with labels and audit history and returns old/new values', () => {
      const first = labelAnnotationPatch(
        {
          traceId: 't1',
          group: 'pii',
          value: 'freeOfPII',
          author: 'alice',
          note: 'checked manually',
        },
        undefined,
        now,
      );

      expect(first.oldValue).toBeNull();
      expect(first.newValue).toBe('freeOfPII');
      expect(first.patch.labels).toEqual({ pii: 'freeOfPII' });

      let annotation = mergeTraceAnnotation({ existing: 1 }, first.patch);

      const second = labelAnnotationPatch(
        {
          traceId: 't1',
          group: 'issue',
          value: ['tool_error', 'latency'],
          author: 'bob',
          tagGroups: customGroups,
        },
        annotation,
        new Date('2026-06-01T12:01:00.000Z'),
      );

      expect(second.oldValue).toBeNull();
      expect(second.newValue).toEqual(['tool_error', 'latency']);

      annotation = mergeTraceAnnotation(annotation, second.patch);

      const third = labelAnnotationPatch(
        {
          traceId: 't1',
          group: 'pii',
          value: null,
          author: 'carol',
        },
        annotation,
        new Date('2026-06-01T12:02:00.000Z'),
      );

      expect(third.oldValue).toBe('freeOfPII');
      expect(third.newValue).toBeNull();

      annotation = mergeTraceAnnotation(annotation, third.patch);

      expect(readLabels(annotation)).toEqual({ issue: ['tool_error', 'latency'] });
      expect(effectiveLabel(readLabels(annotation), 'pii')).toBe('unreviewed');

      const history = readAnnotationHistory(annotation);
      expect(history).toHaveLength(3);
      expect(history.map((h) => [h.target, h.oldValue, h.newValue, h.author])).toEqual([
        ['pii', null, 'freeOfPII', 'alice'],
        ['issue', null, ['tool_error', 'latency'], 'bob'],
        ['pii', 'freeOfPII', null, 'carol'],
      ]);
    });
  });

  describe('readLabels, effectiveLabel, isExportSafePii', () => {
    it('reads well-formed explicit labels and skips nulls/empty/malformed values', () => {
      expect(readLabels(undefined)).toEqual({});
      expect(readLabels({ labels: 'invalid' })).toEqual({});
      expect(
        readLabels({
          labels: {
            pii: 'redacted',
            cleared: null,
            blank: '  ',
            emptyArr: [],
            tags: ['a', 'b', 'a', ''],
            bad: 123,
          },
        }),
      ).toEqual({
        pii: 'redacted',
        tags: ['a', 'b'],
      });
    });

    it('resolves effective labels including default unreviewed for pii and custom defaults', () => {
      expect(effectiveLabel(undefined, 'pii')).toBe('unreviewed');
      expect(effectiveLabel({}, 'pii')).toBe('unreviewed');
      expect(effectiveLabel({ pii: 'containsPII' }, 'pii')).toBe('containsPII');
      expect(effectiveLabel({}, 'split', customGroups)).toBe('train');
      expect(effectiveLabel({ split: 'eval' }, 'split', customGroups)).toBe('eval');
      expect(effectiveLabel({}, 'issue', customGroups)).toBeUndefined();
      expect(
        effectiveLabel({}, 'multiDefault', [
          { name: 'multiDefault', values: ['a', 'b'], multiple: true, defaultValue: 'a' },
        ]),
      ).toEqual(['a']);
    });

    it('evaluates isExportSafePii for both TraceLabels and TraceAnnotation', () => {
      expect(isExportSafePii(undefined)).toBe(false);
      expect(isExportSafePii({})).toBe(false);
      expect(isExportSafePii({ pii: 'unreviewed' })).toBe(false);
      expect(isExportSafePii({ pii: 'containsPII' })).toBe(false);
      expect(isExportSafePii({ pii: 'freeOfPII' })).toBe(true);
      expect(isExportSafePii({ pii: 'redacted' })).toBe(true);

      expect(isExportSafePii({ labels: { pii: 'freeOfPII' }, other: true })).toBe(true);
      expect(isExportSafePii({ labels: { pii: 'redacted' } })).toBe(true);
      expect(isExportSafePii({ labels: { pii: 'containsPII' } })).toBe(false);
      expect(isExportSafePii({ labels: { pii: null } })).toBe(false);
      expect(isExportSafePii({ labels: {} })).toBe(false);
    });
  });

  describe('effectiveRunLabels', () => {
    it('defaults pii to unreviewed when neither trace nor run sets pii', () => {
      expect(effectiveRunLabels(undefined, undefined)).toEqual({ pii: 'unreviewed' });
      expect(effectiveRunLabels({ labels: { split: 'train' } }, undefined)).toEqual({
        pii: 'unreviewed',
        split: 'train',
      });
    });

    it('treats run-level null as unset so trace labels are inherited', () => {
      expect(
        effectiveRunLabels(
          { labels: { pii: 'freeOfPII', quality: 'good', split: 'train' } },
          { labels: { pii: null, quality: null, task: 'qa' } },
        ),
      ).toEqual({
        pii: 'freeOfPII',
        quality: 'good',
        split: 'train',
        task: 'qa',
      });
    });

    it('overrides non-pii groups from run while picking the strictest pii when both are explicit', () => {
      // Trace containsPII beats run freeOfPII
      expect(
        effectiveRunLabels(
          { labels: { pii: 'containsPII', quality: 'bad' } },
          { labels: { pii: 'freeOfPII', quality: 'good' } },
        ),
      ).toEqual({ pii: 'containsPII', quality: 'good' });

      // Run unreviewed beats trace freeOfPII
      expect(
        effectiveRunLabels({ labels: { pii: 'freeOfPII' } }, { labels: { pii: 'unreviewed' } }),
      ).toEqual({ pii: 'unreviewed' });

      // Trace unreviewed beats run freeOfPII
      expect(
        effectiveRunLabels({ labels: { pii: 'unreviewed' } }, { labels: { pii: 'freeOfPII' } }),
      ).toEqual({ pii: 'unreviewed' });

      // Redacted beats freeOfPII in either direction
      expect(
        effectiveRunLabels({ labels: { pii: 'redacted' } }, { labels: { pii: 'freeOfPII' } }),
      ).toEqual({ pii: 'redacted' });
      expect(
        effectiveRunLabels({ labels: { pii: 'freeOfPII' } }, { labels: { pii: 'redacted' } }),
      ).toEqual({ pii: 'redacted' });

      // Single-sided explicit pii is used when the other side is absent
      expect(effectiveRunLabels(undefined, { labels: { pii: 'freeOfPII' } })).toEqual({
        pii: 'freeOfPII',
      });
      expect(effectiveRunLabels({ labels: { pii: 'freeOfPII' } }, undefined)).toEqual({
        pii: 'freeOfPII',
      });

      // Unrecognized pii string ranks like unreviewed (stricter than redacted/freeOfPII, less than containsPII)
      expect(
        effectiveRunLabels({ labels: { pii: 'freeOfPII' } }, { labels: { pii: 'custom' } }),
      ).toEqual({ pii: 'custom' });
      expect(
        effectiveRunLabels({ labels: { pii: 'containsPII' } }, { labels: { pii: 'custom' } }),
      ).toEqual({ pii: 'containsPII' });
    });
  });

  describe('matchesLabelFilter', () => {
    it('matches everything when filter is undefined or empty', () => {
      expect(matchesLabelFilter(undefined, undefined)).toBe(true);
      expect(matchesLabelFilter(undefined, {})).toBe(true);
      expect(matchesLabelFilter({ pii: 'freeOfPII' }, {})).toBe(true);
    });

    it('matches null only against missing explicit labels', () => {
      expect(matchesLabelFilter(undefined, { pii: null })).toBe(true);
      expect(matchesLabelFilter({}, { pii: null })).toBe(true);
      expect(matchesLabelFilter({ pii: 'unreviewed' }, { pii: null })).toBe(false);
      expect(matchesLabelFilter({ split: 'eval' }, { pii: null })).toBe(true);
    });

    it('matches string and string[] against effective values including pii default', () => {
      expect(matchesLabelFilter(undefined, { pii: 'unreviewed' })).toBe(true);
      expect(matchesLabelFilter({}, { pii: 'unreviewed' })).toBe(true);
      expect(matchesLabelFilter({ pii: 'freeOfPII' }, { pii: 'unreviewed' })).toBe(false);
      expect(matchesLabelFilter({}, { split: 'train' }, customGroups)).toBe(true);
      expect(matchesLabelFilter({}, { split: 'eval' }, customGroups)).toBe(false);

      expect(
        matchesLabelFilter({ issue: ['hallucination', 'tool_error'] }, { issue: 'tool_error' }),
      ).toBe(true);
      expect(
        matchesLabelFilter(
          { issue: ['hallucination', 'tool_error', 'latency'] },
          { issue: ['hallucination', 'latency'] },
        ),
      ).toBe(true);
      expect(
        matchesLabelFilter({ issue: ['hallucination'] }, { issue: ['hallucination', 'latency'] }),
      ).toBe(false);
    });

    it('combines multiple filter entries with AND and ignores empty array entries', () => {
      expect(
        matchesLabelFilter(
          { pii: 'freeOfPII', split: 'eval', issue: ['latency'] },
          { pii: 'freeOfPII', split: 'eval', issue: ['latency'] },
          customGroups,
        ),
      ).toBe(true);
      expect(
        matchesLabelFilter(
          { pii: 'freeOfPII', split: 'train' },
          { pii: 'freeOfPII', split: 'eval' },
          customGroups,
        ),
      ).toBe(false);
      expect(matchesLabelFilter(undefined, { issue: [] })).toBe(true);
    });
  });
});
