import { TreeStructureIcon } from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { DatasetModal } from './components/DatasetModal';
import { MapperDialog } from './components/mapper/MapperDialog';
import { ReviewModeModal } from './components/ReviewModeModal';
import { SettingsModal } from './components/SettingsModal';
import { type LayoutFocus, Toolbar } from './components/Toolbar';
import { TraceMainPanel } from './components/TraceMainPanel';
import { TraceSidebar } from './components/TraceSidebar';
import { usePayloadCache } from './hooks/usePayloadCache';
import { useProjectTagGroups } from './hooks/useProjectTagGroups';
import { useSelectedTraceTree } from './hooks/useSelectedTraceTree';
import { useTraceList } from './hooks/useTraceList';
import { useViewerUrlState } from './hooks/useViewerUrlState';
import { cx, findRun } from './lib/viewer';
import {
  MapperDialogContextProvider,
  type MapperDialogRequest,
} from './state/mapper-dialog-context';
import { useViewerSettings } from './state/viewer-settings-context';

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

  const { traceId, runId, view, selectTrace, selectRun, setView } = useViewerUrlState();
  const { tree, treeErr, refresh: refreshTree } = useSelectedTraceTree(traceId);
  // The tree hook clears synchronously in an effect, so guard against one stale render.
  const currentTree = tree && tree.trace.traceId === traceId ? tree : null;
  const payload = usePayloadCache(traceId);

  const [layoutFocus, setLayoutFocus] = useState<LayoutFocus>('run-tree');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [datasetOpen, setDatasetOpen] = useState(false);
  const [mapper, setMapper] = useState<{ key: number; request: MapperDialogRequest } | null>(null);
  const openMapper = useCallback((request: MapperDialogRequest) => {
    setSettingsOpen(false);
    setReviewOpen(false);
    setDatasetOpen(false);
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

  // Deselect only when the list filters exclude the trace. A linked trace that is not in the
  // list at all (older than the list window, or the list is still loading) stays selected.
  useEffect(() => {
    if (!traceId) return;
    if (!traces.some((trace) => trace.traceId === traceId)) return;
    if (filteredTraces.some((trace) => trace.traceId === traceId)) return;
    selectTrace(null);
  }, [traces, filteredTraces, traceId, selectTrace]);

  // Land on the root run when nothing (or a run from elsewhere) is selected.
  useEffect(() => {
    if (!currentTree) return;
    if (runId && findRun(currentTree.root, runId)) return;
    selectRun(currentTree.root.runId);
  }, [currentTree, runId, selectRun]);

  return (
    <MapperDialogContextProvider openMapper={openMapper}>
      <div className="aurora flex h-screen gap-3 overflow-hidden p-3 text-zinc-200">
        <TraceSidebar
          traces={filteredTraces}
          allTraceCount={traces.length}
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
        <main className="flex min-w-0 flex-1 flex-col gap-3 pr-1">
          <Toolbar
            query={filters.query}
            onQueryChange={(query) => setFilters({ ...filters, query })}
            layoutFocus={layoutFocus}
            onLayoutFocusChange={setLayoutFocus}
            onOpenReview={() => setReviewOpen(true)}
            onOpenDataset={() => setDatasetOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
          />
          {traceId && currentTree ? (
            <TraceMainPanel
              tree={currentTree}
              treeErr={treeErr}
              runId={runId}
              setRunId={selectRun}
              view={view}
              onViewChange={setView}
              layoutFocus={layoutFocus}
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
        <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
        <ReviewModeModal
          open={reviewOpen}
          onClose={() => setReviewOpen(false)}
          traces={filteredTraces}
          selectedTraceId={traceId}
          tagGroups={tagGroups}
          onDataChanged={handleDataUpdated}
        />
        <DatasetModal
          open={datasetOpen}
          onClose={() => setDatasetOpen(false)}
          traces={filteredTraces}
          filters={filters}
          selectedTraceId={traceId}
          projectId={activeProjectId}
          tagGroups={tagGroups}
          tagGroupsConfig={tagGroupsConfig}
          savingTagGroups={savingTagGroups}
          onSaveTagGroups={saveTagGroups}
        />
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
    <div className="flex min-h-0 flex-1 items-center justify-center pb-16">
      <div className="max-w-sm text-center">
        <div className="glass mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl text-violet-300">
          <TreeStructureIcon aria-hidden="true" weight="duotone" className="h-7 w-7" />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          {message ? 'Could not load trace' : loading ? 'Loading trace…' : 'Pick a trace'}
        </h1>
        <p className={cx('mt-2 text-sm', message ? 'text-rose-300' : 'text-zinc-500')}>
          {message ?? 'Select a trace on the left to inspect its runs, metadata and payloads.'}
        </p>
      </div>
    </div>
  );
}
