import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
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
  ListChecksIcon,
  RobotIcon,
  UserIcon,
  WarningCircleIcon,
  WarningIcon,
  WrenchIcon,
  XIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { client } from '../api/client';
import {
  BUILTIN_PII_GROUP_NAME,
  base64ToBlobUrl,
  effectiveRunAnnotationLabels,
  isModelCallRun,
  normalizeTagGroups,
  readAnnotationCorrection,
} from '../lib/curation';
import { cx, formatLatency, statusDotClass, statusTextClass } from '../lib/viewer';
import type { ModelCall, RunNode, TagGroupDefinition, TraceAnnotation, TraceRow } from '../types';
import { CorrectionEditor } from './CorrectionEditor';
import { LabelBar } from './LabelBar';
import { MediaBlobCard } from './PayloadSection';
import { Segmented } from './ui/Segmented';

type ReviewModeModalProps = {
  open: boolean;
  onClose: () => void;
  traces: readonly TraceRow[];
  selectedTraceId: string | null;
  tagGroups: readonly TagGroupDefinition[];
  onDataChanged: () => void | Promise<void>;
};

type QueueItem = {
  traceId: string;
  traceName: string;
  traceAnnotation?: TraceAnnotation;
  run: RunNode;
};

type ReviewFilterMode = 'unreviewed' | 'all';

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

