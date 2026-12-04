import { TreeStructureIcon } from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { DatasetWorkspace } from './components/DatasetModal';
import { MapperDialog } from './components/mapper/MapperDialog';
import { NavRail } from './components/NavRail';
import { ReviewWorkspace } from './components/ReviewModeModal';
import { SettingsModal } from './components/SettingsModal';
import { type LayoutFocus, Toolbar } from './components/Toolbar';
import { TraceMainPanel } from './components/TraceMainPanel';
import { TraceSidebar } from './components/TraceSidebar';
import { usePayloadCache } from './hooks/usePayloadCache';
import { useProjectTagGroups } from './hooks/useProjectTagGroups';
import { useSelectedTraceTree } from './hooks/useSelectedTraceTree';
import { useTraceList } from './hooks/useTraceList';
import { useViewerUrlState } from './hooks/useViewerUrlState';
import { BUILTIN_PII_GROUP_NAME, effectiveAnnotationLabel } from './lib/curation';
import { cx, findRun } from './lib/viewer';
import {
  MapperDialogContextProvider,
  type MapperDialogRequest,
} from './state/mapper-dialog-context';
import { useViewerSettings } from './state/viewer-settings-context';

const SIDEBAR_STORAGE_KEY = 'm4trix:trace-viewer:sidebar-open';

function loadSidebarOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return true;
}

