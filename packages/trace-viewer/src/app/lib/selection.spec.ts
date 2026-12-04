import { describe, expect, it } from 'vitest';
import {
  clearSelection,
  emptySelection,
  reconcileVisibleSelection,
  type SelectionState,
  selectAllLoaded,
  setAnchorFocus,
  shiftMoveFocus,
  shiftSelect,
  toggleSingle,
} from './selection';

const ROWS = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'] as const;

function selectedArray(state: SelectionState): string[] {
  return [...state.selectedIds];
}

describe('emptySelection / clearSelection', () => {
  it('creates and resets to an empty state with all metadata nulled', () => {
    const empty = emptySelection();
    expect(empty.selectedIds.size).toBe(0);
    expect(empty.anchorId).toBeNull();
    expect(empty.focusId).toBeNull();
    expect(empty.rangeBaseIds).toBeNull();
    expect(empty.activeRange).toBeNull();

    const cleared = clearSelection();
    expect(cleared.selectedIds.size).toBe(0);
    expect(cleared.anchorId).toBeNull();
    expect(cleared.focusId).toBeNull();
    expect(cleared.rangeBaseIds).toBeNull();
    expect(cleared.activeRange).toBeNull();
  });
});

describe('toggleSingle', () => {
  it('toggles a checkbox selection and sets anchor and focus', () => {
    const s0 = emptySelection();
    const s1 = toggleSingle(s0, 'r3');

    expect(selectedArray(s1)).toEqual(['r3']);
    expect(s1.anchorId).toBe('r3');
    expect(s1.focusId).toBe('r3');
    expect(s1.rangeBaseIds).toBeNull();
    expect(s1.activeRange).toBeNull();
    // Original state is not mutated
    expect(s0.selectedIds.size).toBe(0);
  });

  it('toggles one row without clearing others (Cmd/Ctrl+Click) and moves anchor', () => {
    const s1 = toggleSingle(emptySelection(), 'r2');
    const s2 = toggleSingle(s1, 'r5');
    const s3 = toggleSingle(s2, 'r8');

    expect(selectedArray(s3)).toEqual(['r2', 'r5', 'r8']);
    expect(s3.anchorId).toBe('r8');
    expect(s3.focusId).toBe('r8');

    // Unchecking r5 keeps r2 and r8 selected and moves anchor/focus to r5
    const s4 = toggleSingle(s3, 'r5');
    expect(selectedArray(s4)).toEqual(['r2', 'r8']);
    expect(s4.anchorId).toBe('r5');
    expect(s4.focusId).toBe('r5');
    expect(s4.rangeBaseIds).toBeNull();
    expect(s4.activeRange).toBeNull();
  });

  it('clears any active shift range metadata when toggling a single row', () => {
    const s1 = toggleSingle(emptySelection(), 'r1');
    const s2 = shiftSelect(s1, 'r4', ROWS);
    expect(s2.activeRange).toEqual({ endId: 'r4', intent: 'select' });

    const s3 = toggleSingle(s2, 'r7');
    expect(selectedArray(s3)).toEqual(['r1', 'r2', 'r3', 'r4', 'r7']);
    expect(s3.anchorId).toBe('r7');
    expect(s3.focusId).toBe('r7');
    expect(s3.rangeBaseIds).toBeNull();
    expect(s3.activeRange).toBeNull();
  });
});

describe('setAnchorFocus', () => {
  it('updates anchor and focus without changing selectedIds so Shift+Click has a natural anchor', () => {
    const s1 = toggleSingle(emptySelection(), 'r1');
    const s2 = setAnchorFocus(s1, 'r4');

    expect(selectedArray(s2)).toEqual(['r1']);
    expect(s2.anchorId).toBe('r4');
    expect(s2.focusId).toBe('r4');
    expect(s2.rangeBaseIds).toBeNull();
    expect(s2.activeRange).toBeNull();

    const s3 = shiftSelect(s2, 'r6', ROWS);
    expect(selectedArray(s3)).toEqual(['r1', 'r4', 'r5', 'r6']);
    expect(s3.anchorId).toBe('r4');
    expect(s3.focusId).toBe('r6');
  });
});