export function ReviewModeModal({
  open,
  onClose,
  traces,
  selectedTraceId,
  tagGroups,
  onDataChanged,
}: ReviewModeModalProps): ReactNode {
  const groups = useMemo(() => normalizeTagGroups(tagGroups), [tagGroups]);
  const [targetGroup, setTargetGroup] = useState<string>(BUILTIN_PII_GROUP_NAME);
  const [filterMode, setFilterMode] = useState<ReviewFilterMode>('unreviewed');

  const [allItems, setAllItems] = useState<QueueItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanErr, setScanErr] = useState<string | null>(null);

  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [modelCall, setModelCall] = useState<ModelCall | null>(null);
  const [loadingCall, setLoadingCall] = useState(false);
  const [callErr, setCallErr] = useState<string | null>(null);

  // Scan loaded traces for model-call runs whenever the modal opens.
  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    setScanning(true);
    setScanErr(null);

    // Order traces so the currently selected trace is scanned first.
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
  }, [open, selectedTraceId, traces]);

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

  // Build visible queue: in 'unreviewed' mode, keep the currently viewed item visible even if
  // the user just labeled it so they can also set secondary labels before advancing.
  const visibleItems = useMemo(() => {
    if (filterMode === 'all') return allItems;
    const unreviewedKeys = new Set(unreviewedItems.map(itemKey));
    if (activeKey && !unreviewedKeys.has(activeKey)) {
      const pinned = allItems.find((item) => itemKey(item) === activeKey);
      if (pinned) {
        const idx = allItems.indexOf(pinned);
        const before = unreviewedItems.filter((item) => allItems.indexOf(item) < idx);
        const after = unreviewedItems.filter((item) => allItems.indexOf(item) > idx);
        return [...before, pinned, ...after];
      }
    }
    return unreviewedItems;
  }, [activeKey, allItems, filterMode, unreviewedItems]);

  // Ensure an active item is selected when the queue loads or filter changes.
  useEffect(() => {
    if (!open) return;
    if (visibleItems.length === 0) {
      setActiveKey(null);
      return;
    }
    if (!activeKey || !visibleItems.some((item) => itemKey(item) === activeKey)) {
      setActiveKey(itemKey(visibleItems[0]));
    }
  }, [activeKey, open, visibleItems]);

  const activeIndex = useMemo(
    () => (activeKey ? visibleItems.findIndex((item) => itemKey(item) === activeKey) : -1),
    [activeKey, visibleItems],
  );
  const currentItem = activeIndex >= 0 ? visibleItems[activeIndex] : null;
  const currentIsUnreviewed = currentItem
    ? isRunUnreviewedForGroup(currentItem, targetGroup)
    : false;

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
    if (!open || !currentTraceId || !currentRunId) {
      setModelCall(null);
      setCallErr(null);
      return;
    }
    void fetchCurrentModelCall(currentTraceId, currentRunId);
  }, [currentRunId, currentTraceId, fetchCurrentModelCall, open]);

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

  // Keyboard navigation: n / ArrowRight -> next, p / ArrowLeft -> previous.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;

      if (event.key === 'n' || event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
      } else if (event.key === 'p' || event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrev();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goNext, goPrev, open]);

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
              ? { ...item, traceAnnotation: updatedTree.trace.annotation, run: fresh }
              : { ...item, traceAnnotation: updatedTree.trace.annotation };
          }),
        );
      }
      await fetchCurrentModelCall(traceId, run.runId);
      await onDataChanged();
    } catch {
      // Ignore refresh errors; mutation error is already shown by child components.
    }
  }, [currentItem, fetchCurrentModelCall, onDataChanged]);

  return (
    <Dialog open={open} onClose={onClose} className="relative z-[100]">
      <DialogBackdrop
        transition
        className="fixed inset-0 bg-[#07060f]/65 backdrop-blur-[8px] transition duration-150 ease-out data-closed:opacity-0"
      />
      <div className="fixed inset-0 flex w-screen items-center justify-center p-3 sm:p-5">
        <DialogPanel
          transition
          className="glass glass-strong flex h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-[28px] transition duration-150 ease-out data-closed:scale-95 data-closed:opacity-0"
        >
          {/* Modal header */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] px-6 py-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <ListChecksIcon
                  aria-hidden="true"
                  weight="bold"
                  className="h-5 w-5 text-violet-300"
                />
                <DialogTitle className="text-base font-semibold text-zinc-50">
                  Review mode
                </DialogTitle>
              </div>

              <label className="glass-well inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs">
                <span className="text-zinc-500">Group</span>
                <select
                  aria-label="Target review group"
                  value={targetGroup}
                  onChange={(event) => {
                    setTargetGroup(event.target.value);
                    setActiveKey(null);
                  }}
                  className="cursor-pointer bg-transparent font-mono text-xs text-violet-100 outline-none"
                >
                  {groups.map((group) => (
                    <option key={group.name} value={group.name}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </label>

              <Segmented<ReviewFilterMode>
                legend="Review queue filter"
                size="sm"
                value={filterMode}
                onChange={(mode) => {
                  setFilterMode(mode);
                  setActiveKey(null);
                }}
                items={[
                  { key: 'unreviewed', label: `Unreviewed (${unreviewedItems.length})` },
                  { key: 'all', label: `All calls (${allItems.length})` },
                ]}
              />
            </div>

            <div className="flex items-center gap-2">
              {visibleItems.length > 0 && activeIndex >= 0 && (
                <span className="font-mono text-xs text-zinc-400 tabular-nums">
                  {activeIndex + 1} / {visibleItems.length}
                </span>
              )}
              <button
                type="button"
                disabled={activeIndex <= 0}
                onClick={goPrev}
                title="Previous (p or ←)"
                className="glass-chip inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:text-violet-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowLeftIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Prev</span>
              </button>
              <button
                type="button"
                disabled={activeIndex < 0 || activeIndex >= visibleItems.length - 1}
                onClick={goNext}
                title="Next (n or →)"
                className="glass-chip inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:text-violet-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <span className="hidden sm:inline">Next</span>
                <ArrowRightIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
              </button>
              {unreviewedItems.length > 0 && (
                <button
                  type="button"
                  onClick={jumpNextUnreviewed}
                  className="btn-primary rounded-full px-3.5 py-1.5 text-xs font-medium whitespace-nowrap"
                >
                  Next unreviewed
                </button>
              )}
              <button
                type="button"
                aria-label="Close review mode"
                onClick={onClose}
                className="inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100"
              >
                <XIcon aria-hidden="true" weight="bold" className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Modal body */}
          <div className="min-h-0 flex-1 overflow-hidden">
            {scanning && allItems.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-sm text-zinc-400">
                <div className="h-2 w-48 animate-pulse rounded-full bg-violet-400/20" />
                <span>Scanning {traces.length} traces for model calls…</span>
              </div>
            ) : scanErr ? (
              <div className="p-6">
                <div className="rounded-2xl bg-rose-500/10 p-4 text-sm text-rose-300 ring-1 ring-rose-400/20">
                  {scanErr}
                </div>
              </div>
            ) : !currentItem ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
                <CheckCircleIcon
                  aria-hidden="true"
                  weight="duotone"
                  className="h-12 w-12 text-emerald-400/80"
                />
                <div className="text-base font-semibold text-zinc-100">
                  {allItems.length === 0
                    ? 'No model calls found in filtered traces'
                    : `All model calls reviewed in "${targetGroup}"`}
                </div>
                <p className="max-w-sm text-xs text-zinc-500">
                  {allItems.length === 0
                    ? 'Adjust sidebar filters or record llm / chat_model runs to review them here.'
                    : 'Switch to "All calls" or pick another tag group above to continue curating.'}
                </p>
              </div>
            ) : (
              <div className="grid h-full min-h-0 grid-cols-1 divide-y divide-white/[0.06] lg:grid-cols-[1.35fr_0.85fr] lg:divide-x lg:divide-y-0">
                {/* Left: ModelCall readable conversation */}
                <div className="min-h-0 overflow-y-auto p-5">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold text-zinc-50">
                          {currentItem.traceName}
                        </span>
                        <span className="text-zinc-600">/</span>
                        <span className="truncate text-sm text-zinc-300">
                          {currentItem.run.name}
                        </span>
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
                    {!currentIsUnreviewed && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-200 ring-1 ring-emerald-300/25">
                        <CheckCircleIcon aria-hidden="true" weight="fill" className="h-3 w-3" />
                        Reviewed · press n for next
                      </span>
                    )}
                  </div>

                  {loadingCall && (
                    <div className="space-y-3">
                      <div className="h-20 animate-pulse rounded-2xl bg-white/[0.04]" />
                      <div className="h-32 animate-pulse rounded-2xl bg-white/[0.04]" />
                      <div className="h-28 animate-pulse rounded-2xl bg-white/[0.04]" />
                    </div>
                  )}

                  {callErr && (
                    <div className="rounded-2xl bg-rose-500/10 p-3 text-xs text-rose-300 ring-1 ring-rose-400/20">
                      {callErr}
                    </div>
                  )}

                  {!loadingCall && modelCall && <ModelCallConversation call={modelCall} />}
                </div>

                {/* Right: LabelBar + CorrectionEditor */}
                <div className="min-h-0 space-y-4 overflow-y-auto p-5">
                  <LabelBar
                    traceId={currentItem.traceId}
                    runId={currentItem.run.runId}
                    annotation={currentItem.run.annotation}
                    inheritedAnnotation={currentItem.traceAnnotation}
                    tagGroups={groups}
                    shortcutsEnabled
                    shortcutGroup={targetGroup}
                    onUpdated={handleRunUpdated}
                  />

                  <div className="flex flex-wrap items-center gap-2 px-1 text-[11px] text-zinc-500">
                    <span>Shortcuts:</span>
                    <kbd className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                      1–4
                    </kbd>
                    <span>label</span>
                    <kbd className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                      n / →
                    </kbd>
                    <span>next</span>
                    <kbd className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                      p / ←
                    </kbd>
                    <span>prev</span>
                  </div>

                  <CorrectionEditor
                    key={`${currentItem.traceId}::${currentItem.run.runId}`}
                    traceId={currentItem.traceId}
                    runId={currentItem.run.runId}
                    modelCall={modelCall}
                    existingCorrection={readAnnotationCorrection(currentItem.run.annotation)}
                    onSaved={handleRunUpdated}
                    defaultOpen
                  />
                </div>
              </div>
            )}
          </div>
        </DialogPanel>
      </div>
    </Dialog>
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
        <div className="flex items-start gap-2 rounded-2xl bg-amber-400/12 px-3.5 py-2.5 text-xs text-amber-200 ring-1 ring-amber-300/30 ring-inset">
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
        <div className="glass-well rounded-2xl p-3">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setSystemOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-200 hover:text-white"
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
              className="inline-flex items-center gap-1 rounded-full bg-white/[0.05] px-2 py-0.5 font-mono text-[10px] text-zinc-400"
            >
              <FingerprintIcon
                aria-hidden="true"
                weight="bold"
                className="h-3 w-3 text-violet-300"
              />
              {call.systemPromptHash.slice(0, 12)}
            </span>
          </div>
          {systemOpen && (
            <div className="mt-2 space-y-2 border-t border-white/[0.06] pt-2">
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
      <div className="rounded-2xl border border-violet-300/25 bg-violet-500/[0.08] p-3.5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-100">
            <RobotIcon aria-hidden="true" weight="fill" className="h-4 w-4 text-violet-300" />
            Assistant output
          </span>
          {call.output.stopReason && (
            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] text-zinc-400">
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
          <div className="mt-3 space-y-2 border-t border-white/[0.08] pt-3">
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
          <div className="mt-3 space-y-2 border-t border-white/[0.08] pt-3">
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
      ? 'border-white/[0.09] bg-white/[0.04]'
      : message.role === 'tool'
        ? 'border-sky-300/20 bg-sky-400/[0.06]'
        : 'border-white/[0.07] bg-black/25';

  return (
    <div className={cx('rounded-2xl border p-3', roleTone)}>
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-zinc-300">
        {message.role === 'user' && (
          <UserIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-zinc-300" />
        )}
        {message.role === 'assistant' && (
          <RobotIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-violet-300" />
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
              <pre className="m-0 mt-1.5 max-h-40 overflow-auto rounded-lg bg-black/35 p-2 font-mono text-[11px] text-zinc-300">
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
          <pre className="m-0 mt-1.5 max-h-40 overflow-auto rounded-lg bg-black/35 p-2 font-mono text-[11px] text-zinc-300">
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
              : 'border-white/[0.08] bg-black/30 text-zinc-300',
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
        <div className="block w-fit overflow-hidden rounded-xl border border-white/10 bg-black/40">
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
        className="block w-fit overflow-hidden rounded-xl border border-white/10 bg-black/40"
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
        className="block w-fit overflow-hidden rounded-xl border border-white/10 bg-black/40"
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
            className="glass-chip ml-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-zinc-200 hover:text-violet-100"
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
        className="glass-chip inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs text-zinc-200 hover:text-violet-100"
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
    <div className="rounded-xl border border-sky-300/20 bg-black/35 p-2.5">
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

      <pre className="m-0 mt-1.5 max-h-36 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[11px] text-zinc-300">
        {JSON.stringify(toolCall.args, null, 2)}
      </pre>

      {result && <JoinedToolResultBody result={result} />}
    </div>
  );
}

function JoinedToolResultView({ result }: { result: JoinedToolResult }): ReactNode {
  return (
    <div className="rounded-xl border border-white/[0.08] bg-black/35 p-2.5">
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
