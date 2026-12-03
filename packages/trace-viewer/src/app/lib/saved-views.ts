import { DEFAULT_TRACE_FILTERS, type TraceFilters } from '../types';

export const SAVED_VIEWS_STORAGE_KEY = 'm4trix.traceViewer.savedViews.v1';

export type SavedView = {
  id: string;
  name: string;
  filters: TraceFilters;
  createdAt: string;
};

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function normalizeTraceFilters(partial: Partial<TraceFilters> | undefined): TraceFilters {
  return {
    env: typeof partial?.env === 'string' ? partial.env : DEFAULT_TRACE_FILTERS.env,
    status: typeof partial?.status === 'string' ? partial.status : DEFAULT_TRACE_FILTERS.status,
    projectId:
      typeof partial?.projectId === 'string' ? partial.projectId : DEFAULT_TRACE_FILTERS.projectId,
    query: typeof partial?.query === 'string' ? partial.query : DEFAULT_TRACE_FILTERS.query,
    labelGroup:
      typeof partial?.labelGroup === 'string'
        ? partial.labelGroup
        : DEFAULT_TRACE_FILTERS.labelGroup,
    labelValue:
      typeof partial?.labelValue === 'string'
        ? partial.labelValue
        : DEFAULT_TRACE_FILTERS.labelValue,
    onlyTruncated:
      typeof partial?.onlyTruncated === 'boolean'
        ? partial.onlyTruncated
        : DEFAULT_TRACE_FILTERS.onlyTruncated,
    onlyKept:
      typeof partial?.onlyKept === 'boolean' ? partial.onlyKept : DEFAULT_TRACE_FILTERS.onlyKept,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadSavedViews(storage: StorageLike | null = getDefaultStorage()): SavedView[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(SAVED_VIEWS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const seenIds = new Set<string>();
    const views: SavedView[] = [];
    for (const item of parsed) {
      if (!isPlainRecord(item)) continue;
      if (typeof item.id !== 'string' || !item.id.trim()) continue;
      if (typeof item.name !== 'string' || !item.name.trim()) continue;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);

      const rawFilters = isPlainRecord(item.filters)
        ? (item.filters as Partial<TraceFilters>)
        : undefined;
      views.push({
        id: item.id,
        name: item.name.trim(),
        filters: normalizeTraceFilters(rawFilters),
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date(0).toISOString(),
      });
    }
    return views;
  } catch {
    return [];
  }
}

export function saveSavedViews(
  views: readonly SavedView[],
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(SAVED_VIEWS_STORAGE_KEY, JSON.stringify(views));
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

function makeViewId(name: string, now: Date): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24);
  return `view-${slug || 'filter'}-${now.getTime().toString(36)}`;
}

export function upsertSavedView(
  views: readonly SavedView[],
  name: string,
  filters: TraceFilters,
  now = new Date(),
): SavedView[] {
  const trimmed = name.trim();
  if (!trimmed) return [...views];

  const normalizedFilters = normalizeTraceFilters(filters);
  const existingIndex = views.findIndex(
    (view) => view.name.toLowerCase() === trimmed.toLowerCase(),
  );

  if (existingIndex >= 0) {
    const existing = views[existingIndex];
    const updated: SavedView = {
      ...existing,
      name: trimmed,
      filters: normalizedFilters,
    };
    return views.map((view, idx) => (idx === existingIndex ? updated : view));
  }

  let id = makeViewId(trimmed, now);
  let suffix = 1;
  while (views.some((view) => view.id === id)) {
    id = `${makeViewId(trimmed, now)}-${suffix++}`;
  }

  return [
    ...views,
    {
      id,
      name: trimmed,
      filters: normalizedFilters,
      createdAt: now.toISOString(),
    },
  ];
}

export function deleteSavedView(views: readonly SavedView[], id: string): SavedView[] {
  return views.filter((view) => view.id !== id);
}

export function filtersMatchView(a: TraceFilters, b: TraceFilters): boolean {
  return (
    a.env === b.env &&
    a.status === b.status &&
    a.projectId === b.projectId &&
    a.query.trim() === b.query.trim() &&
    a.labelGroup === b.labelGroup &&
    a.labelValue === b.labelValue &&
    a.onlyTruncated === b.onlyTruncated &&
    a.onlyKept === b.onlyKept
  );
}
