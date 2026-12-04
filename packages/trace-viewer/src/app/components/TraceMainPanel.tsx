import { ChartBarHorizontalIcon, TreeViewIcon } from '@phosphor-icons/react';
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { coverageForTree } from '../lib/payload-mapper/coverage';
import { applyRunTreeDisplayFilter } from '../lib/run-tree-display-filter';
import { collectPayloadRefsFromTree, isFullTracePayloadsLoaded } from '../lib/trace-profiles';
import type { RunTreeView } from '../lib/url-state';
import { cx, findRun } from '../lib/viewer';
import { computeTraceTimeline, timelineTicks } from '../lib/waterfall';
import { useFilterGroups } from '../state/filter-groups-context';
import { useViewerSettings } from '../state/viewer-settings-context';
import type { TagGroupDefinition, TraceTree } from '../types';
import { FilterGroupBar } from './FilterGroupBar';
import { RunDetail } from './RunDetail';
import { RunTree } from './RunTree';
import type { LayoutFocus } from './Toolbar';
import { TraceHeader } from './TraceHeader';
import { GlassCard } from './ui/GlassCard';
import { Segmented } from './ui/Segmented';
import { WaterfallAxis } from './WaterfallAxis';

const MIN_SPLIT_PCT = 28;
const MAX_SPLIT_PCT = 72;
const DEFAULT_SPLIT_PCT = 55;
const FOCUS_RUN_TREE_PCT = 62;
const FOCUS_DETAIL_PCT = 36;
const SPLIT_STORAGE_KEY = 'm4trix:trace-viewer:split-pct';

function clampSplit(pct: number): number {
  return Math.min(MAX_SPLIT_PCT, Math.max(MIN_SPLIT_PCT, pct));
}

function loadSavedSplitPct(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
    if (raw) {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed)) return clampSplit(parsed);
    }
  } catch {
    // Ignore storage access errors.
  }
  return DEFAULT_SPLIT_PCT;
}

function persistSplitPct(pct: number): void {
  try {
    window.localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(pct * 10) / 10));
  } catch {
    // Ignore storage write errors.
  }
}

export type TraceMainPanelProps = {
  tree: TraceTree;
  treeErr: string | null;
  runId: string | null;
  setRunId: (id: string | null) => void;
  view: RunTreeView;
  onViewChange: (view: RunTreeView) => void;
  layoutFocus: LayoutFocus;
  layoutFocusSeq?: number;
  onLayoutFocusSync?: (focus: LayoutFocus) => void;
  payloadCache: Record<string, unknown>;
  payloadLoading: string | null;
  tracePayloadBatchLoading: boolean;
  loadPayload: (ref: string) => void | Promise<void>;
  loadManyPayloads: (refs: string[]) => void | Promise<void>;
  tagGroups: readonly TagGroupDefinition[];
  onTraceUpdated: () => void | Promise<void>;
};

