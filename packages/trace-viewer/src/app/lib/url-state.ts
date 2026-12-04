export type RunTreeView = 'waterfall' | 'tree';

export const DEFAULT_RUN_TREE_VIEW: RunTreeView = 'waterfall';

export type ViewerMode = 'traces' | 'review' | 'dataset';

export const DEFAULT_VIEWER_MODE: ViewerMode = 'traces';

/** Viewer selection mirrored in the query string so reloads and shared links land on the same run. */
export type ViewerUrlState = {
  mode: ViewerMode;
  traceId: string | null;
  runId: string | null;
  view: RunTreeView;
};

function parseViewerMode(raw: string | null): ViewerMode {
  if (raw === 'review' || raw === 'dataset') return raw;
  return DEFAULT_VIEWER_MODE;
}

export function parseViewerUrlState(search: string): ViewerUrlState {
  const params = new URLSearchParams(search);
  const traceId = params.get('trace') || null;
  return {
    mode: parseViewerMode(params.get('mode')),
    traceId,
    // A run only means something inside its trace.
    runId: traceId ? params.get('run') || null : null,
    view: params.get('view') === 'tree' ? 'tree' : DEFAULT_RUN_TREE_VIEW,
  };
}

/**
 * Writes the viewer keys into `search`, keeping unrelated params. Returns `''` or a string that
 * starts with `?`, so it can be compared with `location.search` directly.
 */
export function serializeViewerUrlState(
  state: Omit<ViewerUrlState, 'mode'> & { mode?: ViewerMode },
  search = '',
): string {
  const params = new URLSearchParams(search);
  // Re-append in a fixed order so the URL reads trace → run → view → mode however it was reached.
  for (const key of ['trace', 'run', 'view', 'mode']) params.delete(key);
  const append = (key: string, value: string | null) => {
    if (value) params.append(key, value);
  };
  const mode = state.mode ?? DEFAULT_VIEWER_MODE;
  append('trace', state.traceId);
  append('run', state.traceId ? state.runId : null);
  append('view', state.view === DEFAULT_RUN_TREE_VIEW ? null : state.view);
  append('mode', mode === DEFAULT_VIEWER_MODE ? null : mode);
  const query = params.toString();
  return query ? `?${query}` : '';
}
