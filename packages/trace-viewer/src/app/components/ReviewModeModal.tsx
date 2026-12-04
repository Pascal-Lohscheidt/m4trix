import type {
  ContentBlock,
  JoinedToolResult,
  NeutralMessage,
  NeutralToolCall,
} from '@m4trix/tracing';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowSquareOutIcon,
  BrainIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  DownloadSimpleIcon,
  FilePdfIcon,
  FingerprintIcon,
  PencilSimpleIcon,
  PushPinIcon,
  RobotIcon,
  TreeStructureIcon,
  UserIcon,
  WarningCircleIcon,
  WarningIcon,
  WrenchIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { client } from '../api/client';
import {
  BUILTIN_PII_GROUP_NAME,
  base64ToBlobUrl,
  effectiveRunAnnotationLabels,
  isModelCallRun,
  isTruncatedRun,
  loadSavedAuthor,
  normalizeTagGroups,
  readAnnotationCorrection,
} from '../lib/curation';
import { cx, formatLatency, statusDotClass, statusTextClass } from '../lib/viewer';
import type { ModelCall, RunNode, TagGroupDefinition, TraceAnnotation, TraceRow } from '../types';
import { CorrectionEditor } from './CorrectionEditor';
import { LabelBar } from './LabelBar';
import { MediaBlobCard } from './PayloadSection';

export type ReviewWorkspaceProps = {
  traces: readonly TraceRow[];
  selectedTraceId: string | null;
  tagGroups: readonly TagGroupDefinition[];
  /** True only when Review mode is active and no modal dialog (Settings/Mapper) is open. */
  shortcutsActive: boolean;
  onOpenInTraces: (traceId: string, runId?: string | null) => void;
  onDataChanged: () => void | Promise<void>;
};

type QueueItem = {
  traceId: string;
  traceName: string;
  traceKeep: boolean;
  traceAnnotation?: TraceAnnotation;
  run: RunNode;
};

type ReviewQueueFilter = 'unreviewed' | 'needs-fix' | 'all' | 'kept';

function flattenModelCallRuns(root: RunNode): RunNode[] {
  const out: RunNode[] = [];
  const walk = (node: RunNode) => {
    if (isModelCallRun(node)) out.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  out.sort((a, b) => a.startTime.localeCompare(b.startTime));
  return out;
}

function isRunUnreviewedForGroup(
  item: Pick<QueueItem, 'run' | 'traceAnnotation'>,
  groupName: string,
): boolean {
  const effective = effectiveRunAnnotationLabels(item.traceAnnotation, item.run.annotation);
  if (groupName === BUILTIN_PII_GROUP_NAME) {
    return effective[BUILTIN_PII_GROUP_NAME] === 'unreviewed';
  }
  return effective[groupName] === undefined;
}

function isRunNeedsFix(item: Pick<QueueItem, 'run' | 'traceAnnotation'>): boolean {
  if (item.run.status === 'error') return true;
  if (isTruncatedRun(item.run)) return true;
  const effective = effectiveRunAnnotationLabels(item.traceAnnotation, item.run.annotation);
  if (effective[BUILTIN_PII_GROUP_NAME] === 'containsPII') return true;
  const quality = effective.quality;
  if (quality === 'bad' || quality === 'needs_edit') return true;
  if (effective.issue !== undefined) return true;
  return false;
}

function piiPillClasses(pii: string): string {
  switch (pii) {
    case 'freeOfPII':
      return 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200';
    case 'containsPII':
      return 'border-rose-400/35 bg-rose-500/12 text-rose-200';
    case 'redacted':
      return 'border-sky-400/35 bg-sky-500/12 text-sky-200';
    default:
      return 'border-amber-400/30 bg-amber-500/10 text-amber-200/90';
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

function itemKey(item: Pick<QueueItem, 'traceId' | 'run'>): string {
  return `${item.traceId}::${item.run.runId}`;
}

function withUniqueKeys<T>(
  items: readonly T[],
  baseKey: (item: T) => string,
): Array<{ key: string; item: T }> {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return { key: seen === 0 ? base : `${base}#${seen}`, item };
  });
}

function contentBlockBaseKey(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return `text:${block.text.slice(0, 40)}`;
    case 'thinking':
      return `thinking:${block.thinking.slice(0, 40)}`;
    case 'image':
      return `image:${block.blobRef ?? block.url ?? block.mediaType ?? 'inline'}`;
    case 'document':
      return `doc:${block.blobRef ?? block.url ?? block.name ?? block.mediaType ?? 'inline'}`;
    case 'tool_use':
      return `tool_use:${block.id ?? block.name}`;
    case 'tool_result':
      return `tool_result:${block.toolCallId ?? 'res'}`;
  }
}

