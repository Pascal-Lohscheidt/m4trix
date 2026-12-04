import {
  BookmarkSimpleIcon,
  CaretDownIcon,
  CheckIcon,
  CheckSquareIcon,
  FunnelIcon,
  PushPinIcon,
  PushPinSlashIcon,
  SquareIcon,
  TrashIcon,
  WarningIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { client } from '../api/client';
import {
  BUILTIN_PII_GROUP_NAME,
  effectiveAnnotationLabel,
  loadSavedAuthor,
  normalizeTagGroups,
} from '../lib/curation';
import {
  deleteSavedView,
  filtersMatchView,
  loadSavedViews,
  type SavedView,
  saveSavedViews,
  upsertSavedView,
} from '../lib/saved-views';
import {
  clearSelection,
  emptySelection,
  reconcileVisibleSelection,
  type SelectionState,
  selectAllLoaded,
  setAnchorFocus,
  shiftMoveFocus,
  shiftSelect,
  toggleSingle,
} from '../lib/selection';
import { cx, formatTimestamp, getTraceEnv, statusDotClass } from '../lib/viewer';
import { AUTO_UPDATE_PRESETS } from '../lib/viewer-settings';
import { useViewerSettings } from '../state/viewer-settings-context';
import {
  DEFAULT_TRACE_FILTERS,
  type LabelValue,
  type TagGroupDefinition,
  type TraceFilters,
  type TraceRow,
  UNLABELED_FILTER_VALUE,
} from '../types';

type TraceSidebarProps = {
  traces: TraceRow[];
  allTraceCount: number;
  hasMoreTraces?: boolean;
  skippedIncompatibleCount: number;
  selectedTraceId: string | null;
  filters: TraceFilters;
  envOptions: string[];
  statusOptions: string[];
  projectOptions: string[];
  tagGroups: readonly TagGroupDefinition[];
  listErr: string | null;
  onFiltersChange: (filters: TraceFilters) => void;
  onSelectTrace: (traceId: string) => void;
  onTracesUpdated: () => void | Promise<void>;
};

function detectMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? '';
  return /mac/i.test(platform);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type.toLowerCase();
    return type !== 'checkbox' && type !== 'radio' && type !== 'button';
  }
  return false;
}

function piiIndicatorMeta(pii: string): { dot: string; text: string; label: string } {
  switch (pii) {
    case 'freeOfPII':
      return { dot: 'bg-emerald-400', text: 'text-emerald-300', label: 'freeOfPII' };
    case 'containsPII':
      return { dot: 'bg-rose-400', text: 'text-rose-300', label: 'containsPII' };
    case 'redacted':
      return { dot: 'bg-sky-400', text: 'text-sky-300', label: 'redacted' };
    default:
      return { dot: 'bg-amber-400', text: 'text-amber-300/90', label: 'unreviewed' };
  }
}

