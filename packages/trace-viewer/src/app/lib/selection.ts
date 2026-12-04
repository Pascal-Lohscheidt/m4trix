export type RangeIntent = 'select' | 'deselect';

export type SelectionState = {
  readonly selectedIds: ReadonlySet<string>;
  readonly anchorId: string | null;
  readonly focusId: string | null;
  /** Snapshot of `selectedIds` before the active Shift-range gesture began from `anchorId`. */
  readonly rangeBaseIds: ReadonlySet<string> | null;
  /** Last end row & intent of an active Shift-click range from `anchorId`. */
  readonly activeRange: { readonly endId: string; readonly intent: RangeIntent } | null;
};

function resolveAnchor(
  anchorId: string | null,
  fallbackAnchorId: string | null | undefined,
  defaultId: string,
  defaultIndex: number,
  visibleIds: readonly string[],
): { id: string; index: number } {
  if (anchorId !== null) {
    const idx = visibleIds.indexOf(anchorId);
    if (idx !== -1) return { id: anchorId, index: idx };
  }
  if (fallbackAnchorId !== null && fallbackAnchorId !== undefined) {
    const idx = visibleIds.indexOf(fallbackAnchorId);
    if (idx !== -1) return { id: fallbackAnchorId, index: idx };
  }
  return { id: defaultId, index: defaultIndex };
}

