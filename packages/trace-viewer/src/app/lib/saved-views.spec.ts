import { describe, expect, it } from 'vitest';
import { DEFAULT_TRACE_FILTERS, type TraceFilters, UNLABELED_FILTER_VALUE } from '../types';
import {
  deleteSavedView,
  filtersMatchView,
  loadSavedViews,
  SAVED_VIEWS_STORAGE_KEY,
  type StorageLike,
  saveSavedViews,
  upsertSavedView,
} from './saved-views';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Record<string, string>;
} {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

describe('saved-views', () => {
  it('saves and loads views under m4trix.traceViewer.savedViews.v1', () => {
    const storage = createMemoryStorage();
    const filters: TraceFilters = {
      ...DEFAULT_TRACE_FILTERS,
      labelGroup: 'pii',
      labelValue: 'unreviewed',
      onlyKept: true,
    };

    const views = upsertSavedView([], 'PII Unreviewed', filters, new Date('2026-06-01T12:00:00Z'));
    saveSavedViews(views, storage);

    expect(storage.data[SAVED_VIEWS_STORAGE_KEY]).toBeTruthy();
    const loaded = loadSavedViews(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].name).toBe('PII Unreviewed');
    expect(loaded[0].filters).toEqual(filters);
  });

  it('replaces an existing view when upserting with the same name (case-insensitive)', () => {
    const first = upsertSavedView(
      [],
      'Truncated',
      { ...DEFAULT_TRACE_FILTERS, onlyTruncated: true },
      new Date('2026-06-01T12:00:00Z'),
    );
    const updated = upsertSavedView(
      first,
      'truncated',
      { ...DEFAULT_TRACE_FILTERS, onlyTruncated: true, status: 'error' },
      new Date('2026-06-02T12:00:00Z'),
    );

    expect(updated).toHaveLength(1);
    expect(updated[0].id).toBe(first[0].id);
    expect(updated[0].name).toBe('truncated');
    expect(updated[0].filters.status).toBe('error');
  });

  it('ignores blank names when upserting and deletes views by id', () => {
    const views = upsertSavedView(
      [],
      'Unlabeled quality',
      {
        ...DEFAULT_TRACE_FILTERS,
        labelGroup: 'quality',
        labelValue: UNLABELED_FILTER_VALUE,
      },
      new Date('2026-06-01T12:00:00Z'),
    );
    expect(upsertSavedView(views, '   ', DEFAULT_TRACE_FILTERS)).toHaveLength(1);

    const afterDelete = deleteSavedView(views, views[0].id);
    expect(afterDelete).toEqual([]);
  });

  it('normalizes legacy or corrupted storage gracefully', () => {
    const broken = createMemoryStorage({ [SAVED_VIEWS_STORAGE_KEY]: '{not json' });
    expect(loadSavedViews(broken)).toEqual([]);

    const partial = createMemoryStorage({
      [SAVED_VIEWS_STORAGE_KEY]: JSON.stringify([
        { id: 'v1', name: 'Prod errors', filters: { env: 'prod', status: 'error' } },
        { id: '', name: 'Missing id', filters: {} },
        { id: 'v2', name: '   ', filters: {} },
        { id: 'v1', name: 'Duplicate id', filters: {} },
      ]),
    });
    const loaded = loadSavedViews(partial);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].filters).toEqual({
      ...DEFAULT_TRACE_FILTERS,
      env: 'prod',
      status: 'error',
    });
  });

  it('compares filter equality trimming query whitespace', () => {
    const a: TraceFilters = { ...DEFAULT_TRACE_FILTERS, query: '  agent  ', onlyKept: true };
    const b: TraceFilters = { ...DEFAULT_TRACE_FILTERS, query: 'agent', onlyKept: true };
    const c: TraceFilters = { ...DEFAULT_TRACE_FILTERS, query: 'agent', onlyKept: false };

    expect(filtersMatchView(a, b)).toBe(true);
    expect(filtersMatchView(a, c)).toBe(false);
  });
});