export function TraceViewerPage(): ReactNode {
  const { settings } = useViewerSettings();
  const [activeProjectId, setActiveProjectId] = useState<string | undefined>(undefined);
  const {
    config: tagGroupsConfig,
    groups: tagGroups,
    saving: savingTagGroups,
    saveGroups: saveTagGroups,
  } = useProjectTagGroups(activeProjectId);

  const {
    traces,
    hasMoreTraces,
    skippedIncompatibleCount,
    listErr,
    filters,
    setFilters,
    fetchTraces,
    filteredTraces,
    envOptions,
    statusOptions,
    projectOptions,
  } = useTraceList(settings.autoUpdatePreset, tagGroups);

  const {
    mode,
    traceId,
    runId,
    view,
    setMode,
    selectTrace,
    selectRun,
    setView,
    openTraceInTraces,
  } = useViewerUrlState();
  const { tree, treeErr, refresh: refreshTree } = useSelectedTraceTree(traceId);
  // The tree hook clears synchronously in an effect, so guard against one stale render.
  const currentTree = tree && tree.trace.traceId === traceId ? tree : null;
  const payload = usePayloadCache(traceId);

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => loadSidebarOpen());
  const [layoutFocus, setLayoutFocus] = useState<LayoutFocus>('run-tree');
  const [layoutFocusSeq, setLayoutFocusSeq] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mapper, setMapper] = useState<{ key: number; request: MapperDialogRequest } | null>(null);

  const unreviewedCount = useMemo(
    () =>
      traces.filter(
        (trace) =>
          effectiveAnnotationLabel(trace.annotation, BUILTIN_PII_GROUP_NAME, tagGroups) ===
          'unreviewed',
      ).length,
    [tagGroups, traces],
  );

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage write errors.
      }
      return next;
    });
  }, []);

  const handleLayoutFocusButton = useCallback((focus: LayoutFocus) => {
    setLayoutFocus(focus);
    setLayoutFocusSeq((n) => n + 1);
  }, []);

  const openMapper = useCallback((request: MapperDialogRequest) => {
    setSettingsOpen(false);
    setMapper((prev) => ({ key: (prev?.key ?? 0) + 1, request }));
  }, []);

  // Track the active project scope for tag groups (selected trace project or project filter).
  const derivedProjectId = currentTree?.trace.projectId || filters.projectId || undefined;
  useEffect(() => {
    setActiveProjectId(derivedProjectId);
  }, [derivedProjectId]);

  const handleDataUpdated = useCallback(async () => {
    await Promise.all([fetchTraces(), refreshTree()]);
  }, [fetchTraces, refreshTree]);

  // Deselect only when in Traces mode and the list filters exclude the trace. A linked trace
  // that is not in the list at all (older than the list window, or still loading) stays selected.
  useEffect(() => {
    if (mode !== 'traces') return;
    if (!traceId) return;
    if (!traces.some((trace) => trace.traceId === traceId)) return;
    if (filteredTraces.some((trace) => trace.traceId === traceId)) return;
    selectTrace(null);
  }, [mode, traces, filteredTraces, traceId, selectTrace]);

  // Land on the root run when nothing (or a run from elsewhere) is selected.
  useEffect(() => {
    if (!currentTree) return;
    if (runId && findRun(currentTree.root, runId)) return;
    selectRun(currentTree.root.runId);
  }, [currentTree, runId, selectRun]);

  return (
    <MapperDialogContextProvider openMapper={openMapper}>
      <div className="aurora flex h-dvh min-h-[100dvh] overflow-hidden bg-[var(--surface-canvas)] text-zinc-200">
        <NavRail
          mode={mode}
          onModeChange={setMode}
          unreviewedCount={unreviewedCount}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <Toolbar
            mode={mode}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={toggleSidebar}
            query={filters.query}
            onQueryChange={(query) => setFilters({ ...filters, query })}
            layoutFocus={layoutFocus}
            onLayoutFocusChange={handleLayoutFocusButton}
            activeProjectId={activeProjectId}
            filteredTraceCount={filteredTraces.length}
          />
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {mode === 'traces' && (
              <>
                {sidebarOpen && (
                  <TraceSidebar
                    traces={filteredTraces}
                    allTraceCount={traces.length}
                    hasMoreTraces={hasMoreTraces}
                    skippedIncompatibleCount={skippedIncompatibleCount}
                    selectedTraceId={traceId}
                    filters={filters}
                    envOptions={envOptions}
                    statusOptions={statusOptions}
                    projectOptions={projectOptions}
                    tagGroups={tagGroups}
                    listErr={listErr}
                    onFiltersChange={setFilters}
                    onSelectTrace={selectTrace}
                    onTracesUpdated={handleDataUpdated}
                  />
                )}
                <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface-canvas)]">
                  {traceId && currentTree ? (
                    <TraceMainPanel
                      tree={currentTree}
                      treeErr={treeErr}
                      runId={runId}
                      setRunId={selectRun}
                      view={view}
                      onViewChange={setView}
                      layoutFocus={layoutFocus}
                      layoutFocusSeq={layoutFocusSeq}
                      onLayoutFocusSync={setLayoutFocus}
                      payloadCache={payload.payloadCache}
                      payloadLoading={payload.payloadLoading}
                      tracePayloadBatchLoading={payload.tracePayloadBatchLoading}
                      loadPayload={payload.loadPayload}
                      loadManyPayloads={payload.loadManyPayloads}
                      tagGroups={tagGroups}
                      onTraceUpdated={handleDataUpdated}
                    />
                  ) : (
                    <EmptyState message={treeErr} loading={Boolean(traceId) && !treeErr} />
                  )}
                </main>
              </>
            )}

            {mode === 'review' && (
              <ReviewWorkspace
                traces={filteredTraces}
                selectedTraceId={traceId}
                tagGroups={tagGroups}
                shortcutsActive={!settingsOpen && !mapper}
                onOpenInTraces={openTraceInTraces}
                onDataChanged={handleDataUpdated}
              />
            )}

            {mode === 'dataset' && (
              <DatasetWorkspace
                traces={filteredTraces}
                filters={filters}
                selectedTraceId={traceId}
                projectId={activeProjectId}
                tagGroups={tagGroups}
                tagGroupsConfig={tagGroupsConfig}
                savingTagGroups={savingTagGroups}
                onSaveTagGroups={saveTagGroups}
                onOpenReview={() => setMode('review')}
                onOpenInTraces={openTraceInTraces}
              />
            )}
          </div>
        </div>
        <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
        {mapper && (
          <MapperDialog
            key={mapper.key}
            request={mapper.request}
            onClose={() => setMapper(null)}
            traces={filteredTraces}
            currentTraceId={traceId}
            currentTree={currentTree}
            payloadCache={payload.payloadCache}
          />
        )}
      </div>
    </MapperDialogContextProvider>
  );
}

function EmptyState({ message, loading }: { message: string | null; loading: boolean }): ReactNode {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="max-w-sm text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] text-indigo-400">
          <TreeStructureIcon aria-hidden="true" weight="duotone" className="h-6 w-6" />
        </div>
        <h1 className="text-base font-semibold tracking-tight text-zinc-100">
          {message ? 'Could not load trace' : loading ? 'Loading trace…' : 'Select a trace'}
        </h1>
        <p className={cx('mt-1.5 text-xs', message ? 'text-rose-300' : 'text-zinc-500')}>
          {message ?? 'Choose a trace from the sidebar to inspect its runs, metadata and payloads.'}
        </p>
      </div>
    </div>
  );
}