function filterVisibleSet(
  ids: ReadonlySet<string>,
  visibleSet: ReadonlySet<string>,
): { next: ReadonlySet<string>; changed: boolean } {
  let changed = false;
  for (const id of ids) {
    if (!visibleSet.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) return { next: ids, changed: false };
  const next = new Set<string>();
  for (const id of ids) {
    if (visibleSet.has(id)) next.add(id);
  }
  return { next, changed: true };
}

export function emptySelection(): SelectionState {
  return {
    selectedIds: new Set(),
    anchorId: null,
    focusId: null,
    rangeBaseIds: null,
    activeRange: null,
  };
}

export function toggleSingle(state: SelectionState, id: string): SelectionState {
  const nextSelected = new Set(state.selectedIds);
  if (nextSelected.has(id)) {
    nextSelected.delete(id);
  } else {
    nextSelected.add(id);
  }
  return {
    selectedIds: nextSelected,
    anchorId: id,
    focusId: id,
    rangeBaseIds: null,
    activeRange: null,
  };
}

export function setAnchorFocus(state: SelectionState, id: string): SelectionState {
  return {
    selectedIds: state.selectedIds,
    anchorId: id,
    focusId: id,
    rangeBaseIds: null,
    activeRange: null,
  };
}

export function shiftSelect(
  state: SelectionState,
  clickedId: string,
  visibleIds: readonly string[],
  fallbackAnchorId?: string | null,
): SelectionState {
  const clickedIdx = visibleIds.indexOf(clickedId);
  if (clickedIdx === -1) return state;

  const anchor = resolveAnchor(state.anchorId, fallbackAnchorId, clickedId, clickedIdx, visibleIds);

  const resizingRange =
    state.activeRange !== null &&
    state.anchorId === anchor.id &&
    clickedId !== state.activeRange.endId
      ? state.activeRange
      : null;

  const intent: RangeIntent =
    resizingRange !== null
      ? resizingRange.intent
      : state.selectedIds.has(clickedId)
        ? 'deselect'
        : 'select';

  const base: ReadonlySet<string> =
    resizingRange !== null ? (state.rangeBaseIds ?? new Set<string>()) : new Set(state.selectedIds);

  const nextSelected = new Set(base);
  const minIdx = Math.min(anchor.index, clickedIdx);
  const maxIdx = Math.max(anchor.index, clickedIdx);
  for (const id of visibleIds.slice(minIdx, maxIdx + 1)) {
    if (intent === 'select') {
      nextSelected.add(id);
    } else {
      nextSelected.delete(id);
    }
  }

  return {
    selectedIds: nextSelected,
    anchorId: anchor.id,
    focusId: clickedId,
    rangeBaseIds: base,
    activeRange: { endId: clickedId, intent },
  };
}

export function shiftMoveFocus(
  state: SelectionState,
  delta: -1 | 1,
  visibleIds: readonly string[],
  fallbackAnchorId?: string | null,
): SelectionState {
  const firstId = visibleIds[0];
  if (firstId === undefined) return state;

  const anchor = resolveAnchor(state.anchorId, fallbackAnchorId, firstId, 0, visibleIds);
  const focusIdx = state.focusId !== null ? visibleIds.indexOf(state.focusId) : -1;
  const currentIdx = focusIdx !== -1 ? focusIdx : anchor.index;
  const nextIdx = Math.max(0, Math.min(visibleIds.length - 1, currentIdx + delta));
  const nextFocusId = visibleIds[nextIdx];
  if (nextFocusId === undefined) return state;

  const base: ReadonlySet<string> =
    state.rangeBaseIds !== null &&
    state.anchorId === anchor.id &&
    state.activeRange?.intent !== 'deselect'
      ? state.rangeBaseIds
      : new Set(state.selectedIds);

  const nextSelected = new Set(base);
  const minIdx = Math.min(anchor.index, nextIdx);
  const maxIdx = Math.max(anchor.index, nextIdx);
  for (const id of visibleIds.slice(minIdx, maxIdx + 1)) {
    nextSelected.add(id);
  }

  return {
    selectedIds: nextSelected,
    anchorId: anchor.id,
    focusId: nextFocusId,
    rangeBaseIds: base,
    activeRange: { endId: nextFocusId, intent: 'select' },
  };
}

export function selectAllLoaded(
  state: SelectionState,
  visibleIds: readonly string[],
): SelectionState {
  const visibleSet = new Set(visibleIds);
  const firstId = visibleIds[0] ?? null;
  const anchorId =
    state.anchorId !== null && visibleSet.has(state.anchorId) ? state.anchorId : firstId;
  const focusId = state.focusId !== null && visibleSet.has(state.focusId) ? state.focusId : firstId;
  return {
    selectedIds: visibleSet,
    anchorId,
    focusId,
    rangeBaseIds: null,
    activeRange: null,
  };
}

export function clearSelection(): SelectionState {
  return emptySelection();
}

export function reconcileVisibleSelection(
  state: SelectionState,
  visibleIds: readonly string[],
): SelectionState {
  const visibleSet = new Set(visibleIds);
  const { next: nextSelected, changed: selectedChanged } = filterVisibleSet(
    state.selectedIds,
    visibleSet,
  );
  const nextAnchorId =
    state.anchorId !== null && visibleSet.has(state.anchorId) ? state.anchorId : null;
  const nextFocusId =
    state.focusId !== null && visibleSet.has(state.focusId) ? state.focusId : null;
  const nextActiveRange =
    state.activeRange !== null && nextAnchorId !== null && visibleSet.has(state.activeRange.endId)
      ? state.activeRange
      : null;

  let nextRangeBaseIds: ReadonlySet<string> | null = null;
  let rangeBaseChanged = state.rangeBaseIds !== null;
  if (state.rangeBaseIds !== null && nextAnchorId !== null) {
    const filtered = filterVisibleSet(state.rangeBaseIds, visibleSet);
    nextRangeBaseIds = filtered.next;
    rangeBaseChanged = filtered.changed;
  }

  if (
    !selectedChanged &&
    !rangeBaseChanged &&
    nextAnchorId === state.anchorId &&
    nextFocusId === state.focusId &&
    nextActiveRange === state.activeRange
  ) {
    return state;
  }

  return {
    selectedIds: nextSelected,
    anchorId: nextAnchorId,
    focusId: nextFocusId,
    rangeBaseIds: nextRangeBaseIds,
    activeRange: nextActiveRange,
  };
}
