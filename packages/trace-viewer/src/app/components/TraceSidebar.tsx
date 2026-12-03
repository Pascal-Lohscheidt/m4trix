import {
  BookmarkSimpleIcon,
  CaretDownIcon,
  CheckIcon,
  CheckSquareIcon,
  PlusIcon,
  PushPinIcon,
  SquareIcon,
  TrashIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { client } from '../api/client';
import { BUILTIN_PII_GROUP_NAME, loadSavedAuthor, normalizeTagGroups } from '../lib/curation';
import { useReveal } from '../lib/motion';
import {
  deleteSavedView,
  filtersMatchView,
  loadSavedViews,
  type SavedView,
  saveSavedViews,
  upsertSavedView,
} from '../lib/saved-views';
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

/** Only the first screenful staggers in; long lists should not take seconds to appear. */
const REVEAL_LIMIT = 18;
const CLEAR_BULK_VALUE = '__clear__';

export function TraceSidebar(props: TraceSidebarProps): ReactNode {
  const {
    traces,
    allTraceCount,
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
  const listRef = useRef<HTMLDivElement>(null);
  const hasTraces = traces.length > 0;
  useReveal(listRef, hasTraces, { distance: 8, staggerMs: 28 });

  const normalizedGroups = useMemo(() => normalizeTagGroups(tagGroups), [tagGroups]);

  // Saved views state persisted to localStorage.
  const [savedViews, setSavedViews] = useState<SavedView[]>(() => loadSavedViews());
  const [savingView, setSavingView] = useState(false);
  const [viewNameDraft, setViewNameDraft] = useState('');

  // Bulk selection & bulk labeling state.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkGroup, setBulkGroup] = useState<string>(BUILTIN_PII_GROUP_NAME);
  const [bulkValue, setBulkValue] = useState<string>('freeOfPII');
  const [bulkFreeText, setBulkFreeText] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkErr, setBulkErr] = useState<string | null>(null);

  // Drop selected IDs that are no longer in the filtered list when filters change.
  const visibleTraceIdSet = useMemo(() => new Set(traces.map((trace) => trace.traceId)), [traces]);
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((id) => visibleTraceIdSet.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visibleTraceIdSet]);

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
    if (bulkValue !== CLEAR_BULK_VALUE && !activeBulkGroupDef.values.includes(bulkValue)) {
      setBulkValue(activeBulkGroupDef.values[0] ?? CLEAR_BULK_VALUE);
    }
  }, [activeBulkGroupDef, bulkValue]);

  const filtersActive =
    Boolean(filters.env) ||
    Boolean(filters.status) ||
    Boolean(filters.projectId) ||
    Boolean(filters.query) ||
    Boolean(filters.labelGroup && filters.labelValue) ||
    filters.onlyTruncated ||
    filters.onlyKept;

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

  const toggleTraceSelected = useCallback((traceId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(traceId)) next.delete(traceId);
      else next.add(traceId);
      return next;
    });
  }, []);

  const allFilteredSelected =
    traces.length > 0 && traces.every((trace) => selectedIds.has(trace.traceId));

  const toggleSelectAllFiltered = useCallback(() => {
    if (allFilteredSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(traces.map((trace) => trace.traceId)));
    }
  }, [allFilteredSelected, traces]);

  const handleBulkApply = useCallback(async () => {
    if (selectedIds.size === 0 || !activeBulkGroupDef) return;

    let value: LabelValue | null;
    if (bulkValue === CLEAR_BULK_VALUE) {
      value = null;
    } else if (activeBulkGroupDef.values.length === 0) {
      const trimmed = bulkFreeText.trim();
      if (!trimmed) return;
      value = activeBulkGroupDef.multiple ? [trimmed] : trimmed;
    } else {
      value = activeBulkGroupDef.multiple ? [bulkValue] : bulkValue;
    }

    setBulkBusy(true);
    setBulkErr(null);
    try {
      const author = loadSavedAuthor().trim() || undefined;
      await client.traces.bulkLabel.mutate({
        traceIds: [...selectedIds],
        group: activeBulkGroupDef.name,
        value,
        ...(author ? { author } : {}),
      });
      await onTracesUpdated();
      setSelectedIds(new Set());
      setBulkFreeText('');
    } catch (e) {
      setBulkErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBulkBusy(false);
    }
  }, [activeBulkGroupDef, bulkFreeText, bulkValue, onTracesUpdated, selectedIds]);

  return (
    <aside className="glass flex h-full w-[300px] shrink-0 flex-col overflow-clip rounded-[28px]">
      <div className="flex items-center gap-3 px-5 pt-5 pb-3.5">
        <div className="flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-violet-400 via-violet-500 to-indigo-600 text-[15px] font-semibold text-white shadow-[inset_0_1px_0_rgb(255_255_255_/_0.4),0_6px_16px_-6px_rgb(124_58_237_/_0.8)]">
          m
        </div>
        <div className="min-w-0">
          <div className="text-[15px] font-semibold tracking-tight text-zinc-50">m4trix</div>
          <div className="text-xs text-zinc-500">Trace viewer</div>
        </div>
      </div>

      {/* Filters & Saved Views */}
      <div className="space-y-2 px-3">
        <div className="flex items-baseline justify-between px-2">
          <span className="text-xs font-medium text-zinc-400">Filters</span>
          <div className="flex items-center gap-2">
            {!savingView && (
              <button
                type="button"
                onClick={() => setSavingView(true)}
                className="inline-flex items-center gap-1 text-[11px] text-zinc-400 transition-colors hover:text-violet-200"
              >
                <BookmarkSimpleIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
                Save view
              </button>
            )}
            {filtersActive && (
              <button
                type="button"
                onClick={() => onFiltersChange(DEFAULT_TRACE_FILTERS)}
                className="text-xs text-violet-300 transition-colors hover:text-violet-200"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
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
            label="Project"
            value={filters.projectId}
            options={projectOptions}
            onChange={(value) => onFiltersChange({ ...filters, projectId: value })}
          />
        </div>

        {/* Label group + value filter */}
        <div className="grid grid-cols-2 gap-1.5">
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
          <label
            className={cx(
              'relative block rounded-xl px-2.5 pt-1.5 pb-1 transition-colors',
              filters.labelGroup && filters.labelValue
                ? 'bg-violet-400/[0.12] ring-1 ring-violet-300/20'
                : 'glass-well',
              !filters.labelGroup && 'opacity-50',
            )}
          >
            <span className="block text-[10px] font-medium tracking-wide text-zinc-500 uppercase">
              Value
            </span>
            <select
              disabled={!filters.labelGroup}
              value={filters.labelValue}
              onChange={(event) => onFiltersChange({ ...filters, labelValue: event.target.value })}
              className={cx(
                'w-full cursor-pointer appearance-none truncate bg-transparent pr-4 text-xs outline-none disabled:cursor-not-allowed',
                filters.labelValue ? 'text-violet-100' : 'text-zinc-200',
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
              className="pointer-events-none absolute right-2 bottom-2 h-3 w-3 text-zinc-500"
            />
          </label>
        </div>

        {/* Quick boolean toggles: Truncated & Kept */}
        <div className="flex items-center gap-1.5 px-0.5">
          <button
            type="button"
            aria-pressed={filters.onlyTruncated}
            onClick={() => onFiltersChange({ ...filters, onlyTruncated: !filters.onlyTruncated })}
            className={cx(
              'inline-flex flex-1 items-center justify-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors',
              filters.onlyTruncated
                ? 'border-amber-300/40 bg-amber-400/15 text-amber-100'
                : 'border-white/[0.07] bg-white/[0.03] text-zinc-400 hover:border-white/15 hover:text-zinc-200',
            )}
          >
            <WarningIcon aria-hidden="true" weight="fill" className="h-3 w-3 text-amber-300" />
            Truncated
          </button>
          <button
            type="button"
            aria-pressed={filters.onlyKept}
            onClick={() => onFiltersChange({ ...filters, onlyKept: !filters.onlyKept })}
            className={cx(
              'inline-flex flex-1 items-center justify-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors',
              filters.onlyKept
                ? 'border-amber-300/40 bg-amber-400/15 text-amber-100'
                : 'border-white/[0.07] bg-white/[0.03] text-zinc-400 hover:border-white/15 hover:text-zinc-200',
            )}
          >
            <PushPinIcon
              aria-hidden="true"
              weight={filters.onlyKept ? 'fill' : 'bold'}
              className="h-3 w-3 text-amber-300"
            />
            Kept
          </button>
        </div>

        {/* Inline save view form */}
        {savingView && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              handleSaveView();
            }}
            className="glass-well flex items-center gap-1.5 rounded-xl p-1.5"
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
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-violet-400/20 text-violet-100 transition-colors hover:bg-violet-400/30 disabled:opacity-40"
            >
              <CheckIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => {
                setSavingView(false);
                setViewNameDraft('');
              }}
              className="px-1 text-[11px] text-zinc-500 hover:text-zinc-200"
            >
              Cancel
            </button>
          </form>
        )}

        {/* Saved views chips */}
        {savedViews.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 px-0.5 pt-0.5">
            {savedViews.map((view) => {
              const active = filtersMatchView(filters, view.filters);
              return (
                <div
                  key={view.id}
                  className={cx(
                    'inline-flex max-w-full items-center gap-0.5 rounded-full border pl-2 pr-1 py-0.5 text-[11px] transition-colors',
                    active
                      ? 'border-violet-300/40 bg-violet-400/18 text-violet-100'
                      : 'border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:border-white/20 hover:text-zinc-200',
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
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-white/10 hover:text-rose-300"
                  >
                    <TrashIcon aria-hidden="true" weight="bold" className="h-2.5 w-2.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Traces list header + Select toggle */}
      <div className="mt-4 mb-1.5 flex items-center justify-between px-5">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-medium text-zinc-400">Traces</span>
          <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
            {traces.length}/{allTraceCount}
          </span>
        </div>
        <button
          type="button"
          aria-pressed={selectMode}
          onClick={() => {
            setSelectMode((prev) => {
              if (prev) {
                setSelectedIds(new Set());
                setBulkErr(null);
              }
              return !prev;
            });
          }}
          className={cx(
            'rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors',
            selectMode
              ? 'bg-violet-400/20 text-violet-100 ring-1 ring-violet-300/30'
              : 'text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200',
          )}
        >
          {selectMode ? 'Done' : 'Select'}
        </button>
      </div>

      {/* Bulk selection bar */}
      {selectMode && (
        <div className="mx-3 mb-2 space-y-2 rounded-2xl border border-violet-300/20 bg-violet-500/[0.08] p-2.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <button
              type="button"
              onClick={toggleSelectAllFiltered}
              className="inline-flex items-center gap-1 font-medium text-violet-200 hover:text-violet-100"
            >
              {allFilteredSelected ? (
                <CheckSquareIcon aria-hidden="true" weight="fill" className="h-3.5 w-3.5" />
              ) : (
                <SquareIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
              )}
              <span>{allFilteredSelected ? 'Deselect all' : 'Select all filtered'}</span>
            </button>
            <span className="font-mono text-zinc-400 tabular-nums">{selectedIds.size} picked</span>
          </div>

          <div className="flex items-center gap-1.5">
            <select
              aria-label="Bulk label group"
              value={bulkGroup}
              onChange={(event) => setBulkGroup(event.target.value)}
              className="glass-well h-7 min-w-0 flex-1 rounded-lg px-2 text-[11px] text-zinc-100 outline-none"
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
                className="glass-well h-7 min-w-0 flex-1 rounded-lg px-2 text-[11px] text-zinc-100 outline-none"
              >
                {activeBulkGroupDef.values.map((val) => (
                  <option key={val} value={val}>
                    {val}
                  </option>
                ))}
                <option value={CLEAR_BULK_VALUE}>Clear label</option>
              </select>
            ) : (
              <input
                type="text"
                aria-label="Bulk free-text label value"
                value={bulkFreeText}
                onChange={(event) => setBulkFreeText(event.target.value)}
                placeholder="Value…"
                className="glass-well h-7 min-w-0 flex-1 rounded-lg px-2 text-[11px] text-zinc-100 outline-none placeholder:text-zinc-500"
              />
            )}

            <button
              type="button"
              disabled={
                bulkBusy ||
                selectedIds.size === 0 ||
                (activeBulkGroupDef?.values.length === 0 &&
                  bulkValue !== CLEAR_BULK_VALUE &&
                  !bulkFreeText.trim())
              }
              onClick={() => void handleBulkApply()}
              className="btn-primary inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2.5 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
            >
              <PlusIcon aria-hidden="true" weight="bold" className="hidden h-3 w-3" />
              {bulkBusy ? '…' : 'Apply'}
            </button>
          </div>
          {bulkErr && <div className="text-[11px] text-rose-300">{bulkErr}</div>}
        </div>
      )}

      <div ref={listRef} className="relative min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {listErr && (
          <div className="mx-2 rounded-2xl bg-rose-500/10 p-3 text-[13px] text-rose-300">
            {listErr}
          </div>
        )}
        {!listErr && skippedIncompatibleCount > 0 && (
          <div className="mx-2 mb-2 rounded-2xl bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200/90">
            {skippedIncompatibleCount} newer {skippedIncompatibleCount === 1 ? 'trace' : 'traces'}{' '}
            hidden — upgrade trace-viewer to view them.
          </div>
        )}
        {!listErr && traces.length === 0 && (
          <div className="mx-2 rounded-2xl border border-dashed border-white/10 p-4 text-sm text-zinc-500">
            No traces match these filters.
          </div>
        )}

        {traces.map((trace, index) => {
          const env = getTraceEnv(trace);
          const selected = selectedTraceId === trace.traceId;
          const checked = selectedIds.has(trace.traceId);

          return (
            <div
              key={trace.traceId}
              data-reveal={index < REVEAL_LIMIT ? '' : undefined}
              className={cx(
                'group mb-0.5 flex w-full items-start gap-1.5 rounded-2xl transition-[background-color,box-shadow] duration-200',
                selected
                  ? 'bg-violet-400/[0.14] shadow-[inset_0_1px_0_rgb(255_255_255_/_0.08),inset_0_0_0_1px_rgb(196_181_253_/_0.14)]'
                  : 'hover:bg-white/[0.05]',
              )}
            >
              {selectMode && (
                <label className="mt-2.5 ml-2 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-violet-300 hover:bg-white/10">
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={`Select trace ${trace.name || trace.traceId}`}
                    onChange={() => toggleTraceSelected(trace.traceId)}
                    className="sr-only"
                  />
                  {checked ? (
                    <CheckSquareIcon aria-hidden="true" weight="fill" className="h-4 w-4" />
                  ) : (
                    <SquareIcon
                      aria-hidden="true"
                      weight="bold"
                      className="h-4 w-4 text-zinc-500"
                    />
                  )}
                </label>
              )}
              <button
                type="button"
                aria-current={selected ? 'true' : undefined}
                onClick={() => onSelectTrace(trace.traceId)}
                className={cx(
                  'flex min-w-0 flex-1 items-start gap-3 py-2.5 pr-3 text-left',
                  selectMode ? 'pl-1' : 'pl-3',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    'mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full',
                    statusDotClass(trace.status),
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span
                      className={cx(
                        'min-w-0 flex-1 truncate text-sm font-medium',
                        selected ? 'text-violet-50' : 'text-zinc-200 group-hover:text-zinc-50',
                      )}
                    >
                      {trace.name || trace.traceId}
                    </span>
                    {trace.keep && (
                      <PushPinIcon
                        aria-label="Kept trace"
                        weight="fill"
                        className="h-3.5 w-3.5 shrink-0 text-amber-300"
                      />
                    )}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
                    <span className="sr-only">{trace.status},</span>
                    <span className="tabular-nums">{trace.runCount} runs</span>
                    {env && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{env}</span>
                      </>
                    )}
                    {trace.hasTruncatedPayloads && (
                      <span
                        title="Contains truncated payloads"
                        className="inline-flex items-center gap-0.5 rounded-full bg-amber-400/15 px-1.5 py-px text-[10px] font-medium text-amber-200 ring-1 ring-amber-300/25 ring-inset"
                      >
                        <WarningIcon
                          aria-hidden="true"
                          weight="fill"
                          className="h-2.5 w-2.5 text-amber-300"
                        />
                        Truncated
                      </span>
                    )}
                  </span>
                  <span
                    className="mt-0.5 block truncate text-[11px] text-zinc-600 tabular-nums"
                    title={trace.startTime}
                  >
                    {formatTimestamp(trace.startTime)}
                  </span>
                </span>
              </button>
            </div>
          );
        })}
      </div>

      <div className="flex items-center gap-2.5 border-t border-white/[0.06] px-5 py-3.5 text-xs text-zinc-500">
        <span
          aria-hidden="true"
          className={cx('h-2 w-2 rounded-full', live ? 'live-dot bg-emerald-400' : 'bg-zinc-600')}
        />
        {live ? `Auto-updating every ${autoUpdateLabel}` : 'Auto-update off'}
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
        'relative block rounded-xl px-2.5 pt-1.5 pb-1 transition-colors',
        active ? 'bg-violet-400/[0.12] ring-1 ring-violet-300/20' : 'glass-well',
      )}
    >
      <span className="block text-[10px] font-medium tracking-wide text-zinc-500 uppercase">
        {props.label}
      </span>
      <select
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        className={cx(
          'w-full cursor-pointer appearance-none truncate bg-transparent pr-4 text-xs outline-none',
          active ? 'text-violet-100' : 'text-zinc-200',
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
        className="pointer-events-none absolute right-2 bottom-2 h-3 w-3 text-zinc-500"
      />
    </label>
  );
}
