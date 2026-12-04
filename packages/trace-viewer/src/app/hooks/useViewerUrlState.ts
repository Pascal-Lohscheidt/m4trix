import { useCallback, useEffect, useRef, useState } from 'react';
import {
  parseViewerUrlState,
  type RunTreeView,
  serializeViewerUrlState,
  type ViewerMode,
  type ViewerUrlState,
} from '../lib/url-state';

/**
 * Workspace mode / trace / run / view selection backed by the query string. Switching modes or
 * picking a trace pushes a history entry (so Back/Forward works across Traces ↔ Review ↔ Dataset
 * and between traces); run and view changes replace the current entry.
 */
export function useViewerUrlState() {
  const [state, setState] = useState<ViewerUrlState>(() =>
    parseViewerUrlState(window.location.search),
  );
  const lastTraceId = useRef(state.traceId);
  const lastMode = useRef(state.mode);

  useEffect(() => {
    const onPopState = () => setState(parseViewerUrlState(window.location.search));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const shouldPush = state.traceId !== lastTraceId.current || state.mode !== lastMode.current;
    lastTraceId.current = state.traceId;
    lastMode.current = state.mode;
    const search = serializeViewerUrlState(state, window.location.search);
    if (search === window.location.search) return;
    const url = `${window.location.pathname}${search}${window.location.hash}`;
    if (shouldPush) window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
  }, [state]);

  const setMode = useCallback((mode: ViewerMode) => {
    setState((prev) => (prev.mode === mode ? prev : { ...prev, mode }));
  }, []);

  const selectTrace = useCallback((traceId: string | null) => {
    setState((prev) => (prev.traceId === traceId ? prev : { ...prev, traceId, runId: null }));
  }, []);

  const selectRun = useCallback((runId: string | null) => {
    setState((prev) => (prev.runId === runId ? prev : { ...prev, runId }));
  }, []);

  const setView = useCallback((view: RunTreeView) => {
    setState((prev) => (prev.view === view ? prev : { ...prev, view }));
  }, []);

  const openTraceInTraces = useCallback((traceId: string, runId?: string | null) => {
    const nextRunId = runId ?? null;
    setState((prev) =>
      prev.mode === 'traces' && prev.traceId === traceId && prev.runId === nextRunId
        ? prev
        : { ...prev, mode: 'traces', traceId, runId: nextRunId },
    );
  }, []);

  return { ...state, setMode, selectTrace, selectRun, setView, openTraceInTraces };
}