describe('shiftSelect', () => {
  it('selects an inclusive range forward and backward in current visible order', () => {
    // Forward
    const f1 = toggleSingle(emptySelection(), 'r2');
    const f2 = shiftSelect(f1, 'r5', ROWS);
    expect(selectedArray(f2)).toEqual(['r2', 'r3', 'r4', 'r5']);
    expect(f2.anchorId).toBe('r2');
    expect(f2.focusId).toBe('r5');
    expect(f2.activeRange).toEqual({ endId: 'r5', intent: 'select' });

    // Backward
    const b1 = toggleSingle(emptySelection(), 'r6');
    const b2 = shiftSelect(b1, 'r3', ROWS);
    expect(selectedArray(b2)).toEqual(['r6', 'r3', 'r4', 'r5']);
    expect(b2.selectedIds).toEqual(new Set(['r3', 'r4', 'r5', 'r6']));
    expect(b2.anchorId).toBe('r6');
    expect(b2.focusId).toBe('r3');

    // Custom visible order (e.g. re-sorted)
    const customOrder = ['r9', 'r2', 'r7', 'r4', 'r1'];
    const c1 = toggleSingle(emptySelection(), 'r2');
    const c2 = shiftSelect(c1, 'r4', customOrder);
    expect(c2.selectedIds).toEqual(new Set(['r2', 'r7', 'r4']));
  });

  it('shrinks cleanly on a second Shift+Click to a nearer row instead of inverting the range', () => {
    const s1 = toggleSingle(emptySelection(), 'r1');
    const s2 = shiftSelect(s1, 'r10', ROWS);
    expect(s2.selectedIds).toEqual(new Set(ROWS));

    const s3 = shiftSelect(s2, 'r8', ROWS);
    expect(s3.selectedIds).toEqual(new Set(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']));
    expect(s3.anchorId).toBe('r1');
    expect(s3.focusId).toBe('r8');
    expect(s3.activeRange).toEqual({ endId: 'r8', intent: 'select' });

    // Extending back out still works from the same anchor
    const s4 = shiftSelect(s3, 'r9', ROWS);
    expect(s4.selectedIds).toEqual(new Set(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9']));
  });

  it('pivots cleanly across the opposite side of the anchor on a second Shift+Click', () => {
    const s1 = toggleSingle(emptySelection(), 'r5');
    const s2 = shiftSelect(s1, 'r8', ROWS);
    expect(s2.selectedIds).toEqual(new Set(['r5', 'r6', 'r7', 'r8']));

    const s3 = shiftSelect(s2, 'r2', ROWS);
    expect(s3.selectedIds).toEqual(new Set(['r2', 'r3', 'r4', 'r5']));
    expect(s3.anchorId).toBe('r5');
    expect(s3.focusId).toBe('r2');
    expect(s3.activeRange).toEqual({ endId: 'r2', intent: 'select' });
  });

  it('preserves external Cmd+Click selections when resizing and pivoting', () => {
    const s1 = toggleSingle(emptySelection(), 'r10');
    const s2 = toggleSingle(s1, 'r4');
    const s3 = shiftSelect(s2, 'r7', ROWS);
    expect(s3.selectedIds).toEqual(new Set(['r4', 'r5', 'r6', 'r7', 'r10']));

    const s4 = shiftSelect(s3, 'r2', ROWS);
    expect(s4.selectedIds).toEqual(new Set(['r2', 'r3', 'r4', 'r10']));
  });

  it('deselects a range on Shift+Click of an already-selected row after selectAllLoaded', () => {
    const s1 = selectAllLoaded(emptySelection(), ROWS);
    const s2 = shiftSelect(s1, 'r4', ROWS);

    expect(s2.selectedIds).toEqual(new Set(['r5', 'r6', 'r7', 'r8', 'r9', 'r10']));
    expect(s2.anchorId).toBe('r1');
    expect(s2.focusId).toBe('r4');
    expect(s2.activeRange).toEqual({ endId: 'r4', intent: 'deselect' });

    // Resizing the deselect range to a nearer row restores r3 and r4
    const s3 = shiftSelect(s2, 'r2', ROWS);
    expect(s3.selectedIds).toEqual(new Set(['r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10']));
    expect(s3.activeRange).toEqual({ endId: 'r2', intent: 'deselect' });
  });

  it('deselects a range after unchecking the anchor row', () => {
    const s1 = selectAllLoaded(emptySelection(), ROWS);
    const s2 = toggleSingle(s1, 'r3'); // unchecks r3 and sets anchor = r3
    const s3 = shiftSelect(s2, 'r6', ROWS);

    expect(s3.selectedIds).toEqual(new Set(['r1', 'r2', 'r7', 'r8', 'r9', 'r10']));
    expect(s3.anchorId).toBe('r3');
    expect(s3.focusId).toBe('r6');
    expect(s3.activeRange).toEqual({ endId: 'r6', intent: 'deselect' });
  });

  it('toggles intent when Shift+Clicking the activeRange end row again', () => {
    const s1 = toggleSingle(emptySelection(), 'r2');
    const s2 = shiftSelect(s1, 'r5', ROWS);
    expect(s2.selectedIds).toEqual(new Set(['r2', 'r3', 'r4', 'r5']));

    // Re-clicking r5 deselects r2..r5
    const s3 = shiftSelect(s2, 'r5', ROWS);
    expect(s3.selectedIds).toEqual(new Set());
    expect(s3.activeRange).toEqual({ endId: 'r5', intent: 'deselect' });

    // Re-clicking r5 again selects r2..r5
    const s4 = shiftSelect(s3, 'r5', ROWS);
    expect(s4.selectedIds).toEqual(new Set(['r2', 'r3', 'r4', 'r5']));
    expect(s4.activeRange).toEqual({ endId: 'r5', intent: 'select' });
  });

  it('uses fallbackAnchorId when anchorId is absent and falls back to clickedId', () => {
    const s1 = shiftSelect(emptySelection(), 'r5', ROWS, 'r3');
    expect(s1.selectedIds).toEqual(new Set(['r3', 'r4', 'r5']));
    expect(s1.anchorId).toBe('r3');
    expect(s1.focusId).toBe('r5');

    // Absent anchor & absent fallback -> anchors on clickedId
    const s2 = shiftSelect(emptySelection(), 'r5', ROWS, 'missing');
    expect(s2.selectedIds).toEqual(new Set(['r5']));
    expect(s2.anchorId).toBe('r5');
    expect(s2.focusId).toBe('r5');
  });

  it('returns the same state when clickedId is not in visibleIds', () => {
    const s1 = toggleSingle(emptySelection(), 'r2');
    const s2 = shiftSelect(s1, 'missing', ROWS);
    expect(s2).toBe(s1);
  });
});

describe('shiftMoveFocus', () => {
  it('extends and shrinks across both sides of the anchor while preserving external Cmd+Click selections', () => {
    // External selection on r1, then Cmd+Click r4 to anchor at r4
    const s1 = toggleSingle(emptySelection(), 'r1');
    const s2 = toggleSingle(s1, 'r4');

    // Shift+Down twice: r4..r6 plus preserved r1
    const s3 = shiftMoveFocus(s2, 1, ROWS);
    expect(s3.selectedIds).toEqual(new Set(['r1', 'r4', 'r5']));
    expect(s3.anchorId).toBe('r4');
    expect(s3.focusId).toBe('r5');

    const s4 = shiftMoveFocus(s3, 1, ROWS);
    expect(s4.selectedIds).toEqual(new Set(['r1', 'r4', 'r5', 'r6']));
    expect(s4.focusId).toBe('r6');

    // Shift+Up shrinks back toward anchor r4
    const s5 = shiftMoveFocus(s4, -1, ROWS);
    expect(s5.selectedIds).toEqual(new Set(['r1', 'r4', 'r5']));
    expect(s5.focusId).toBe('r5');

    const s6 = shiftMoveFocus(s5, -1, ROWS);
    expect(s6.selectedIds).toEqual(new Set(['r1', 'r4']));
    expect(s6.focusId).toBe('r4');

    // Continuing Shift+Up crosses over anchor to the upper side (r3..r4)
    const s7 = shiftMoveFocus(s6, -1, ROWS);
    expect(s7.selectedIds).toEqual(new Set(['r1', 'r3', 'r4']));
    expect(s7.anchorId).toBe('r4');
    expect(s7.focusId).toBe('r3');

    const s8 = shiftMoveFocus(s7, -1, ROWS);
    expect(s8.selectedIds).toEqual(new Set(['r1', 'r2', 'r3', 'r4']));
    expect(s8.focusId).toBe('r2');

    // Shift+Down shrinks the upper side back toward anchor r4, keeping r1
    const s9 = shiftMoveFocus(s8, 1, ROWS);
    expect(s9.selectedIds).toEqual(new Set(['r1', 'r3', 'r4']));
    expect(s9.focusId).toBe('r3');
  });

  it('clamps cleanly at top and bottom list boundaries', () => {
    const topStart = toggleSingle(emptySelection(), 'r1');
    const topClamped = shiftMoveFocus(topStart, -1, ROWS);
    expect(topClamped.selectedIds).toEqual(new Set(['r1']));
    expect(topClamped.anchorId).toBe('r1');
    expect(topClamped.focusId).toBe('r1');

    const bottomStart = toggleSingle(emptySelection(), 'r9');
    const bottom1 = shiftMoveFocus(bottomStart, 1, ROWS);
    expect(bottom1.selectedIds).toEqual(new Set(['r9', 'r10']));
    expect(bottom1.focusId).toBe('r10');

    const bottomClamped = shiftMoveFocus(bottom1, 1, ROWS);
    expect(bottomClamped.selectedIds).toEqual(new Set(['r9', 'r10']));
    expect(bottomClamped.focusId).toBe('r10');
  });

  it('hands off seamlessly from shiftSelect to keyboard Shift+Arrow', () => {
    const s1 = toggleSingle(emptySelection(), 'r2');
    const s2 = shiftSelect(s1, 'r5', ROWS);
    const s3 = shiftMoveFocus(s2, -1, ROWS);

    expect(s3.selectedIds).toEqual(new Set(['r2', 'r3', 'r4']));
    expect(s3.anchorId).toBe('r2');
    expect(s3.focusId).toBe('r4');
  });

  it('falls back to fallbackAnchorId or visibleIds[0] and no-ops on empty list', () => {
    const empty = emptySelection();
    expect(shiftMoveFocus(empty, 1, [])).toBe(empty);

    const fromFallback = shiftMoveFocus(empty, -1, ROWS, 'r5');
    expect(fromFallback.selectedIds).toEqual(new Set(['r4', 'r5']));
    expect(fromFallback.anchorId).toBe('r5');
    expect(fromFallback.focusId).toBe('r4');

    const fromFirst = shiftMoveFocus(empty, 1, ROWS);
    expect(fromFirst.selectedIds).toEqual(new Set(['r1', 'r2']));
    expect(fromFirst.anchorId).toBe('r1');
    expect(fromFirst.focusId).toBe('r2');
  });

  it('resets base cleanly after a deselect shiftSelect gesture', () => {
    const s1 = selectAllLoaded(emptySelection(), ['r1', 'r2', 'r3', 'r4', 'r5']);
    const s2 = shiftSelect(s1, 'r3', ['r1', 'r2', 'r3', 'r4', 'r5']);
    // r4, r5 remain selected; anchor = r1, focus = r3
    expect(s2.selectedIds).toEqual(new Set(['r4', 'r5']));

    const s3 = shiftMoveFocus(s2, -1, ['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(s3.selectedIds).toEqual(new Set(['r1', 'r2', 'r4', 'r5']));
    expect(s3.focusId).toBe('r2');
    expect(s3.activeRange).toEqual({ endId: 'r2', intent: 'select' });
  });
});

describe('selectAllLoaded', () => {
  it('selects only visible loaded rows, preserves visible anchor/focus, and clears active range', () => {
    const s1 = toggleSingle(emptySelection(), 'r99'); // not in visible list
    const s2 = shiftSelect(toggleSingle(s1, 'r3'), 'r5', ROWS);
    const visibleSubset = ['r2', 'r3', 'r4'];

    const all = selectAllLoaded(s2, visibleSubset);
    expect(all.selectedIds).toEqual(new Set(['r2', 'r3', 'r4']));
    expect(all.anchorId).toBe('r3'); // still visible -> kept
    expect(all.focusId).toBe('r2'); // r5 not visible -> defaulted to first visible
    expect(all.rangeBaseIds).toBeNull();
    expect(all.activeRange).toBeNull();
  });

  it('defaults anchor and focus to null when visibleIds is empty', () => {
    const s1 = toggleSingle(emptySelection(), 'r1');
    const all = selectAllLoaded(s1, []);
    expect(all.selectedIds.size).toBe(0);
    expect(all.anchorId).toBeNull();
    expect(all.focusId).toBeNull();
  });
});

describe('reconcileVisibleSelection', () => {
  it('retains surviving selection unchanged across data refreshes when all IDs remain visible', () => {
    const s1 = toggleSingle(emptySelection(), 'r2');
    const s2 = shiftSelect(s1, 'r5', ROWS);

    const reconciled = reconcileVisibleSelection(s2, ROWS);
    expect(reconciled).toBe(s2);
  });

  it('prunes disappeared IDs from selectedIds and rangeBaseIds and nulls missing focus/activeRange', () => {
    const s1 = toggleSingle(emptySelection(), 'r1');
    const s2 = toggleSingle(s1, 'r3');
    const s3 = shiftSelect(s2, 'r6', ROWS);
    // selectedIds: r1, r3, r4, r5, r6; rangeBaseIds: r1, r3; anchor: r3; focus: r6; activeRange: endId r6

    // r1 and r6 disappear; anchor r3 survives
    const nextVisible = ['r2', 'r3', 'r4', 'r5', 'r7'];
    const reconciled = reconcileVisibleSelection(s3, nextVisible);

    expect(reconciled.selectedIds).toEqual(new Set(['r3', 'r4', 'r5']));
    expect(reconciled.rangeBaseIds).toEqual(new Set(['r3']));
    expect(reconciled.anchorId).toBe('r3');
    expect(reconciled.focusId).toBeNull();
    expect(reconciled.activeRange).toBeNull();
  });

  it('nulls anchorId, activeRange, and rangeBaseIds when the anchor disappears while retaining surviving selections', () => {
    const s1 = toggleSingle(emptySelection(), 'r2');
    const s2 = shiftSelect(s1, 'r5', ROWS);

    // Anchor r2 disappears, r3..r5 remain
    const reconciled = reconcileVisibleSelection(s2, ['r1', 'r3', 'r4', 'r5', 'r6']);
    expect(reconciled.selectedIds).toEqual(new Set(['r3', 'r4', 'r5']));
    expect(reconciled.anchorId).toBeNull();
    expect(reconciled.focusId).toBe('r5');
    expect(reconciled.rangeBaseIds).toBeNull();
    expect(reconciled.activeRange).toBeNull();
  });

  it('clears all fields cleanly when visibleIds becomes empty', () => {
    const s1 = shiftSelect(toggleSingle(emptySelection(), 'r2'), 'r4', ROWS);
    const reconciled = reconcileVisibleSelection(s1, []);

    expect(reconciled.selectedIds.size).toBe(0);
    expect(reconciled.anchorId).toBeNull();
    expect(reconciled.focusId).toBeNull();
    expect(reconciled.rangeBaseIds).toBeNull();
    expect(reconciled.activeRange).toBeNull();
  });
});
