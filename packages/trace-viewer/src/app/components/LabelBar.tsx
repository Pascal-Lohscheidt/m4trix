import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import {
  ClockCounterClockwiseIcon,
  PlusIcon,
  ShieldCheckIcon,
  TagIcon,
  XIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { client } from '../api/client';
import {
  BUILTIN_PII_GROUP_NAME,
  effectiveAnnotationLabel,
  effectiveRunAnnotationLabels,
  formatHistoryValue,
  labelValueToArray,
  loadSavedAuthor,
  normalizeTagGroups,
  readAnnotationHistoryEntries,
  readAnnotationLabels,
} from '../lib/curation';
import { cx, formatTimestamp } from '../lib/viewer';
import type {
  AnnotationHistoryEntry,
  LabelValue,
  TagGroupDefinition,
  TraceAnnotation,
} from '../types';

export type LabelBarProps = {
  traceId: string;
  runId?: string;
  annotation?: TraceAnnotation;
  /** Parent trace annotation when viewing a run, so displayed effective labels match export. */
  inheritedAnnotation?: TraceAnnotation;
  tagGroups: readonly TagGroupDefinition[];
  onUpdated: () => void | Promise<void>;
  /** Enables numeric keyboard shortcuts (`1`-`4` for `pii`, or `shortcutGroup` values). */
  shortcutsEnabled?: boolean;
  /** Group bound to numeric keyboard shortcuts when `shortcutsEnabled` is true (defaults to `'pii'`). */
  shortcutGroup?: string;
  compact?: boolean;
  /** Render flat without an outer recessed box (for inline trace header strips). */
  inline?: boolean;
  author?: string;
};

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

function piiChipClasses(value: string, active: boolean, isDefaultOnly: boolean): string {
  if (!active) {
    return 'border-[var(--border-subtle)] bg-[var(--surface-hover)] text-zinc-400 hover:border-[var(--border-strong)] hover:bg-[var(--surface-active)] hover:text-zinc-200';
  }
  const style = isDefaultOnly ? 'border-dashed' : 'border-solid';
  switch (value) {
    case 'freeOfPII':
      return cx(style, 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200');
    case 'containsPII':
      return cx(style, 'border-rose-400/45 bg-rose-500/15 text-rose-200');
    case 'redacted':
      return cx(style, 'border-sky-400/45 bg-sky-500/15 text-sky-200');
    default:
      return cx(style, 'border-amber-400/45 bg-amber-500/12 text-amber-200');
  }
}

function genericChipClasses(active: boolean, isDefaultOnly: boolean): string {
  if (!active) {
    return 'border-[var(--border-subtle)] bg-[var(--surface-hover)] text-zinc-400 hover:border-[var(--border-strong)] hover:bg-[var(--surface-active)] hover:text-zinc-200';
  }
  return cx(
    isDefaultOnly ? 'border-dashed' : 'border-solid',
    'border-indigo-400/45 bg-indigo-500/18 text-indigo-100',
  );
}

function historyKindBadge(kind: AnnotationHistoryEntry['kind']): string {
  switch (kind) {
    case 'label':
      return 'bg-indigo-500/15 text-indigo-200 ring-indigo-400/30';
    case 'correction':
      return 'bg-amber-500/15 text-amber-200 ring-amber-400/30';
    case 'keep':
      return 'bg-sky-500/15 text-sky-200 ring-sky-400/30';
    case 'score':
      return 'bg-[var(--surface-active)] text-zinc-200 ring-[var(--border-strong)]';
  }
}

export function LabelBar({
  traceId,
  runId,
  annotation,
  inheritedAnnotation,
  tagGroups,
  onUpdated,
  shortcutsEnabled = false,
  shortcutGroup = BUILTIN_PII_GROUP_NAME,
  compact = false,
  inline = false,
  author,
}: LabelBarProps): ReactNode {
  const groups = useMemo(() => normalizeTagGroups(tagGroups), [tagGroups]);
  const explicitLabels = useMemo(() => readAnnotationLabels(annotation), [annotation]);
  const inheritedLabels = useMemo(
    () => (runId ? readAnnotationLabels(inheritedAnnotation) : {}),
    [inheritedAnnotation, runId],
  );
  const effectiveRunLabelsMap = useMemo(
    () => (runId ? effectiveRunAnnotationLabels(inheritedAnnotation, annotation) : null),
    [annotation, inheritedAnnotation, runId],
  );
  const history = useMemo(() => readAnnotationHistoryEntries(annotation).reverse(), [annotation]);

  const [savingGroup, setSavingGroup] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [freeTextDrafts, setFreeTextDrafts] = useState<Record<string, string>>({});

  const applyLabel = useCallback(
    async (groupName: string, nextValue: LabelValue | null) => {
      setSavingGroup(groupName);
      setError(null);
      try {
        const effectiveAuthor = (author ?? loadSavedAuthor()).trim() || undefined;
        await client.traces.label.mutate({
          traceId,
          ...(runId ? { runId } : {}),
          group: groupName,
          value: nextValue,
          ...(effectiveAuthor ? { author: effectiveAuthor } : {}),
        });
        await onUpdated();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSavingGroup(null);
      }
    },
    [author, onUpdated, runId, traceId],
  );

  const handleToggleValue = useCallback(
    (group: TagGroupDefinition, value: string) => {
      const explicit = explicitLabels[group.name];
      const current = labelValueToArray(explicit);

      if (group.multiple) {
        const exists = current.includes(value);
        const next = exists ? current.filter((item) => item !== value) : [...current, value];
        void applyLabel(group.name, next.length > 0 ? next : null);
        return;
      }

      const isExplicitlySelected = explicit === value;
      void applyLabel(group.name, isExplicitlySelected ? null : value);
    },
    [applyLabel, explicitLabels],
  );

  const handleAddFreeText = useCallback(
    (group: TagGroupDefinition) => {
      const raw = (freeTextDrafts[group.name] ?? '').trim();
      if (!raw) return;
      const current = labelValueToArray(explicitLabels[group.name]);
      const next: LabelValue = group.multiple ? [...new Set([...current, raw])] : raw;
      setFreeTextDrafts((prev) => ({ ...prev, [group.name]: '' }));
      void applyLabel(group.name, next);
    },
    [applyLabel, explicitLabels, freeTextDrafts],
  );

  // Keyboard shortcuts (`1`–`4` for PII, or `1`–`9` for the active shortcutGroup in Review Mode).
  const activeShortcutGroup = useMemo(() => {
    if (!shortcutsEnabled) return null;
    const requested = groups.find((g) => g.name === shortcutGroup && g.values.length > 0);
    if (requested) return requested;
    return groups.find((g) => g.name === BUILTIN_PII_GROUP_NAME) ?? null;
  }, [groups, shortcutGroup, shortcutsEnabled]);

  useEffect(() => {
    if (!shortcutsEnabled || !activeShortcutGroup) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableElement(event.target)) return;

      const idx = Number.parseInt(event.key, 10) - 1;
      if (Number.isNaN(idx) || idx < 0 || idx >= activeShortcutGroup.values.length) return;
      if (idx > 8) return;

      event.preventDefault();
      const targetValue = activeShortcutGroup.values[idx];
      if (!targetValue) return;
      handleToggleValue(activeShortcutGroup, targetValue);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeShortcutGroup, handleToggleValue, shortcutsEnabled]);

  const groupRows = groups.map((group) => {
    const isPii = group.name === BUILTIN_PII_GROUP_NAME;
    const explicit = explicitLabels[group.name];
    const inherited = inheritedLabels[group.name];
    const effective = effectiveRunLabelsMap
      ? effectiveRunLabelsMap[group.name] !== undefined
        ? effectiveRunLabelsMap[group.name]
        : group.defaultValue
          ? group.multiple
            ? [group.defaultValue]
            : group.defaultValue
          : undefined
      : effectiveAnnotationLabel(annotation, group.name, groups);
    const explicitList = labelValueToArray(explicit);
    const inheritedList = labelValueToArray(inherited);
    const effectiveList = labelValueToArray(effective);
    const inheritedOnlyFreeText = effectiveList.filter((val) => !explicitList.includes(val));
    const isBusy = savingGroup === group.name;
    const showKeyHints = activeShortcutGroup?.name === group.name;
    const isFreeText = group.values.length === 0;

    return (
      <div
        key={group.name}
        className="flex flex-wrap items-center gap-1.5"
        title={group.description}
      >
        <span
          className={cx(
            'inline-flex shrink-0 items-center gap-1 font-mono text-[11px] font-medium text-zinc-500',
            !inline && 'min-w-[4.25rem]',
          )}
        >
          {isPii && (
            <ShieldCheckIcon aria-hidden="true" weight="bold" className="h-3 w-3 text-zinc-400" />
          )}
          {group.name}
        </span>

        {!isFreeText ? (
          <div className="flex flex-wrap items-center gap-1">
            {group.values.map((val, idx) => {
              const isExplicit = explicitList.includes(val);
              const isEffective = effectiveList.includes(val);
              const isInherited = isEffective && !isExplicit && inheritedList.includes(val);
              const isDefaultOnly = isEffective && !isExplicit;
              const chipClasses = isPii
                ? piiChipClasses(val, isEffective, isDefaultOnly)
                : genericChipClasses(isEffective, isDefaultOnly);

              return (
                <button
                  key={val}
                  type="button"
                  disabled={isBusy}
                  aria-pressed={isEffective}
                  onClick={() => handleToggleValue(group, val)}
                  title={
                    isInherited
                      ? `Inherited from trace (${val}) — click to set explicitly on this run`
                      : isDefaultOnly
                        ? `Default value (${val}) — click to set explicitly`
                        : isExplicit && !isEffective
                          ? `Set on run (${val}), overridden by stricter trace PII — click to clear`
                          : isExplicit
                            ? `Active — click to clear`
                            : `Set ${group.name} to ${val}`
                  }
                  className={cx(
                    'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] disabled:cursor-wait disabled:opacity-60',
                    chipClasses,
                  )}
                >
                  {showKeyHints && idx < 9 && (
                    <kbd className="rounded bg-[var(--surface-active)] px-1 font-mono text-[9px] text-current opacity-85">
                      {idx + 1}
                    </kbd>
                  )}
                  <span>{val}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1">
            {inheritedOnlyFreeText.map((val) => (
              <span
                key={`inherited-${val}`}
                title={`Inherited from trace (${val})`}
                className="inline-flex items-center gap-1 rounded-full border border-dashed border-indigo-400/35 bg-indigo-500/12 px-2 py-0.5 text-[11px] font-medium text-indigo-100/90"
              >
                <span>{val}</span>
              </span>
            ))}
            {explicitList.map((val) => (
              <span
                key={val}
                className="inline-flex items-center gap-1 rounded-full border border-indigo-400/40 bg-indigo-500/15 py-0.5 pr-1 pl-2 text-[11px] font-medium text-indigo-100"
              >
                <span>{val}</span>
                <button
                  type="button"
                  disabled={isBusy}
                  aria-label={`Remove ${val} from ${group.name}`}
                  onClick={() => handleToggleValue(group, val)}
                  className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-indigo-200/80 transition-colors hover:bg-[var(--surface-active)] hover:text-indigo-50"
                >
                  <XIcon aria-hidden="true" weight="bold" className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                handleAddFreeText(group);
              }}
              className="inline-flex items-center gap-1"
            >
              <input
                type="text"
                value={freeTextDrafts[group.name] ?? ''}
                onChange={(event) =>
                  setFreeTextDrafts((prev) => ({
                    ...prev,
                    [group.name]: event.target.value,
                  }))
                }
                placeholder={`Add ${group.name}…`}
                aria-label={`Add value for ${group.name}`}
                disabled={isBusy}
                className="h-6 w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-well)] px-2 text-[11px] text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
              />
              <button
                type="submit"
                disabled={isBusy || !(freeTextDrafts[group.name] ?? '').trim()}
                aria-label={`Apply ${group.name} value`}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 transition-colors hover:border-indigo-400/40 hover:text-indigo-100 disabled:opacity-40"
              >
                <PlusIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
              </button>
            </form>
          </div>
        )}
      </div>
    );
  });

  if (inline) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {groupRows}
        <AuditHistoryPopover entries={history} />
        {error && (
          <div className="w-full rounded-md bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300 ring-1 ring-rose-400/20">
            {error}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={cx('glass-well rounded-lg', compact ? 'px-3 py-2' : 'px-3.5 py-2.5')}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
          <TagIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-indigo-400" />
          <span>{runId ? 'Run labels' : 'Trace labels'}</span>
          {activeShortcutGroup && (
            <span className="ml-1 hidden rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 sm:inline">
              Keys 1–{Math.min(activeShortcutGroup.values.length, 9)} for {activeShortcutGroup.name}
            </span>
          )}
        </div>

        <AuditHistoryPopover entries={history} />
      </div>

      <div className={cx('flex flex-col', compact ? 'gap-1.5' : 'gap-2')}>{groupRows}</div>

      {error && (
        <div className="mt-2 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300 ring-1 ring-rose-400/20">
          {error}
        </div>
      )}
    </div>
  );
}

function AuditHistoryPopover({ entries }: { entries: AnnotationHistoryEntry[] }): ReactNode {
  return (
    <Popover className="relative">
      <PopoverButton className="glass-chip inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] text-zinc-400 transition-colors hover:text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60">
        <ClockCounterClockwiseIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
        <span>History</span>
        {entries.length > 0 && (
          <span className="rounded-full bg-[var(--surface-active)] px-1.5 font-mono text-[10px] text-zinc-200 tabular-nums">
            {entries.length}
          </span>
        )}
      </PopoverButton>
      <PopoverPanel
        anchor="bottom end"
        className="glass-strong z-[120] mt-1.5 w-80 max-w-[calc(100vw-2rem)] rounded-xl p-3 text-xs text-zinc-200 focus:outline-none"
      >
        <div className="mb-2 flex items-center justify-between">
          <span className="font-semibold text-zinc-100">Audit history</span>
          <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
            {entries.length} {entries.length === 1 ? 'entry' : 'entries'}
          </span>
        </div>
        {entries.length === 0 ? (
          <p className="py-3 text-center text-zinc-500">No curation changes recorded yet.</p>
        ) : (
          <ul className="m-0 max-h-64 list-none space-y-1.5 overflow-y-auto p-0 pr-0.5">
            {entries.map((entry) => (
              <li
                key={entry.id}
                className="rounded-lg border border-[var(--border-muted)] bg-[var(--surface-well)] px-2.5 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cx(
                        'rounded-full px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset',
                        historyKindBadge(entry.kind),
                      )}
                    >
                      {entry.kind}
                    </span>
                    <span className="truncate font-mono text-[11px] text-zinc-200">
                      {entry.target}
                    </span>
                  </div>
                  <span
                    className="shrink-0 font-mono text-[10px] text-zinc-500 tabular-nums"
                    title={entry.timestamp}
                  >
                    {formatTimestamp(entry.timestamp)}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[11px]">
                  <span className="text-zinc-500">{formatHistoryValue(entry.oldValue)}</span>
                  <span aria-hidden="true" className="text-zinc-600">
                    →
                  </span>
                  <span className="text-zinc-100">{formatHistoryValue(entry.newValue)}</span>
                </div>
                {(entry.author || entry.note) && (
                  <div className="mt-1 text-[11px] text-zinc-400">
                    {entry.author && <span className="text-zinc-300">{entry.author}</span>}
                    {entry.author && entry.note && <span className="mx-1 text-zinc-600">·</span>}
                    {entry.note && <span>{entry.note}</span>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </PopoverPanel>
    </Popover>
  );
}