export function TraceMainPanel({
  tree,
  treeErr,
  runId,
  setRunId,
  view,
  onViewChange,
  layoutFocus,
  layoutFocusSeq = 0,
  onLayoutFocusSync,
  payloadCache,
  payloadLoading,
  tracePayloadBatchLoading,
  loadPayload,
  loadManyPayloads,
  tagGroups,
  onTraceUpdated,
}: TraceMainPanelProps): ReactNode {
  const { filterGroups } = useFilterGroups();
  const { activeProfile: selectedProfile, autoLoad } = useViewerSettings();

  const splitContainerRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const liveSplitPctRef = useRef<number>(loadSavedSplitPct());
  const [splitPct, setSplitPct] = useState<number>(() => liveSplitPctRef.current);
  const [isDragging, setIsDragging] = useState(false);

  const commitSplitPct = useCallback(
    (next: number) => {
      const clamped = clampSplit(next);
      liveSplitPctRef.current = clamped;
      setSplitPct(clamped);
      persistSplitPct(clamped);
      onLayoutFocusSync?.(clamped >= 50 ? 'run-tree' : 'detail');
    },
    [onLayoutFocusSync],
  );

  // Synchronize split ratio when user clicks the Toolbar layout focus quick-toggle.
  useEffect(() => {
    if (layoutFocusSeq === 0) return;
    const target = layoutFocus === 'run-tree' ? FOCUS_RUN_TREE_PCT : FOCUS_DETAIL_PCT;
    liveSplitPctRef.current = target;
    setSplitPct(target);
    persistSplitPct(target);
  }, [layoutFocus, layoutFocusSeq]);

  const handleDividerPointerDown = useCallback((event: ReactPointerEvent<HTMLHRElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    draggingRef.current = true;
    setIsDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const handleDividerPointerMove = useCallback((event: ReactPointerEvent<HTMLHRElement>) => {
    if (!draggingRef.current) return;
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const nextPct = clampSplit(((event.clientX - rect.left) / rect.width) * 100);
    liveSplitPctRef.current = nextPct;
    // Write directly to CSS variable for 60fps resizing without React re-renders during drag.
    container.style.setProperty('--split-pct', `${nextPct}%`);
    event.currentTarget.setAttribute('aria-valuenow', String(Math.round(nextPct)));
  }, []);

  const finishDividerDrag = useCallback(
    (event: ReactPointerEvent<HTMLHRElement>) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setIsDragging(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      commitSplitPct(liveSplitPctRef.current);
    },
    [commitSplitPct],
  );

  const handleDividerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLHRElement>) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        commitSplitPct(splitPct - 3);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        commitSplitPct(splitPct + 3);
      } else if (event.key === 'Home') {
        event.preventDefault();
        commitSplitPct(MIN_SPLIT_PCT);
      } else if (event.key === 'End') {
        event.preventDefault();
        commitSplitPct(MAX_SPLIT_PCT);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        commitSplitPct(DEFAULT_SPLIT_PCT);
      }
    },
    [commitSplitPct, splitPct],
  );

  const selectedRun = useMemo(() => {
    if (!tree || !runId) return null;
    return findRun(tree.root, runId);
  }, [tree, runId]);

  const runTreeDisplay = useMemo(
    () => applyRunTreeDisplayFilter(tree.root, filterGroups),
    [tree.root, filterGroups],
  );

  useEffect(() => {
    if (!autoLoad || !selectedRun) return;
    const refs = [selectedRun.inputRef, selectedRun.outputRef].filter((ref): ref is string =>
      Boolean(ref),
    );
    const missingRef = refs.find((ref) => payloadCache[ref] === undefined);
    if (!missingRef || payloadLoading === missingRef) return;
    void loadPayload(missingRef);
  }, [autoLoad, loadPayload, payloadCache, payloadLoading, selectedRun]);

  // Axis covers the whole trace, so hiding plumbing never rescales the bars.
  const waterfall = useMemo(() => {
    const timeline = computeTraceTimeline(tree.root);
    if (!timeline) return null;
    const ticks = timelineTicks(timeline.spanMs);
    const gridStepPct =
      ticks.length > 1 && timeline.spanMs > 0 ? (ticks[1] / timeline.spanMs) * 100 : 25;
    return { timeline, ticks, gridStepPct };
  }, [tree.root]);
  const showWaterfall = view === 'waterfall' && waterfall != null;

  const missingTracePayloadRefs = useMemo(() => {
    return collectPayloadRefsFromTree(tree.root).filter((ref) => payloadCache[ref] === undefined);
  }, [tree.root, payloadCache]);

  const fullTracePayloadsLoaded = useMemo(
    () => isFullTracePayloadsLoaded(tree.root, payloadCache),
    [tree.root, payloadCache],
  );

  const aggregateContext = useMemo(
    () => ({
      trace: tree.trace,
      root: tree.root,
      payloadCache,
      fullTracePayloadsLoaded,
    }),
    [tree.trace, tree.root, payloadCache, fullTracePayloadsLoaded],
  );

  const aggregates = useMemo(() => {
    return selectedProfile.buildAggregates(aggregateContext);
  }, [aggregateContext, selectedProfile]);

  const customCoverage = useMemo(() => {
    const custom = selectedProfile.custom;
    if (!custom) return null;
    return {
      profileId: custom.profileId,
      report: coverageForTree(custom.mapping, tree.root, payloadCache),
    };
  }, [selectedProfile, tree.root, payloadCache]);

  const subtreeRollups = useMemo(
    () => selectedProfile.buildSubtreeRollups?.(tree.root, payloadCache) ?? null,
    [selectedProfile, tree.root, payloadCache],
  );

  useEffect(() => {
    if (!autoLoad || !tree) return;
    if (!selectedProfile.requiresFullPayloads) return;
    const missing = collectPayloadRefsFromTree(tree.root).filter(
      (ref) => payloadCache[ref] === undefined,
    );
    if (missing.length === 0) return;
    void loadManyPayloads(missing);
  }, [autoLoad, loadManyPayloads, payloadCache, tree, selectedProfile.requiresFullPayloads]);

  const handleLoadTracePayloads = useCallback(() => {
    void loadManyPayloads(missingTracePayloadRefs);
  }, [loadManyPayloads, missingTracePayloadRefs]);

  const runTreeCard = (
    <GlassCard
      key="tree"
      title="Runs"
      className="min-h-0 flex-1 border-b border-[var(--border-subtle)] lg:w-[var(--split-pct)] lg:flex-none lg:shrink-0 lg:border-b-0"
      actions={
        <Segmented<RunTreeView>
          legend="Run view"
          value={view}
          onChange={onViewChange}
          items={[
            {
              key: 'waterfall',
              title: 'Tree with a time bar per run',
              label: (
                <>
                  <ChartBarHorizontalIcon
                    aria-hidden="true"
                    weight="bold"
                    className="h-3.5 w-3.5"
                  />
                  Waterfall
                </>
              ),
            },
            {
              key: 'tree',
              title: 'Tree only, full run names',
              label: (
                <>
                  <TreeViewIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                  Tree
                </>
              ),
            },
          ]}
        />
      }
    >
      <FilterGroupBar />
      {treeErr && <div className="mb-2 text-xs text-rose-300">{treeErr}</div>}
      <div
        className="@container"
        style={
          waterfall
            ? ({ '--waterfall-grid-step': `${waterfall.gridStepPct}%` } as CSSProperties)
            : undefined
        }
      >
        {showWaterfall && <WaterfallAxis timeline={waterfall.timeline} ticks={waterfall.ticks} />}
        {runTreeDisplay.root ? (
          <RunTree
            node={runTreeDisplay.root}
            selectedId={runId}
            onSelect={setRunId}
            depthByRunId={runTreeDisplay.depthByRunId}
            hideBypassRunIds={runTreeDisplay.hideBypassRunIds}
            subtreeRollupsByRunId={subtreeRollups ?? undefined}
            subtreeRollupsComplete={fullTracePayloadsLoaded}
            timeline={showWaterfall ? waterfall.timeline : null}
          />
        ) : (
          <div className="text-xs text-zinc-500">
            No runs visible with the current hide filters.
          </div>
        )}
      </div>
    </GlassCard>
  );

  const runDetailCard = (
    <RunDetail
      key="detail"
      traceId={tree.trace.traceId}
      traceAnnotation={tree.trace.annotation}
      run={selectedRun}
      payloadCache={payloadCache}
      payloadLoading={payloadLoading}
      onLoadPayload={loadPayload}
      tagGroups={tagGroups}
      onRunUpdated={onTraceUpdated}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <TraceHeader
        trace={tree.trace}
        aggregates={aggregates}
        missingTracePayloadCount={missingTracePayloadRefs.length}
        tracePayloadBatchLoading={tracePayloadBatchLoading}
        onLoadTracePayloads={handleLoadTracePayloads}
        showTracePayloadControls={selectedProfile.requiresFullPayloads}
        customCoverage={customCoverage}
        tagGroups={tagGroups}
        onTraceUpdated={onTraceUpdated}
      />
      <div
        ref={splitContainerRef}
        className={cx(
          'flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row',
          isDragging && 'select-none',
        )}
        style={{ '--split-pct': `${splitPct}%` } as CSSProperties}
      >
        {runTreeCard}
        {/* Draggable vertical split divider (desktop) */}
        <hr
          aria-orientation="vertical"
          aria-label="Resize runs and detail panes"
          aria-valuemin={MIN_SPLIT_PCT}
          aria-valuemax={MAX_SPLIT_PCT}
          aria-valuenow={Math.round(splitPct)}
          tabIndex={0}
          title="Drag to resize panes · double-click to reset"
          onPointerDown={handleDividerPointerDown}
          onPointerMove={handleDividerPointerMove}
          onPointerUp={finishDividerDrag}
          onPointerCancel={finishDividerDrag}
          onDoubleClick={() => commitSplitPct(DEFAULT_SPLIT_PCT)}
          onKeyDown={handleDividerKeyDown}
          className={cx(
            'relative z-10 m-0 -mx-[3px] hidden h-auto w-[7px] shrink-0 cursor-col-resize border-0 focus:outline-none lg:block',
            isDragging
              ? 'bg-[linear-gradient(to_right,transparent_2.5px,#6366f1_2.5px,#6366f1_4.5px,transparent_4.5px)]'
              : 'bg-[linear-gradient(to_right,transparent_3px,var(--border-subtle)_3px,var(--border-subtle)_4px,transparent_4px)] hover:bg-[linear-gradient(to_right,transparent_2.5px,rgb(99_102_241_/_0.75)_2.5px,rgb(99_102_241_/_0.75)_4.5px,transparent_4.5px)] focus-visible:bg-[linear-gradient(to_right,transparent_2.5px,#6366f1_2.5px,#6366f1_4.5px,transparent_4.5px)]',
          )}
        />
        {runDetailCard}
      </div>
    </div>
  );
}