export function TraceSidebar(props: TraceSidebarProps): ReactNode {
  const {
    traces,
    allTraceCount,
    hasMoreTraces = false,
    skippedIncompatibleCount,
    selectedTraceId,
    filters,
    envOptions,
    statusOptions,
    projectOptions,
    tagGroups,
    listErr,
    onFiltersChange,
    onSelectTrace,
    onTracesUpdated,
  } = props;
  const { settings } = useViewerSettings();

  const isMac = useMemo(() => detectMac(), []);
  const normalizedGroups = useMemo(() => normalizeTagGroups(tagGroups), [tagGroups]);

  // Secondary filter drawer collapses by default to maximize trace list density.
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Saved views state persisted to localStorage.
  const [savedViews, setSavedViews] = useState<SavedView[]>(() => loadSavedViews());
  const [savingView, setSavingView] = useState(false);
  const [viewNameDraft, setViewNameDraft] = useState('');

  // Bulk selection & bulk action state.
  const [selectMode, setSelectMode] = useState(false);
  const [selection, setSelection] = useState<SelectionState>(() => emptySelection());
  const [bulkGroup, setBulkGroup] = useState<string>(BUILTIN_PII_GROUP_NAME);
  const [bulkValue, setBulkValue] = useState<string>('freeOfPII');
  const [bulkFreeText, setBulkFreeText] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkErr, setBulkErr] = useState<string | null>(null);

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const scrollFocusPendingRef = useRef(false);

  const visibleIds = useMemo(() => traces.map((trace) => trace.traceId), [traces]);
  const filtersKey = useMemo(() => JSON.stringify(filters), [filters]);
  const prevFiltersKeyRef = useRef(filtersKey);

  // Clear selection on filter change; reconcile still-visible rows on data refresh.
  useEffect(() => {
    if (prevFiltersKeyRef.current !== filtersKey) {
      prevFiltersKeyRef.current = filtersKey;
      setSelection(clearSelection());
      return;
    }
    setSelection((prev) => reconcileVisibleSelection(prev, visibleIds));
  }, [filtersKey, visibleIds]);

  // Keep keyboard-focused row scrolled into view after Shift+Arrow navigation.
  useEffect(() => {
    if (!scrollFocusPendingRef.current) return;
    scrollFocusPendingRef.current = false;
    if (!selection.focusId) return;
    rowRefs.current.get(selection.focusId)?.scrollIntoView?.({ block: 'nearest' });
  }, [selection.focusId]);

  const activeFilterGroupDef = useMemo(
    () => normalizedGroups.find((g) => g.name === filters.labelGroup) ?? null,
    [filters.labelGroup, normalizedGroups],
  );

  const activeBulkGroupDef = useMemo(
    () => normalizedGroups.find((g) => g.name === bulkGroup) ?? normalizedGroups[0],
    [bulkGroup, normalizedGroups],
  );

  // Keep bulkValue valid when bulkGroup changes.
  useEffect(() => {
    if (!activeBulkGroupDef) return;
    if (activeBulkGroupDef.values.length === 0) {
      setBulkValue('');
      return;
    }
    if (!activeBulkGroupDef.values.includes(bulkValue)) {
      setBulkValue(activeBulkGroupDef.values[0] ?? '');
    }
  }, [activeBulkGroupDef, bulkValue]);

  const secondaryFilterCount =
    (filters.projectId ? 1 : 0) +
    (filters.env ? 1 : 0) +
    (filters.status ? 1 : 0) +
    (filters.labelGroup && filters.labelValue ? 1 : 0) +
    (filters.onlyTruncated ? 1 : 0) +
    (filters.onlyKept ? 1 : 0);

  const filtersActive = secondaryFilterCount > 0 || Boolean(filters.query);

  const autoUpdateLabel = AUTO_UPDATE_PRESETS.find(
    (preset) => preset.value === settings.autoUpdatePreset,
  )?.label;
  const live = settings.autoUpdatePreset !== 'off';

  const handleSaveView = useCallback(() => {
    const trimmed = viewNameDraft.trim();
    if (!trimmed) return;
    const next = upsertSavedView(savedViews, trimmed, filters);
    setSavedViews(next);
    saveSavedViews(next);
    setViewNameDraft('');
    setSavingView(false);
  }, [filters, savedViews, viewNameDraft]);

  const handleDeleteView = useCallback(
    (id: string) => {
      const next = deleteSavedView(savedViews, id);
      setSavedViews(next);
      saveSavedViews(next);
    },
    [savedViews],
  );

  const selectedCount = selection.selectedIds.size;
  const showSelectionUi = selectMode || selectedCount > 0;
  const allFilteredSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selection.selectedIds.has(id));

  const handleCheckboxClick = useCallback(
    (event: ReactMouseEvent<HTMLInputElement>, traceId: string) => {
      event.stopPropagation();
      if (event.shiftKey) {
        setSelection((prev) => shiftSelect(prev, traceId, visibleIds, selectedTraceId));
      } else {
        setSelection((prev) => toggleSingle(prev, traceId));
      }
    },
    [selectedTraceId, visibleIds],
  );

  const handleRowClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>, traceId: string) => {
      if (event.shiftKey) {
        event.preventDefault();
        setSelection((prev) => shiftSelect(prev, traceId, visibleIds, selectedTraceId));
        return;
      }
      if ((event.metaKey || (event.ctrlKey && !isMac)) && event.button === 0) {
        event.preventDefault();
        setSelection((prev) => toggleSingle(prev, traceId));
        return;
      }
      if (selectMode) {
        setSelection((prev) => toggleSingle(prev, traceId));
        return;
      }
      setSelection((prev) => setAnchorFocus(prev, traceId));
      onSelectTrace(traceId);
    },
    [isMac, onSelectTrace, selectMode, selectedTraceId, visibleIds],
  );

  const handleListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isEditableTarget(event.target)) return;

      if (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        const delta = event.key === 'ArrowUp' ? -1 : 1;
        scrollFocusPendingRef.current = true;
        setSelection((prev) => shiftMoveFocus(prev, delta, visibleIds, selectedTraceId));
        return;
      }

      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        setSelection((prev) => selectAllLoaded(prev, visibleIds));
        return;
      }

      if (event.key === 'Escape' && (selection.selectedIds.size > 0 || selectMode)) {
        event.preventDefault();
        setSelection(clearSelection());
        setSelectMode(false);
        setBulkErr(null);
      }
    },
    [selectMode, selectedTraceId, selection.selectedIds.size, visibleIds],
  );

  const handleSelectAllLoaded = useCallback(() => {
    setSelection((prev) => selectAllLoaded(prev, visibleIds));
  }, [visibleIds]);

  const handleClearSelection = useCallback(() => {
    setSelection(clearSelection());
    setBulkErr(null);
  }, []);

  const handleBulkApply = useCallback(async () => {
    if (selection.selectedIds.size === 0 || !activeBulkGroupDef) return;

    let value: LabelValue;
    if (activeBulkGroupDef.values.length === 0) {
      const trimmed = bulkFreeText.trim();
      if (!trimmed) return;
      value = activeBulkGroupDef.multiple ? [trimmed] : trimmed;
    } else {
      if (!bulkValue) return;
      value = activeBulkGroupDef.multiple ? [bulkValue] : bulkValue;
    }

    setBulkBusy(true);
    setBulkErr(null);
    try {
      const author = loadSavedAuthor().trim() || undefined;
      await client.traces.bulkLabel.mutate({
        traceIds: [...selection.selectedIds],
        group: activeBulkGroupDef.name,
        value,
        ...(author ? { author } : {}),
      });
      await onTracesUpdated();
      setBulkFreeText('');
    } catch (e) {
      setBulkErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBulkBusy(false);
    }
  }, [activeBulkGroupDef, bulkFreeText, bulkValue, onTracesUpdated, selection.selectedIds]);

  const handleBulkClearLabel = useCallback(async () => {
    if (selection.selectedIds.size === 0 || !activeBulkGroupDef) return;

    setBulkBusy(true);
    setBulkErr(null);
    try {
      const author = loadSavedAuthor().trim() || undefined;
      await client.traces.bulkLabel.mutate({
        traceIds: [...selection.selectedIds],
        group: activeBulkGroupDef.name,
        value: null,
        ...(author ? { author } : {}),
      });
      await onTracesUpdated();
    } catch (e) {
      setBulkErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBulkBusy(false);
    }
  }, [activeBulkGroupDef, onTracesUpdated, selection.selectedIds]);

  const handleBulkSetKeep = useCallback(
    async (keep: boolean) => {
      if (selection.selectedIds.size === 0) return;

      setBulkBusy(true);
      setBulkErr(null);
      try {
        const author = loadSavedAuthor().trim() || undefined;
        await client.traces.bulkSetKeep.mutate({
          traceIds: [...selection.selectedIds],
          keep,
          ...(author ? { author } : {}),
        });
        await onTracesUpdated();
      } catch (e) {
        setBulkErr(e instanceof Error ? e.message : String(e));
      } finally {
        setBulkBusy(false);
      }
    },
    [onTracesUpdated, selection.selectedIds],
  );

  const activeFilterPills = useMemo(() => {
    const pills: Array<{ key: string; label: string; tone: string; onClear: () => void }> = [];
    if (filters.projectId) {
      pills.push({
        key: 'project',
        label: `project: ${filters.projectId}`,
        tone: 'border-[var(--border-subtle)] bg-[var(--surface-hover)] text-zinc-200',
        onClear: () => onFiltersChange({ ...filters, projectId: '' }),
      });
    }
    if (filters.env) {
      pills.push({
        key: 'env',
        label: `env: ${filters.env}`,
        tone: 'border-[var(--border-subtle)] bg-[var(--surface-hover)] text-zinc-200',
        onClear: () => onFiltersChange({ ...filters, env: '' }),
      });
    }
    if (filters.status) {
      pills.push({
        key: 'status',
        label: `status: ${filters.status}`,
        tone:
          filters.status === 'success'
            ? 'border-emerald-400/30 bg-emerald-500/12 text-emerald-200'
            : filters.status === 'error'
              ? 'border-rose-400/30 bg-rose-500/12 text-rose-200'
              : 'border-[var(--border-subtle)] bg-[var(--surface-hover)] text-zinc-200',
        onClear: () => onFiltersChange({ ...filters, status: '' }),
      });
    }
    if (filters.labelGroup && filters.labelValue) {
      const isPii = filters.labelGroup === BUILTIN_PII_GROUP_NAME;
      const valLabel =
        filters.labelValue === UNLABELED_FILTER_VALUE ? 'unlabeled' : filters.labelValue;
      let tone = 'border-indigo-400/35 bg-indigo-500/15 text-indigo-200';
      if (isPii) {
        if (filters.labelValue === 'freeOfPII') {
          tone = 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200';
        } else if (filters.labelValue === 'containsPII') {
          tone = 'border-rose-400/35 bg-rose-500/12 text-rose-200';
        } else if (filters.labelValue === 'redacted') {
          tone = 'border-sky-400/35 bg-sky-500/12 text-sky-200';
        } else if (filters.labelValue === 'unreviewed') {
          tone = 'border-amber-400/35 bg-amber-500/12 text-amber-200';
        }
      }
      pills.push({
        key: 'label',
        label: `${filters.labelGroup}: ${valLabel}`,
        tone,
        onClear: () => onFiltersChange({ ...filters, labelGroup: '', labelValue: '' }),
      });
    }
    if (filters.onlyTruncated) {
      pills.push({
        key: 'truncated',
        label: 'Truncated',
        tone: 'border-amber-400/35 bg-amber-500/15 text-amber-200',
        onClear: () => onFiltersChange({ ...filters, onlyTruncated: false }),
      });
    }
    if (filters.onlyKept) {
      pills.push({
        key: 'kept',
        label: 'Kept',
        tone: 'border-sky-400/35 bg-sky-500/15 text-sky-200',
        onClear: () => onFiltersChange({ ...filters, onlyKept: false }),
      });
    }
    return pills;
  }, [filters, onFiltersChange]);

  const showChipsStrip = activeFilterPills.length > 0 || savedViews.length > 0 || savingView;

  return (
    <aside className="flex h-full w-[310px] shrink-0 flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--surface-panel)]">
      {/* Compact top control bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-muted)] px-3 py-2.5">
        <div
          className="flex min-w-0 items-center gap-2"
          title={live ? `Auto-updating every ${autoUpdateLabel}` : 'Auto-update off'}
        >
          <span
            aria-hidden="true"
            className={cx(
              'h-2 w-2 shrink-0 rounded-full',
              live ? 'live-dot bg-emerald-400' : 'bg-zinc-600',
            )}
          />
          <span className="font-mono text-xs font-medium text-zinc-200 tabular-nums">
            {traces.length}
            <span className="text-zinc-500"> / {allTraceCount}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((prev) => !prev)}
            className={cx(
              'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors',
              filtersOpen || secondaryFilterCount > 0
                ? 'border-indigo-400/35 bg-indigo-500/15 text-indigo-100'
                : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 hover:border-[var(--border-strong)] hover:text-zinc-100',
            )}
          >
            <FunnelIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
            <span>Filters</span>
            {secondaryFilterCount > 0 && (
              <span className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-indigo-500 px-1 font-mono text-[10px] font-semibold text-white tabular-nums">
                {secondaryFilterCount}
              </span>
            )}
          </button>

          {filtersActive && !savingView && (
            <button
              type="button"
              onClick={() => setSavingView(true)}
              aria-label="Save current view"
              title="Save current filters as a view"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 transition-colors hover:border-[var(--border-strong)] hover:text-indigo-200"
            >
              <BookmarkSimpleIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            aria-pressed={selectMode}
            onClick={() => {
              setSelectMode((prev) => {
                if (prev) {
                  setSelection(clearSelection());
                  setBulkErr(null);
                }
                return !prev;
              });
            }}
            className={cx(
              'inline-flex h-7 items-center rounded-md border px-2 text-[11px] font-medium transition-colors',
              selectMode
                ? 'border-indigo-400/40 bg-indigo-500/20 text-indigo-100'
                : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 hover:border-[var(--border-strong)] hover:text-zinc-100',
            )}
          >
            {selectMode ? 'Done' : 'Select'}
          </button>
        </div>
      </div>

      {/* Collapsible filter drawer */}
      {filtersOpen && (
        <div className="shrink-0 space-y-2 border-b border-[var(--border-muted)] bg-[var(--surface-rail)] p-2.5">
          <div className="grid grid-cols-2 gap-1.5">
            <FilterSelect
              label="Project"
              value={filters.projectId}
              options={projectOptions}
              onChange={(value) => onFiltersChange({ ...filters, projectId: value })}
            />
            <FilterSelect
              label="Env"
              value={filters.env}
              options={envOptions}
              onChange={(value) => onFiltersChange({ ...filters, env: value })}
            />
            <FilterSelect
              label="Status"
              value={filters.status}
              options={statusOptions}
              onChange={(value) => onFiltersChange({ ...filters, status: value })}
            />
            <FilterSelect
              label="Label group"
              value={filters.labelGroup}
              options={normalizedGroups.map((g) => g.name)}
              onChange={(group) => {
                if (!group) {
                  onFiltersChange({ ...filters, labelGroup: '', labelValue: '' });
                  return;
                }
                const defaultVal =
                  group === BUILTIN_PII_GROUP_NAME ? 'unreviewed' : UNLABELED_FILTER_VALUE;
                onFiltersChange({ ...filters, labelGroup: group, labelValue: defaultVal });
              }}
            />
          </div>

          <label
            className={cx(
              'relative block rounded-md px-2 pt-1 pb-1 transition-colors',
              filters.labelGroup && filters.labelValue
                ? 'bg-indigo-500/12 ring-1 ring-indigo-400/35'
                : 'glass-well',
              !filters.labelGroup && 'opacity-50',
            )}
          >
            <span className="block text-[10px] font-medium text-zinc-500">Label value</span>
            <select
              disabled={!filters.labelGroup}
              value={filters.labelValue}
              onChange={(event) => onFiltersChange({ ...filters, labelValue: event.target.value })}
              className={cx(
                'w-full cursor-pointer appearance-none truncate bg-transparent pr-4 text-xs outline-none disabled:cursor-not-allowed',
                filters.labelValue ? 'text-indigo-100' : 'text-zinc-200',
              )}
            >
              <option value="">Any</option>
              <option value={UNLABELED_FILTER_VALUE}>Unlabeled</option>
              {(activeFilterGroupDef?.values ?? []).map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
            <CaretDownIcon
              aria-hidden="true"
              weight="bold"
              className="pointer-events-none absolute right-2 bottom-1.5 h-3 w-3 text-zinc-500"
            />
          </label>

          {/* Boolean toggles: Truncated (amber) & Kept (sky) */}
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              aria-pressed={filters.onlyTruncated}
              onClick={() => onFiltersChange({ ...filters, onlyTruncated: !filters.onlyTruncated })}
              className={cx(
                'inline-flex h-7 items-center justify-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors',
                filters.onlyTruncated
                  ? 'border-amber-400/45 bg-amber-500/15 text-amber-200'
                  : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-400 hover:border-[var(--border-strong)] hover:text-zinc-200',
              )}
            >
              <WarningIcon
                aria-hidden="true"
                weight="fill"
                className={cx(
                  'h-3 w-3',
                  filters.onlyTruncated ? 'text-amber-300' : 'text-amber-400/75',
                )}
              />
              Truncated
            </button>
            <button
              type="button"
              aria-pressed={filters.onlyKept}
              onClick={() => onFiltersChange({ ...filters, onlyKept: !filters.onlyKept })}
              className={cx(
                'inline-flex h-7 items-center justify-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors',
                filters.onlyKept
                  ? 'border-sky-400/45 bg-sky-500/15 text-sky-200'
                  : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-400 hover:border-[var(--border-strong)] hover:text-zinc-200',
              )}
            >
              <PushPinIcon
                aria-hidden="true"
                weight={filters.onlyKept ? 'fill' : 'bold'}
                className={cx('h-3 w-3', filters.onlyKept ? 'text-sky-300' : 'text-sky-400/75')}
              />
              Kept
            </button>
          </div>

          <div className="flex items-center justify-between pt-0.5 text-[11px]">
            {!savingView ? (
              <button
                type="button"
                onClick={() => setSavingView(true)}
                className="inline-flex items-center gap-1 text-zinc-400 transition-colors hover:text-indigo-300"
              >
                <BookmarkSimpleIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
                Save view
              </button>
            ) : (
              <span />
            )}
            {filtersActive && (
              <button
                type="button"
                onClick={() => onFiltersChange(DEFAULT_TRACE_FILTERS)}
                className="text-indigo-400 transition-colors hover:text-indigo-300"
              >
                Reset all
              </button>
            )}
          </div>
        </div>
      )}

      {/* Active filter pills + Saved views strip */}
      {showChipsStrip && (
        <div className="shrink-0 space-y-1.5 border-b border-[var(--border-muted)] bg-[var(--surface-rail)] px-3 py-2">
          {savingView && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                handleSaveView();
              }}
              className="glass-well flex items-center gap-1 rounded-md p-1"
            >
              <input
                type="text"
                value={viewNameDraft}
                onChange={(event) => setViewNameDraft(event.target.value)}
                placeholder="View name (e.g. PII unreviewed)"
                aria-label="Saved view name"
                className="min-w-0 flex-1 bg-transparent px-1.5 text-xs text-zinc-100 outline-none placeholder:text-zinc-500"
              />
              <button
                type="submit"
                disabled={!viewNameDraft.trim()}
                aria-label="Save current view"
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-indigo-500/25 text-indigo-100 transition-colors hover:bg-indigo-500/35 disabled:opacity-40"
              >
                <CheckIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSavingView(false);
                  setViewNameDraft('');
                }}
                className="px-1.5 text-[11px] text-zinc-500 hover:text-zinc-200"
              >
                Cancel
              </button>
            </form>
          )}

          {activeFilterPills.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {activeFilterPills.map((pill) => (
                <button
                  key={pill.key}
                  type="button"
                  onClick={pill.onClear}
                  title={`Remove ${pill.label} filter`}
                  className={cx(
                    'inline-flex max-w-full items-center gap-1 rounded-full border py-0.5 pr-1.5 pl-2 text-[11px] font-medium transition-opacity hover:opacity-85',
                    pill.tone,
                  )}
                >
                  <span className="truncate">{pill.label}</span>
                  <XIcon
                    aria-hidden="true"
                    weight="bold"
                    className="h-2.5 w-2.5 shrink-0 opacity-75"
                  />
                </button>
              ))}
              {activeFilterPills.length > 1 && (
                <button
                  type="button"
                  onClick={() => onFiltersChange(DEFAULT_TRACE_FILTERS)}
                  className="px-1 text-[11px] text-zinc-500 hover:text-zinc-200"
                >
                  Clear
                </button>
              )}
            </div>
          )}

          {savedViews.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {savedViews.map((view) => {
                const active = filtersMatchView(filters, view.filters);
                return (
                  <div
                    key={view.id}
                    className={cx(
                      'inline-flex max-w-full items-center gap-0.5 rounded-full border py-0.5 pr-1 pl-2 text-[11px] transition-colors',
                      active
                        ? 'border-indigo-400/40 bg-indigo-500/18 text-indigo-100'
                        : 'border-[var(--border-subtle)] bg-[var(--surface-hover)] text-zinc-400 hover:border-[var(--border-strong)] hover:text-zinc-200',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onFiltersChange(view.filters)}
                      className="inline-flex min-w-0 items-center gap-1 truncate"
                      title={`Apply saved view "${view.name}"`}
                    >
                      <BookmarkSimpleIcon
                        aria-hidden="true"
                        weight={active ? 'fill' : 'regular'}
                        className="h-3 w-3 shrink-0"
                      />
                      <span className="truncate">{view.name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete saved view ${view.name}`}
                      onClick={() => handleDeleteView(view.id)}
                      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-[var(--surface-active)] hover:text-rose-300"
                    >
                      <TrashIcon aria-hidden="true" weight="bold" className="h-2.5 w-2.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {listErr && (
        <div className="m-2.5 shrink-0 rounded-lg border border-rose-500/25 bg-rose-500/10 p-2.5 text-xs text-rose-300">
          {listErr}
        </div>
      )}
      {!listErr && skippedIncompatibleCount > 0 && (
        <div className="m-2.5 shrink-0 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-200/90">
          {skippedIncompatibleCount} newer {skippedIncompatibleCount === 1 ? 'trace' : 'traces'}{' '}
          hidden — upgrade trace-viewer to view them.
        </div>
      )}

      {/* Trace list */}
      <div
        role="listbox"
        aria-label="Traces"
        aria-multiselectable="true"
        tabIndex={0}
        onKeyDown={handleListKeyDown}
        className="relative min-h-0 flex-1 overflow-y-auto focus:outline-none"
      >
        {!listErr && traces.length === 0 && (
          <div className="m-2.5 rounded-lg border border-dashed border-[var(--border-subtle)] p-4 text-center text-xs text-zinc-500">
            No traces match these filters.
          </div>
        )}

        {traces.map((trace) => {
          const env = getTraceEnv(trace);
          const isInspected = selectedTraceId === trace.traceId;
          const isChecked = selection.selectedIds.has(trace.traceId);
          const isFocused = selection.focusId === trace.traceId;
          const rawPii = effectiveAnnotationLabel(
            trace.annotation,
            BUILTIN_PII_GROUP_NAME,
            normalizedGroups,
          );
          const piiValue = typeof rawPii === 'string' ? rawPii : 'unreviewed';
          const piiMeta = piiIndicatorMeta(piiValue);

          return (
            <div
              key={trace.traceId}
              ref={(node) => {
                if (node) {
                  rowRefs.current.set(trace.traceId, node);
                } else {
                  rowRefs.current.delete(trace.traceId);
                }
              }}
              role="option"
              aria-selected={isChecked}
              tabIndex={-1}
              data-trace-id={trace.traceId}
              onMouseDown={(event) => {
                if (event.shiftKey) event.preventDefault();
              }}
              onClick={(event) => handleRowClick(event, trace.traceId)}
              onKeyDown={(event) => {
                if (
                  event.target === event.currentTarget &&
                  (event.key === 'Enter' || event.key === ' ')
                ) {
                  event.preventDefault();
                  if (selectMode) {
                    setSelection((prev) => toggleSingle(prev, trace.traceId));
                  } else {
                    setSelection((prev) => setAnchorFocus(prev, trace.traceId));
                    onSelectTrace(trace.traceId);
                  }
                }
              }}
              className={cx(
                'group relative flex w-full items-start border-b border-[var(--border-muted)] transition-colors',
                isChecked
                  ? 'bg-indigo-500/[0.12]'
                  : isInspected
                    ? 'bg-[var(--surface-active)]'
                    : 'hover:bg-[var(--surface-hover)]',
                isInspected &&
                  'before:absolute before:inset-y-0 before:left-0 before:w-[2px] before:bg-indigo-500',
                isFocused && 'ring-1 ring-indigo-400/50 ring-inset',
              )}
            >
              <div
                className={cx(
                  'relative mt-2.5 ml-2 inline-flex h-5 w-5 shrink-0 select-none items-center justify-center rounded-md text-indigo-400 transition-opacity hover:bg-[var(--surface-active)]',
                  showSelectionUi
                    ? 'opacity-100'
                    : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100',
                )}
              >
                <input
                  type="checkbox"
                  checked={isChecked}
                  aria-label={`Select trace ${trace.name || trace.traceId}`}
                  onMouseDown={(event) => {
                    if (event.shiftKey) event.preventDefault();
                  }}
                  onClick={(event) => handleCheckboxClick(event, trace.traceId)}
                  onChange={() => {}}
                  className="peer absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0 focus:opacity-0"
                />
                <span className="pointer-events-none inline-flex h-5 w-5 items-center justify-center rounded-md peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-400/70">
                  {isChecked ? (
                    <CheckSquareIcon aria-hidden="true" weight="fill" className="h-4 w-4" />
                  ) : (
                    <SquareIcon
                      aria-hidden="true"
                      weight="bold"
                      className="h-4 w-4 text-zinc-500"
                    />
                  )}
                </span>
              </div>
              <button
                type="button"
                aria-current={isInspected ? 'true' : undefined}
                onMouseDown={(event) => {
                  if (event.shiftKey) event.preventDefault();
                }}
                className="flex min-w-0 flex-1 items-start gap-2.5 py-2.5 pr-3 pl-1.5 text-left focus:outline-none focus-visible:bg-[var(--surface-active)]"
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    'mt-[6px] h-1.5 w-1.5 shrink-0 rounded-full',
                    statusDotClass(trace.status),
                  )}
                />
                <span className="min-w-0 flex-1">
                  {/* Line 1: Trace name + Kept (sky) & Truncated (amber) indicators */}
                  <span className="flex items-center gap-1.5">
                    <span
                      className={cx(
                        'min-w-0 flex-1 truncate text-[13px] leading-snug font-medium',
                        isInspected ? 'text-zinc-50' : 'text-zinc-200 group-hover:text-zinc-50',
                      )}
                    >
                      {trace.name || trace.traceId}
                    </span>
                    {trace.keep && (
                      <PushPinIcon
                        aria-label="Kept trace"
                        weight="fill"
                        className="h-3.5 w-3.5 shrink-0 text-sky-400"
                      />
                    )}
                    {trace.hasTruncatedPayloads && (
                      <WarningIcon
                        aria-label="Contains truncated payloads"
                        weight="fill"
                        className="h-3.5 w-3.5 shrink-0 text-amber-400"
                      />
                    )}
                  </span>

                  {/* Line 2: Runs · timestamp · neutral env chip · pii status */}
                  <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-zinc-500">
                    <span className="sr-only">{trace.status},</span>
                    <span className="font-mono text-zinc-400 tabular-nums">{trace.runCount}r</span>
                    <span aria-hidden="true" className="text-zinc-700">
                      ·
                    </span>
                    <span className="truncate tabular-nums" title={trace.startTime}>
                      {formatTimestamp(trace.startTime)}
                    </span>
                    {env && (
                      <span className="max-w-[5.5rem] truncate rounded-full border border-[var(--border-muted)] bg-[var(--surface-hover)] px-1.5 py-px text-[10px] text-zinc-400">
                        {env}
                      </span>
                    )}
                    <span
                      title={`pii: ${piiMeta.label}`}
                      className={cx(
                        'ml-auto inline-flex shrink-0 items-center gap-1 font-mono text-[10px]',
                        piiMeta.text,
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cx('h-1.5 w-1.5 rounded-full', piiMeta.dot)}
                      />
                      {piiMeta.label === 'unreviewed' ? 'pii?' : piiMeta.label}
                    </span>
                  </span>
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {/* Sticky bulk action bar */}
      {showSelectionUi && (
        <section
          aria-label="Bulk actions"
          className="sticky bottom-0 z-10 shrink-0 space-y-2 border-t border-[var(--border-strong)] bg-[var(--surface-elevated)] px-3 py-2.5"
        >
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="min-w-0 truncate font-mono font-medium text-zinc-200 tabular-nums">
              {selectedCount} selected{hasMoreTraces ? ' (loaded rows only)' : ''}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={visibleIds.length === 0 || allFilteredSelected}
                onClick={handleSelectAllLoaded}
                className="font-medium text-indigo-300 transition-colors hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Select all
              </button>
              <button
                type="button"
                disabled={selectedCount === 0}
                onClick={handleClearSelection}
                className="font-medium text-zinc-400 transition-colors hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Clear
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label="Bulk label group"
              value={bulkGroup}
              onChange={(event) => setBulkGroup(event.target.value)}
              className="glass-well h-7 min-w-0 rounded-md px-2 text-[11px] text-zinc-100 outline-none"
            >
              {normalizedGroups.map((group) => (
                <option key={group.name} value={group.name}>
                  {group.name}
                </option>
              ))}
            </select>

            {activeBulkGroupDef && activeBulkGroupDef.values.length > 0 ? (
              <select
                aria-label="Bulk label value"
                value={bulkValue}
                onChange={(event) => setBulkValue(event.target.value)}
                className="glass-well h-7 min-w-0 rounded-md px-2 text-[11px] text-zinc-100 outline-none"
              >
                {activeBulkGroupDef.values.map((val) => (
                  <option key={val} value={val}>
                    {val}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                aria-label="Bulk free-text label value"
                value={bulkFreeText}
                onChange={(event) => setBulkFreeText(event.target.value)}
                placeholder="Value…"
                className="glass-well h-7 min-w-0 rounded-md px-2 text-[11px] text-zinc-100 outline-none placeholder:text-zinc-500"
              />
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={
                bulkBusy ||
                selectedCount === 0 ||
                !activeBulkGroupDef ||
                (activeBulkGroupDef.values.length === 0 && !bulkFreeText.trim())
              }
              onClick={() => void handleBulkApply()}
              className="btn-primary inline-flex h-7 items-center justify-center rounded-md px-2.5 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
            >
              {bulkBusy ? '…' : 'Apply'}
            </button>
            <button
              type="button"
              disabled={bulkBusy || selectedCount === 0 || !activeBulkGroupDef}
              onClick={() => void handleBulkClearLabel()}
              className="inline-flex h-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 text-[11px] font-medium text-zinc-300 transition-colors hover:border-[var(--border-strong)] hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Clear label
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={bulkBusy || selectedCount === 0}
              onClick={() => void handleBulkSetKeep(true)}
              className="inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-sky-400/40 bg-sky-500/15 px-2 text-[11px] font-medium text-sky-200 transition-colors hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <PushPinIcon aria-hidden="true" weight="fill" className="h-3 w-3 text-sky-300" />
              <span>Keep</span>
            </button>
            <button
              type="button"
              disabled={bulkBusy || selectedCount === 0}
              onClick={() => void handleBulkSetKeep(false)}
              className="inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 text-[11px] font-medium text-zinc-300 transition-colors hover:border-[var(--border-strong)] hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <PushPinSlashIcon
                aria-hidden="true"
                weight="bold"
                className="h-3 w-3 text-zinc-400"
              />
              <span>Unpin</span>
            </button>
          </div>

          {bulkErr && <div className="text-[11px] text-rose-300">{bulkErr}</div>}
        </section>
      )}

      {/* Compact live status footer */}
      <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-muted)] px-3 py-1.5 text-[11px] text-zinc-500">
        <span>{live ? `Auto-update: ${autoUpdateLabel}` : 'Auto-update off'}</span>
        <span className="font-mono text-[10px] text-zinc-600 tabular-nums">
          {traces.length} shown
        </span>
      </div>
    </aside>
  );
}

function FilterSelect(props: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
}): ReactNode {
  const active = props.value !== '';
  return (
    <label
      className={cx(
        'relative block rounded-md px-2 pt-1 pb-1 transition-colors',
        active ? 'bg-indigo-500/12 ring-1 ring-indigo-400/35' : 'glass-well',
      )}
    >
      <span className="block text-[10px] font-medium text-zinc-500">{props.label}</span>
      <select
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        className={cx(
          'w-full cursor-pointer appearance-none truncate bg-transparent pr-4 text-xs outline-none',
          active ? 'text-indigo-100' : 'text-zinc-200',
        )}
      >
        <option value="">All</option>
        {props.options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <CaretDownIcon
        aria-hidden="true"
        weight="bold"
        className="pointer-events-none absolute right-2 bottom-1.5 h-3 w-3 text-zinc-500"
      />
    </label>
  );
}
