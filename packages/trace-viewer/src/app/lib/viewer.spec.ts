import { describe, expect, it } from 'vitest';
import { DEFAULT_TRACE_FILTERS, type TraceRow, UNLABELED_FILTER_VALUE } from '../types';
import {
  formatLatency,
  formatTimestamp,
  matchesTraceFilters,
  statusDotClass,
  statusTextClass,
} from './viewer';

describe('formatTimestamp', () => {
  it('formats parseable ISO timestamps', () => {
    const out = formatTimestamp('2026-06-17T09:30:05.000Z');
    expect(out).not.toBe('2026-06-17T09:30:05.000Z');
    expect(out).toMatch(/\d{2}.\d{2}.\d{2}/);
  });

  it('falls back to the raw value when unparseable', () => {
    expect(formatTimestamp('not-a-date')).toBe('not-a-date');
  });

  it('returns an empty string for missing values', () => {
    expect(formatTimestamp(undefined)).toBe('');
    expect(formatTimestamp('')).toBe('');
  });
});

describe('formatLatency', () => {
  it('uses milliseconds below one second', () => {
    expect(formatLatency(0)).toBe('0 ms');
    expect(formatLatency(412.6)).toBe('413 ms');
  });

  it('uses seconds below one minute', () => {
    expect(formatLatency(1234)).toBe('1.23 s');
    expect(formatLatency(12_345)).toBe('12.3 s');
  });

  it('uses minutes and seconds above one minute', () => {
    expect(formatLatency(125_000)).toBe('2m 5s');
  });
});

describe('status classes', () => {
  it('maps known statuses and falls back for in-flight ones', () => {
    expect(statusTextClass('success')).toContain('emerald');
    expect(statusTextClass('error')).toContain('rose');
    expect(statusTextClass('running')).toContain('amber');
    expect(statusDotClass('success')).toContain('bg-emerald-400');
    expect(statusDotClass('error')).toContain('bg-rose-400');
    expect(statusDotClass('pending')).toContain('bg-amber-300');
  });

  it('shows cancelled runs in a neutral style, neither success nor failure', () => {
    expect(statusTextClass('cancelled')).toContain('zinc');
    expect(statusDotClass('cancelled')).toContain('bg-zinc-');
    expect(statusDotClass('cancelled')).not.toContain('shadow');
  });
});

describe('matchesTraceFilters', () => {
  const baseTrace: TraceRow = {
    traceId: 'trace-1',
    name: 'chat-agent',
    status: 'success',
    startTime: '2026-06-17T09:30:05.000Z',
    runCount: 3,
    projectId: 'proj-a',
  };

  it('filters by effective pii: unreviewed when no explicit label is set', () => {
    const unreviewed = { ...baseTrace };
    const approved: TraceRow = {
      ...baseTrace,
      annotation: { labels: { pii: 'freeOfPII' } },
    };

    const filter = { ...DEFAULT_TRACE_FILTERS, labelGroup: 'pii', labelValue: 'unreviewed' };
    expect(matchesTraceFilters(unreviewed, filter)).toBe(true);
    expect(matchesTraceFilters(approved, filter)).toBe(false);
  });

  it('filters by Unlabeled in a custom group and by multi-value labels', () => {
    const unlabeled = { ...baseTrace };
    const labeled: TraceRow = {
      ...baseTrace,
      annotation: { labels: { quality: 'good', issue: ['hallucination', 'wrong_tool'] } },
    };

    const unlabeledFilter = {
      ...DEFAULT_TRACE_FILTERS,
      labelGroup: 'quality',
      labelValue: UNLABELED_FILTER_VALUE,
    };
    expect(matchesTraceFilters(unlabeled, unlabeledFilter)).toBe(true);
    expect(matchesTraceFilters(labeled, unlabeledFilter)).toBe(false);

    const multiFilter = {
      ...DEFAULT_TRACE_FILTERS,
      labelGroup: 'issue',
      labelValue: 'wrong_tool',
    };
    expect(matchesTraceFilters(labeled, multiFilter)).toBe(true);
    expect(matchesTraceFilters(unlabeled, multiFilter)).toBe(false);
  });

  it('filters by onlyTruncated and onlyKept flags', () => {
    const plain = { ...baseTrace };
    const truncated = { ...baseTrace, hasTruncatedPayloads: true };
    const kept = { ...baseTrace, keep: true };

    expect(matchesTraceFilters(plain, { ...DEFAULT_TRACE_FILTERS, onlyTruncated: true })).toBe(
      false,
    );
    expect(matchesTraceFilters(truncated, { ...DEFAULT_TRACE_FILTERS, onlyTruncated: true })).toBe(
      true,
    );
    expect(matchesTraceFilters(plain, { ...DEFAULT_TRACE_FILTERS, onlyKept: true })).toBe(false);
    expect(matchesTraceFilters(kept, { ...DEFAULT_TRACE_FILTERS, onlyKept: true })).toBe(true);
  });
});