export function ReviewWorkspace({
  traces,
  selectedTraceId,
  tagGroups,
  shortcutsActive,
  onOpenInTraces,
  onDataChanged,
}: ReviewWorkspaceProps): ReactNode {
  const groups = useMemo(() => normalizeTagGroups(tagGroups), [tagGroups]);
  const [targetGroup, setTargetGroup] = useState<string>(BUILTIN_PII_GROUP_NAME);
  const [filterMode, setFilterMode] = useState<ReviewQueueFilter>('unreviewed');

  const [allItems, setAllItems] = useState<QueueItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanErr, setScanErr] = useState<string | null>(null);

  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [modelCall, setModelCall] = useState<ModelCall | null>(null);
  const [loadingCall, setLoadingCall] = useState(false);
  const [callErr, setCallErr] = useState<string | null>(null);

  const [keepBusy, setKeepBusy] = useState(false);
  const [keepErr, setKeepErr] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorFocusSignal, setEditorFocusSignal] = useState(0);

  const activeRowRef = useRef<HTMLButtonElement | null>(null);

  // Scan filtered traces for model-call runs whenever the filtered trace list changes.
  useEffect(() => {
    let cancelled = false;
    setScanning(true);
    setScanErr(null);

    const orderedTraces = [...traces].sort((a, b) => {
      if (a.traceId === selectedTraceId) return -1;
      if (b.traceId === selectedTraceId) return 1;
      return 0;
    });

    void (async () => {
      try {
        const collected: QueueItem[] = [];
        const batchSize = 6;
        for (let i = 0; i < orderedTraces.length; i += batchSize) {
          if (cancelled) return;
          const slice = orderedTraces.slice(i, i + batchSize);
          const trees = await Promise.all(
            slice.map(async (trace) => {
              try {
                const tree = await client.traces.getTree.query({ traceId: trace.traceId });
                return { trace, tree };
              } catch {
                return { trace, tree: null };
              }
            }),
          );
          for (const { trace, tree } of trees) {
            if (!tree) continue;
            const runs = flattenModelCallRuns(tree.root as RunNode);
            for (const run of runs) {
              collected.push({
                traceId: trace.traceId,
                traceName: trace.name || trace.traceId,
                traceKeep: Boolean(tree.trace.keep ?? trace.keep),
                traceAnnotation: tree.trace.annotation,
                run,
              });
            }
          }
        }
        if (cancelled) return;
        setAllItems(collected);
      } catch (e) {
        if (cancelled) return;
        setScanErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setScanning(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectedTraceId, traces]);

  // Keep targetGroup valid if custom groups change.
  useEffect(() => {
    if (!groups.some((g) => g.name === targetGroup)) {
      setTargetGroup(BUILTIN_PII_GROUP_NAME);
    }
  }, [groups, targetGroup]);

  const unreviewedItems = useMemo(
    () => allItems.filter((item) => isRunUnreviewedForGroup(item, targetGroup)),
    [allItems, targetGroup],
  );
  const needsFixItems = useMemo(() => allItems.filter((item) => isRunNeedsFix(item)), [allItems]);
  const keptItems = useMemo(() => allItems.filter((item) => item.traceKeep), [allItems]);

  const reviewedCount = allItems.length - unreviewedItems.length;
  const progressPct =
    allItems.length > 0 ? Math.min(100, Math.round((reviewedCount / allItems.length) * 100)) : 0;

  // Build visible queue; keep the currently viewed item pinned when just labeled/fixed so
  // the user can finish secondary tags or edits before advancing.
  const visibleItems = useMemo(() => {
    const baseList =
      filterMode === 'all'
        ? allItems
        : filterMode === 'unreviewed'
          ? unreviewedItems
          : filterMode === 'needs-fix'
            ? needsFixItems
            : keptItems;

    if (filterMode === 'all' || !activeKey) return baseList;
    const baseKeys = new Set(baseList.map(itemKey));
    if (!baseKeys.has(activeKey)) {
      const pinned = allItems.find((item) => itemKey(item) === activeKey);
      if (pinned) {
        const idx = allItems.indexOf(pinned);
        const before = baseList.filter((item) => allItems.indexOf(item) < idx);
        const after = baseList.filter((item) => allItems.indexOf(item) > idx);
        return [...before, pinned, ...after];
      }
    }
    return baseList;
  }, [activeKey, allItems, filterMode, keptItems, needsFixItems, unreviewedItems]);

  // Ensure an active item is selected when the queue loads or filter changes.
  useEffect(() => {
    if (visibleItems.length === 0) {
      setActiveKey(null);
      return;
    }
    if (!activeKey || !visibleItems.some((item) => itemKey(item) === activeKey)) {
      setActiveKey(itemKey(visibleItems[0]));
    }
  }, [activeKey, visibleItems]);

  const activeIndex = useMemo(
    () => (activeKey ? visibleItems.findIndex((item) => itemKey(item) === activeKey) : -1),
    [activeKey, visibleItems],
  );
  const currentItem = activeIndex >= 0 ? visibleItems[activeIndex] : null;
  const currentIsUnreviewed = currentItem
    ? isRunUnreviewedForGroup(currentItem, targetGroup)
    : false;
  const currentCorrection = currentItem
    ? readAnnotationCorrection(currentItem.run.annotation)
    : undefined;

  // Scroll focused queue item into view when navigating via keyboard.
  useEffect(() => {
    if (!activeKey) return;
    activeRowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeKey]);

  // Collapse or expand correction editor per run (auto-open if already corrected).
  const currentKey = currentItem ? itemKey(currentItem) : null;
  const hasExistingCorrection = Boolean(currentCorrection);
  useEffect(() => {
    if (!currentKey) {
      setEditorOpen(false);
      return;
    }
    setEditorOpen(hasExistingCorrection);
  }, [currentKey, hasExistingCorrection]);

  const fetchCurrentModelCall = useCallback(async (traceId: string, runId: string) => {
    setLoadingCall(true);
    setCallErr(null);
    try {
      const res = await client.traces.getModelCall.query({
        traceId,
        runId,
        includeToolOutputs: true,
        inlineMedia: true,
      });
      setModelCall(res as ModelCall | null);
    } catch (e) {
      setCallErr(e instanceof Error ? e.message : String(e));
      setModelCall(null);
    } finally {
      setLoadingCall(false);
    }
  }, []);

  const currentTraceId = currentItem?.traceId ?? null;
  const currentRunId = currentItem?.run.runId ?? null;

  useEffect(() => {
    if (!currentTraceId || !currentRunId) {
      setModelCall(null);
      setCallErr(null);
      return;
    }
    setKeepErr(null);
    void fetchCurrentModelCall(currentTraceId, currentRunId);
  }, [currentRunId, currentTraceId, fetchCurrentModelCall]);

  const goPrev = useCallback(() => {
    if (activeIndex > 0) {
      setActiveKey(itemKey(visibleItems[activeIndex - 1]));
    }
  }, [activeIndex, visibleItems]);

  const goNext = useCallback(() => {
    if (activeIndex >= 0 && activeIndex < visibleItems.length - 1) {
      setActiveKey(itemKey(visibleItems[activeIndex + 1]));
    }
  }, [activeIndex, visibleItems]);

  const jumpNextUnreviewed = useCallback(() => {
    if (unreviewedItems.length === 0) return;
    const currentPos = currentItem ? allItems.indexOf(currentItem) : -1;
    const after = unreviewedItems.find((item) => allItems.indexOf(item) > currentPos);
    const target = after ?? unreviewedItems[0];
    if (target) setActiveKey(itemKey(target));
  }, [allItems, currentItem, unreviewedItems]);

  // Keyboard shortcuts: j / n / ArrowRight -> next, k / p / ArrowLeft -> prev, e -> edit correction.
  // Strictly disabled when Settings/Mapper dialogs are open or focus is inside an editable element.
  useEffect(() => {
    if (!shortcutsActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;

      if (event.key === 'j' || event.key === 'n' || event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
      } else if (event.key === 'k' || event.key === 'p' || event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrev();
      } else if (event.key === 'e' && currentItem) {
        event.preventDefault();
        setEditorOpen((prev) => {
          const next = !prev;
          if (next) setEditorFocusSignal((sig) => sig + 1);
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentItem, goNext, goPrev, shortcutsActive]);

  const handleRunUpdated = useCallback(async () => {
    if (!currentItem) return;
    const { traceId, run } = currentItem;
    try {
      const updatedTree = await client.traces.getTree.query({ traceId });
      if (updatedTree) {
        const refreshedRuns = flattenModelCallRuns(updatedTree.root as RunNode);
        const byId = new Map(refreshedRuns.map((r) => [r.runId, r]));
        setAllItems((prev) =>
          prev.map((item) => {
            if (item.traceId !== traceId) return item;
            const fresh = byId.get(item.run.runId);
            return fresh
              ? {
                  ...item,
                  traceKeep: Boolean(updatedTree.trace.keep),
                  traceAnnotation: updatedTree.trace.annotation,
                  run: fresh,
                }
              : {
                  ...item,
                  traceKeep: Boolean(updatedTree.trace.keep),
                  traceAnnotation: updatedTree.trace.annotation,
                };
          }),
        );
      }
      await fetchCurrentModelCall(traceId, run.runId);
      await onDataChanged();
    } catch {
      // Ignore refresh errors; mutation error is already shown by child components.
    }
  }, [currentItem, fetchCurrentModelCall, onDataChanged]);

  const handleToggleKeep = useCallback(async () => {
    if (!currentItem) return;
    const { traceId, traceKeep } = currentItem;
    const nextKeep = !traceKeep;
    setKeepBusy(true);
    setKeepErr(null);
    try {
      const author = loadSavedAuthor().trim() || undefined;
      await client.traces.setKeep.mutate({
        traceId,
        keep: nextKeep,
        ...(author ? { author } : {}),
      });
      setAllItems((prev) =>
        prev.map((item) => (item.traceId === traceId ? { ...item, traceKeep: nextKeep } : item)),
      );
      await onDataChanged();
    } catch (e) {
      setKeepErr(e instanceof Error ? e.message : String(e));
    } finally {
      setKeepBusy(false);
    }
  }, [currentItem, onDataChanged]);

  const queueFilters: Array<{ key: ReviewQueueFilter; label: string; count: number }> = [
    { key: 'unreviewed', label: 'Unreviewed', count: unreviewedItems.length },
    { key: 'needs-fix', label: 'Needs fix', count: needsFixItems.length },
    { key: 'all', label: 'All', count: allItems.length },
    { key: 'kept', label: 'Kept', count: keptItems.length },
  ];

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-[var(--surface-canvas)]">
      {/* Left queue sidebar */}
      <aside className="flex w-[300px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--surface-panel)]">
        <div className="shrink-0 space-y-2.5 border-b border-[var(--border-subtle)] p-3">
          {/* Queue filter tabs */}
          <div
            role="tablist"
            aria-label="Review queue filter"
            className="grid grid-cols-2 gap-1 rounded-md border border-[var(--border-muted)] bg-[var(--surface-well)] p-1"
          >
            {queueFilters.map((tab) => {
              const active = filterMode === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setFilterMode(tab.key);
                    setActiveKey(null);
                  }}
                  className={cx(
                    'flex items-center justify-between gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors',
                    active
                      ? 'bg-[var(--surface-segment-active)] text-zinc-50 shadow-[var(--shadow-segment)] ring-1 ring-[var(--border-subtle)]'
                      : 'text-zinc-400 hover:bg-[var(--surface-hover)] hover:text-zinc-200',
                  )}
                >
                  <span className="truncate">{tab.label}</span>
                  <span
                    className={cx(
                      'font-mono text-[10px] tabular-nums',
                      active ? 'text-indigo-300' : 'text-zinc-500',
                    )}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Target review tag group + progress */}
          <div className="flex items-center justify-between gap-2">
            <label className="glass-well inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-[11px]">
              <span className="text-zinc-500">Group</span>
              <select
                aria-label="Target review group"
                value={targetGroup}
                onChange={(event) => {
                  setTargetGroup(event.target.value);
                  setActiveKey(null);
                }}
                className="min-w-0 cursor-pointer bg-transparent font-mono text-[11px] text-indigo-200 outline-none"
              >
                {groups.map((group) => (
                  <option key={group.name} value={group.name}>
                    {group.name}
                  </option>
                ))}
              </select>
            </label>

            <span className="shrink-0 font-mono text-[11px] text-zinc-400 tabular-nums">
              {reviewedCount}/{allItems.length} reviewed
            </span>
          </div>

          {/* Progress bar */}
          <div className="space-y-1">
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface-active)]">
              <div
                className={cx(
                  'h-full rounded-full transition-[width] duration-300',
                  progressPct === 100 && allItems.length > 0 ? 'bg-emerald-400' : 'bg-indigo-500',
                )}
                style={{ width: `${progressPct}%` }}
              />
            </div>
            {scanning && (
              <div className="text-[10px] text-zinc-500">
                Scanning {traces.length} {traces.length === 1 ? 'trace' : 'traces'}…
              </div>
            )}
          </div>
        </div>

        {/* Scrollable queue list */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {scanErr ? (
            <div className="p-3">
              <div className="rounded-lg bg-rose-500/10 p-3 text-xs text-rose-300 ring-1 ring-rose-400/20">
                {scanErr}
              </div>
            </div>
          ) : scanning && allItems.length === 0 ? (
            <div className="space-y-2 p-3">
              {['q1', 'q2', 'q3', 'q4', 'q5'].map((slot) => (
                <div
                  key={slot}
                  className="h-14 animate-pulse rounded-md bg-[var(--surface-hover)]"
                />
              ))}
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center p-6 text-center">
              <CheckCircleIcon
                aria-hidden="true"
                weight="duotone"
                className="mb-2 h-8 w-8 text-emerald-400/75"
              />
              <div className="text-xs font-medium text-zinc-200">
                {allItems.length === 0
                  ? 'No model calls found'
                  : filterMode === 'unreviewed'
                    ? `All reviewed in "${targetGroup}"`
                    : filterMode === 'needs-fix'
                      ? 'No items flagged for fix'
                      : 'No kept calls'}
              </div>
              <p className="mt-1 text-[11px] text-zinc-500">
                {allItems.length === 0
                  ? 'Clear the search filter or record model calls.'
                  : 'Switch filter tabs above to browse other calls.'}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-muted)]">
              {visibleItems.map((item) => {
                const key = itemKey(item);
                const active = key === activeKey;
                const effective = effectiveRunAnnotationLabels(
                  item.traceAnnotation,
                  item.run.annotation,
                );
                const pii = String(effective[BUILTIN_PII_GROUP_NAME] ?? 'unreviewed');
                const corrected = Boolean(readAnnotationCorrection(item.run.annotation));
                const truncated = isTruncatedRun(item.run);

                return (
                  <button
                    key={key}
                    ref={active ? activeRowRef : null}
                    type="button"
                    onClick={() => setActiveKey(key)}
                    aria-current={active ? 'true' : undefined}
                    className={cx(
                      'relative flex w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors focus:outline-none focus-visible:bg-[var(--surface-active)]',
                      active ? 'bg-indigo-500/[0.12]' : 'hover:bg-[var(--surface-hover)]',
                    )}
                  >
                    {active && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-0 left-0 w-[2px] bg-indigo-500"
                      />
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={cx(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            statusDotClass(item.run.status),
                          )}
                        />
                        <span
                          className={cx(
                            'truncate text-xs font-medium',
                            active ? 'text-zinc-50' : 'text-zinc-200',
                          )}
                        >
                          {item.traceName}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {corrected && (
                          <span title="Has human output correction">
                            <PencilSimpleIcon
                              aria-hidden="true"
                              weight="fill"
                              className="h-3 w-3 text-indigo-400"
                            />
                          </span>
                        )}
                        {item.traceKeep && (
                          <span title="Trace is kept">
                            <PushPinIcon
                              aria-hidden="true"
                              weight="fill"
                              className="h-3 w-3 text-sky-300"
                            />
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[11px] text-zinc-400">
                        {item.run.name}
                      </span>
                      <span
                        className={cx(
                          'shrink-0 rounded-full border px-1.5 py-px font-mono text-[10px]',
                          piiPillClasses(pii),
                        )}
                      >
                        {pii}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                      <span className="truncate">{item.run.model || 'unknown model'}</span>
                      {item.run.latencyMs != null && (
                        <>
                          <span>·</span>
                          <span className="shrink-0 tabular-nums">
                            {formatLatency(item.run.latencyMs)}
                          </span>
                        </>
                      )}
                      {truncated && (
                        <span className="ml-auto shrink-0 text-amber-300">truncated</span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Right full-height inspection workspace */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface-rail)]">
        {!currentItem ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <CheckCircleIcon
              aria-hidden="true"
              weight="duotone"
              className="h-12 w-12 text-emerald-400/75"
            />
            <div className="text-base font-semibold text-zinc-100">
              {allItems.length === 0
                ? 'No model calls found in filtered traces'
                : filterMode === 'unreviewed'
                  ? `All model calls reviewed in "${targetGroup}"`
                  : 'No items match this queue filter'}
            </div>
            <p className="max-w-sm text-xs text-zinc-500">
              {allItems.length === 0
                ? 'Clear the top search bar or record llm / chat_model runs to review them here.'
                : 'Switch to "All" or choose another tag group in the queue sidebar to keep curating.'}
            </p>
          </div>
        ) : (
          <>
            {/* Compact sticky top curation bar */}
            <header className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-4 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cx(
                        'h-2 w-2 shrink-0 rounded-full',
                        statusDotClass(currentItem.run.status),
                      )}
                    />
                    <span className="truncate text-sm font-semibold text-zinc-50">
                      {currentItem.traceName}
                    </span>
                    <span className="text-zinc-600">/</span>
                    <span className="truncate font-mono text-xs text-zinc-300">
                      {currentItem.run.name}
                    </span>
                    {!currentIsUnreviewed && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400/12 px-2 py-0.5 text-[10px] font-medium text-emerald-200 ring-1 ring-emerald-300/25">
                        <CheckCircleIcon aria-hidden="true" weight="fill" className="h-3 w-3" />
                        Reviewed
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-500">
                    <span>{modelCall?.model || currentItem.run.model || 'unknown model'}</span>
                    {modelCall?.provider && (
                      <>
                        <span>·</span>
                        <span>{modelCall.provider}</span>
                      </>
                    )}
                    {currentItem.run.latencyMs != null && (
                      <>
                        <span>·</span>
                        <span className="tabular-nums">
                          {formatLatency(currentItem.run.latencyMs)}
                        </span>
                      </>
                    )}
                    {modelCall && (
                      <>
                        <span>·</span>
                        <span className="tabular-nums">
                          {modelCall.usage.input} in / {modelCall.usage.output} out
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenInTraces(currentItem.traceId, currentItem.run.runId)}
                    className="glass-chip inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap text-zinc-200 hover:text-zinc-50 active:scale-[0.98]"
                  >
                    <TreeStructureIcon
                      aria-hidden="true"
                      weight="bold"
                      className="h-3.5 w-3.5 text-indigo-400"
                    />
                    <span>Open in Traces</span>
                  </button>

                  <button
                    type="button"
                    disabled={keepBusy}
                    aria-pressed={currentItem.traceKeep}
                    onClick={() => void handleToggleKeep()}
                    title={
                      currentItem.traceKeep
                        ? 'Pinned — protected from retention cleanup. Click to unpin.'
                        : 'Pin this trace to outlive retention / lifecycle rules.'
                    }
                    className={cx(
                      'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] disabled:cursor-wait disabled:opacity-60',
                      currentItem.traceKeep
                        ? 'border-sky-400/45 bg-sky-500/15 text-sky-200 hover:bg-sky-500/22'
                        : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 hover:border-[var(--border-strong)] hover:bg-[var(--surface-chip-hover)] hover:text-zinc-100',
                    )}
                  >
                    <PushPinIcon
                      aria-hidden="true"
                      weight={currentItem.traceKeep ? 'fill' : 'bold'}
                      className={cx(
                        'h-3.5 w-3.5',
                        currentItem.traceKeep ? 'text-sky-300' : 'text-zinc-400',
                      )}
                    />
                    <span>{currentItem.traceKeep ? 'Kept' : 'Keep'}</span>
                  </button>
                </div>
              </div>

              {keepErr && <div className="mt-1.5 text-xs text-rose-300">{keepErr}</div>}

              {/* Inline LabelBar with numeric shortcuts */}
              <div className="mt-2 border-t border-[var(--border-muted)] pt-2">
                <LabelBar
                  traceId={currentItem.traceId}
                  runId={currentItem.run.runId}
                  annotation={currentItem.run.annotation}
                  inheritedAnnotation={currentItem.traceAnnotation}
                  tagGroups={groups}
                  shortcutsEnabled={shortcutsActive}
                  shortcutGroup={targetGroup}
                  compact
                  inline
                  onUpdated={handleRunUpdated}
                />
              </div>
            </header>

            {/* Full-height scrollable conversation & output + inline correction editor */}
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              <div className="mx-auto max-w-4xl space-y-4">
                {loadingCall && (
                  <div className="space-y-3">
                    <div className="h-20 animate-pulse rounded-lg bg-[var(--surface-hover)]" />
                    <div className="h-32 animate-pulse rounded-lg bg-[var(--surface-hover)]" />
                    <div className="h-28 animate-pulse rounded-lg bg-[var(--surface-hover)]" />
                  </div>
                )}

                {callErr && (
                  <div className="rounded-lg bg-rose-500/10 p-3 text-xs text-rose-300 ring-1 ring-rose-400/20">
                    {callErr}
                  </div>
                )}

                {!loadingCall && modelCall && <ModelCallConversation call={modelCall} />}

                <CorrectionEditor
                  key={`${currentItem.traceId}::${currentItem.run.runId}`}
                  traceId={currentItem.traceId}
                  runId={currentItem.run.runId}
                  modelCall={modelCall}
                  existingCorrection={currentCorrection}
                  onSaved={handleRunUpdated}
                  open={editorOpen}
                  onOpenChange={setEditorOpen}
                  focusSignal={editorFocusSignal}
                />
              </div>
            </div>

            {/* Clean bottom navigation bar */}
            <footer className="flex h-11 shrink-0 items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--surface-panel)] px-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={activeIndex <= 0}
                  onClick={goPrev}
                  title="Previous (k or ←)"
                  className="glass-chip inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium text-zinc-200 hover:text-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ArrowLeftIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                  <span>Previous</span>
                  <kbd className="ml-0.5 hidden rounded bg-[var(--surface-active)] px-1 font-mono text-[10px] text-zinc-400 sm:inline">
                    k
                  </kbd>
                </button>

                <span className="px-1 font-mono text-xs text-zinc-400 tabular-nums">
                  {activeIndex + 1} of {visibleItems.length}
                </span>

                <button
                  type="button"
                  disabled={activeIndex < 0 || activeIndex >= visibleItems.length - 1}
                  onClick={goNext}
                  title="Next (j or →)"
                  className="glass-chip inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium text-zinc-200 hover:text-zinc-50 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <span>Next</span>
                  <kbd className="ml-0.5 hidden rounded bg-[var(--surface-active)] px-1 font-mono text-[10px] text-zinc-400 sm:inline">
                    j
                  </kbd>
                  <ArrowRightIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                </button>

                {unreviewedItems.length > 0 && (
                  <button
                    type="button"
                    onClick={jumpNextUnreviewed}
                    className="btn-primary ml-1 inline-flex h-7 items-center rounded-md px-3 text-xs font-medium whitespace-nowrap"
                  >
                    Next unreviewed
                  </button>
                )}
              </div>

              <div className="hidden items-center gap-2 text-[11px] text-zinc-500 lg:flex">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--border-muted)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    j/k
                  </kbd>
                  <span>navigate</span>
                </span>
                <span aria-hidden="true" className="text-zinc-700">
                  ·
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--border-muted)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    1–4
                  </kbd>
                  <span>label ({targetGroup})</span>
                </span>
                <span aria-hidden="true" className="text-zinc-700">
                  ·
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--border-muted)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    e
                  </kbd>
                  <span>edit output</span>
                </span>
              </div>
            </footer>
          </>
        )}
      </main>
    </div>
  );
}

function ModelCallConversation({ call }: { call: ModelCall }): ReactNode {
  const [systemOpen, setSystemOpen] = useState(true);
  const hasSystem = call.system.length > 0;

  // Match output.toolCalls with joined toolResults.
  const matchedToolPairs = useMemo(() => {
    const usedResultIds = new Set<string>();
    const pairs: Array<{ toolCall: NeutralToolCall; result?: JoinedToolResult }> = [];

    for (const tc of call.output.toolCalls) {
      let match = tc.id
        ? call.toolResults.find((tr) => tr.toolCallId === tc.id && !usedResultIds.has(tr.runId))
        : undefined;
      if (!match) {
        match = call.toolResults.find((tr) => tr.name === tc.name && !usedResultIds.has(tr.runId));
      }
      if (match) usedResultIds.add(match.runId);
      pairs.push({ toolCall: tc, result: match });
    }

    const unmatchedResults = call.toolResults.filter((tr) => !usedResultIds.has(tr.runId));
    return { pairs, unmatchedResults };
  }, [call.output.toolCalls, call.toolResults]);

  return (
    <div className="space-y-3">
      {call.truncated && (
        <div className="flex items-start gap-2 rounded-lg bg-amber-500/12 px-3 py-2.5 text-xs text-amber-200 ring-1 ring-amber-400/30 ring-inset">
          <WarningIcon
            aria-hidden="true"
            weight="fill"
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-300"
          />
          <div>
            <div className="font-medium text-amber-100">Truncated payload</div>
            <div className="mt-0.5 text-amber-200/85">
              Input or output exceeded maxPayloadBytes during capture. This call is ineligible for
              training export.
            </div>
          </div>
        </div>
      )}

      {/* System prompt */}
      {hasSystem && (
        <div className="glass-well rounded-lg p-3">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setSystemOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-200 hover:text-zinc-50"
            >
              {systemOpen ? (
                <CaretDownIcon
                  aria-hidden="true"
                  weight="bold"
                  className="h-3.5 w-3.5 text-zinc-400"
                />
              ) : (
                <CaretRightIcon
                  aria-hidden="true"
                  weight="bold"
                  className="h-3.5 w-3.5 text-zinc-400"
                />
              )}
              <span>System prompt</span>
            </button>
            <span
              title={`System prompt SHA-256: ${call.systemPromptHash}`}
              className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-hover)] px-2 py-0.5 font-mono text-[10px] text-zinc-400"
            >
              <FingerprintIcon
                aria-hidden="true"
                weight="bold"
                className="h-3 w-3 text-indigo-400"
              />
              {call.systemPromptHash.slice(0, 12)}
            </span>
          </div>
          {systemOpen && (
            <div className="mt-2 space-y-2 border-t border-[var(--border-muted)] pt-2">
              {withUniqueKeys(call.system, contentBlockBaseKey).map(({ key, item }) => (
                <ContentBlockView key={`sys-${key}`} block={item} />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Input messages */}
      <div className="space-y-2.5">
        {withUniqueKeys(
          call.messages,
          (msg) => `${msg.role}:${msg.toolCallId ?? msg.name ?? msg.content.length}`,
        ).map(({ key, item }) => (
          <MessageBubble key={`msg-${key}`} message={item} />
        ))}
      </div>

      {/* Assistant Output */}
      <div className="rounded-lg border border-indigo-400/25 bg-indigo-500/[0.07] p-3.5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-100">
            <RobotIcon aria-hidden="true" weight="fill" className="h-4 w-4 text-indigo-400" />
            Assistant output
          </span>
          {call.output.stopReason && (
            <span className="rounded-full bg-[var(--surface-active)] px-2 py-0.5 font-mono text-[10px] text-zinc-400">
              stop: {call.output.stopReason}
            </span>
          )}
        </div>

        {call.output.content.length > 0 ? (
          <div className="space-y-2">
            {withUniqueKeys(call.output.content, contentBlockBaseKey).map(({ key, item }) => (
              <ContentBlockView key={`out-${key}`} block={item} />
            ))}
          </div>
        ) : matchedToolPairs.pairs.length === 0 ? (
          <div className="text-xs text-zinc-500 italic">Empty output content.</div>
        ) : null}

        {/* Joined Tool Calls -> Tool Run Results / Errors */}
        {matchedToolPairs.pairs.length > 0 && (
          <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="text-[11px] font-medium text-zinc-400">
              Tool calls &amp; joined results ({matchedToolPairs.pairs.length})
            </div>
            {withUniqueKeys(
              matchedToolPairs.pairs,
              ({ toolCall, result }) => toolCall.id ?? result?.runId ?? toolCall.name,
            ).map(({ key, item }) => (
              <JoinedToolCallCard key={key} toolCall={item.toolCall} result={item.result} />
            ))}
          </div>
        )}

        {matchedToolPairs.unmatchedResults.length > 0 && (
          <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="text-[11px] font-medium text-zinc-400">
              Additional tool runs ({matchedToolPairs.unmatchedResults.length})
            </div>
            {matchedToolPairs.unmatchedResults.map((result) => (
              <JoinedToolResultView key={result.runId} result={result} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function MessageBubble({ message }: { message: NeutralMessage }): ReactNode {
  const roleTone =
    message.role === 'user'
      ? 'border-[var(--border-subtle)] bg-[var(--surface-card)]'
      : message.role === 'tool'
        ? 'border-sky-300/20 bg-sky-400/[0.06]'
        : 'border-[var(--border-muted)] bg-[var(--surface-well)]';

  return (
    <div className={cx('rounded-lg border p-3', roleTone)}>
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-zinc-300">
        {message.role === 'user' && (
          <UserIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-zinc-300" />
        )}
        {message.role === 'assistant' && (
          <RobotIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-indigo-400" />
        )}
        {message.role === 'tool' && (
          <WrenchIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-sky-300" />
        )}
        <span className="capitalize">{message.role}</span>
        {message.name && <span className="font-mono text-zinc-500">({message.name})</span>}
        {message.toolCallId && (
          <span className="ml-auto font-mono text-[10px] text-zinc-500">{message.toolCallId}</span>
        )}
      </div>

      <div className="space-y-2">
        {withUniqueKeys(message.content, contentBlockBaseKey).map(({ key, item }) => (
          <ContentBlockView key={`blk-${key}`} block={item} />
        ))}
        {message.toolCalls &&
          withUniqueKeys(message.toolCalls, (tc) => tc.id ?? tc.name).map(({ key, item: tc }) => (
            <div key={key} className="rounded-xl border border-sky-300/20 bg-sky-400/[0.05] p-2.5">
              <div className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-sky-200">
                <WrenchIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
                <span>{tc.name}</span>
                {tc.id && <span className="text-zinc-500">{tc.id}</span>}
              </div>
              <pre className="m-0 mt-1.5 max-h-40 overflow-auto rounded-lg border border-[var(--border-muted)] bg-[var(--surface-well)] p-2 font-mono text-[11px] text-zinc-300">
                {JSON.stringify(tc.args, null, 2)}
              </pre>
            </div>
          ))}
      </div>
    </div>
  );
}

function ContentBlockView({ block }: { block: ContentBlock }): ReactNode {
  const [thinkingOpen, setThinkingOpen] = useState(false);

  switch (block.type) {
    case 'text':
      return (
        <div className="text-xs leading-relaxed whitespace-pre-wrap break-words text-zinc-200">
          {block.text}
        </div>
      );
    case 'thinking':
      return (
        <div className="rounded-xl border border-amber-300/20 bg-amber-400/[0.05] p-2">
          <button
            type="button"
            onClick={() => setThinkingOpen((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-200"
          >
            <BrainIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
            <span>{thinkingOpen ? 'Hide thinking' : 'Show thinking'}</span>
          </button>
          {thinkingOpen && (
            <div className="mt-1.5 text-[11px] leading-relaxed whitespace-pre-wrap break-words text-amber-100/80">
              {block.thinking}
            </div>
          )}
        </div>
      );
    case 'image':
      return <InlineImageBlock block={block} />;
    case 'document':
      return <InlineDocumentBlock block={block} />;
    case 'tool_use':
      return (
        <div className="rounded-xl border border-sky-300/20 bg-sky-400/[0.05] p-2.5">
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-sky-200">
            <WrenchIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
            <span>{block.name}</span>
            {block.id && <span className="text-zinc-500">{block.id}</span>}
          </div>
          <pre className="m-0 mt-1.5 max-h-40 overflow-auto rounded-lg border border-[var(--border-muted)] bg-[var(--surface-well)] p-2 font-mono text-[11px] text-zinc-300">
            {JSON.stringify(block.args, null, 2)}
          </pre>
        </div>
      );
    case 'tool_result':
      return (
        <div
          className={cx(
            'rounded-xl border p-2.5 text-xs',
            block.isError
              ? 'border-rose-400/25 bg-rose-500/10 text-rose-200'
              : 'border-[var(--border-subtle)] bg-[var(--surface-well)] text-zinc-300',
          )}
        >
          {typeof block.content === 'string' ? (
            <pre className="m-0 max-h-44 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-words">
              {block.content}
            </pre>
          ) : (
            <div className="space-y-1.5">
              {withUniqueKeys(block.content, contentBlockBaseKey).map(({ key, item }) => (
                <ContentBlockView key={`tr-${key}`} block={item} />
              ))}
            </div>
          )}
        </div>
      );
  }
}

function InlineImageBlock({
  block,
}: {
  block: Extract<ContentBlock, { type: 'image' }>;
}): ReactNode {
  if (block.data) {
    const src = block.data.startsWith('data:')
      ? block.data
      : `data:${block.mediaType ?? 'image/png'};base64,${block.data}`;
    const isSvg =
      (block.mediaType ?? '').toLowerCase() === 'image/svg+xml' ||
      src.toLowerCase().startsWith('data:image/svg+xml');
    if (isSvg) {
      return (
        <div className="block w-fit overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-panel)]">
          <img
            src={src}
            alt={block.mediaType ?? 'Inline media attachment'}
            className="max-h-56 max-w-full object-contain"
          />
        </div>
      );
    }
    return (
      <a
        href={src}
        target="_blank"
        rel="noreferrer"
        className="block w-fit overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-panel)]"
      >
        <img
          src={src}
          alt={block.mediaType ?? 'Inline media attachment'}
          className="max-h-56 max-w-full object-contain"
        />
      </a>
    );
  }
  if (block.url) {
    return (
      <a
        href={block.url}
        target="_blank"
        rel="noreferrer"
        className="block w-fit overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-panel)]"
      >
        <img
          src={block.url}
          alt="Remote media attachment"
          className="max-h-56 max-w-full object-contain"
        />
      </a>
    );
  }
  if (block.blobRef) {
    return (
      <MediaBlobCard
        blobRef={{
          $m4trixBlob: block.blobRef,
          kind: 'media',
          mediaType: block.mediaType ?? 'image/png',
          bytes: 0,
          sha256: '',
        }}
      />
    );
  }
  return <div className="text-[11px] text-zinc-500">Image attachment (no data)</div>;
}

function InlineDocumentBlock({
  block,
}: {
  block: Extract<ContentBlock, { type: 'document' }>;
}): ReactNode {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [decodeError, setDecodeError] = useState(false);
  const mediaType = block.mediaType ?? 'application/pdf';
  const isPdf = mediaType.toLowerCase() === 'application/pdf';

  useEffect(() => {
    if (!block.data) {
      setBlobUrl(null);
      setDecodeError(false);
      return;
    }
    const cleanBase64 = block.data.includes(';base64,')
      ? block.data.split(';base64,')[1]
      : block.data;
    const safeMediaType = isPdf ? 'application/pdf' : 'application/octet-stream';
    const url = base64ToBlobUrl(cleanBase64, safeMediaType);
    setBlobUrl(url);
    setDecodeError(url === null);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [block.data, isPdf]);

  if (blobUrl) {
    return (
      <div className="glass-well flex flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-xs">
        <FilePdfIcon aria-hidden="true" weight="bold" className="h-4 w-4 text-rose-300" />
        <span className="font-mono text-zinc-200">{block.name || mediaType}</span>
        {isPdf && (
          <a
            href={blobUrl}
            target="_blank"
            rel="noreferrer"
            className="glass-chip ml-auto inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] text-zinc-200 hover:text-zinc-50"
          >
            <ArrowSquareOutIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
            Preview
          </a>
        )}
        <a
          href={blobUrl}
          download={block.name || (isPdf ? 'document.pdf' : 'document.bin')}
          className={cx(
            'glass-chip inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-zinc-300 hover:text-zinc-50',
            !isPdf && 'ml-auto',
          )}
        >
          <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
          Download
        </a>
      </div>
    );
  }

  if (block.data && decodeError) {
    return (
      <div className="rounded-xl bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
        Unable to decode document attachment ({block.name || mediaType}): invalid base64 data.
      </div>
    );
  }

  if (block.blobRef) {
    return (
      <MediaBlobCard
        blobRef={{
          $m4trixBlob: block.blobRef,
          kind: 'media',
          mediaType,
          bytes: 0,
          sha256: '',
        }}
      />
    );
  }

  if (block.url) {
    return (
      <a
        href={block.url}
        target="_blank"
        rel="noreferrer"
        className="glass-chip inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs text-zinc-200 hover:text-zinc-50"
      >
        <FilePdfIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-rose-300" />
        {block.name || block.url}
      </a>
    );
  }

  return <div className="text-[11px] text-zinc-500">Document: {block.name || mediaType}</div>;
}

function JoinedToolCallCard({
  toolCall,
  result,
}: {
  toolCall: NeutralToolCall;
  result?: JoinedToolResult;
}): ReactNode {
  return (
    <div className="rounded-xl border border-sky-300/20 bg-[var(--surface-card)] p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-mono text-xs font-medium text-sky-200">
          <WrenchIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
          <span>{toolCall.name}</span>
          {toolCall.id && <span className="text-[10px] text-zinc-500">{toolCall.id}</span>}
        </div>
        {result && (
          <div className="flex items-center gap-1.5 text-[11px]">
            <span
              aria-hidden="true"
              className={cx('h-1.5 w-1.5 rounded-full', statusDotClass(result.status))}
            />
            <span className={statusTextClass(result.status)}>{result.status}</span>
            {result.latencyMs != null && (
              <span className="font-mono text-zinc-500 tabular-nums">
                · {formatLatency(result.latencyMs)}
              </span>
            )}
          </div>
        )}
      </div>

      <pre className="m-0 mt-1.5 max-h-36 overflow-auto rounded-lg border border-[var(--border-muted)] bg-[var(--surface-well)] p-2 font-mono text-[11px] text-zinc-300">
        {JSON.stringify(toolCall.args, null, 2)}
      </pre>

      {result && <JoinedToolResultBody result={result} />}
    </div>
  );
}

function JoinedToolResultView({ result }: { result: JoinedToolResult }): ReactNode {
  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-2.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-mono font-medium text-sky-200">{result.name}</span>
        <span className="flex items-center gap-1.5 text-[11px]">
          <span
            aria-hidden="true"
            className={cx('h-1.5 w-1.5 rounded-full', statusDotClass(result.status))}
          />
          <span className={statusTextClass(result.status)}>{result.status}</span>
          {result.latencyMs != null && (
            <span className="font-mono text-zinc-500 tabular-nums">
              · {formatLatency(result.latencyMs)}
            </span>
          )}
        </span>
      </div>
      <JoinedToolResultBody result={result} />
    </div>
  );
}

function JoinedToolResultBody({ result }: { result: JoinedToolResult }): ReactNode {
  if (result.error) {
    return (
      <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-rose-500/12 p-2 text-[11px] text-rose-200 ring-1 ring-rose-400/25">
        <WarningCircleIcon
          aria-hidden="true"
          weight="fill"
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400"
        />
        <div className="min-w-0 break-words">
          {result.error.type && <span className="font-semibold">{result.error.type}: </span>}
          {result.error.message}
        </div>
      </div>
    );
  }
  if (result.output === undefined) return null;
  return (
    <div className="mt-2">
      <div className="mb-1 text-[10px] font-medium tracking-wide text-zinc-500 uppercase">
        Tool result
      </div>
      <pre className="m-0 max-h-40 overflow-auto rounded-lg bg-emerald-500/[0.06] p-2 font-mono text-[11px] text-zinc-200 ring-1 ring-emerald-400/15">
        {typeof result.output === 'string' ? result.output : JSON.stringify(result.output, null, 2)}
      </pre>
    </div>
  );
}
