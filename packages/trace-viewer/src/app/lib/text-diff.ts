export type DiffLineKind = 'same' | 'remove' | 'add';

export type DiffLine = {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
};

export type DiffSummary = {
  added: number;
  removed: number;
  unchanged: number;
  hasChanges: boolean;
};

/** Cap DP table cells so huge outputs never stall the browser main thread. */
const MAX_DP_CELLS = 250_000;

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Computes a deterministic line-level diff between `original` and `revised`.
 * Uses Myers/LCS dynamic programming with common prefix/suffix trimming.
 */
export function computeLineDiff(original: string, revised: string): DiffLine[] {
  const oldLines = splitLines(original);
  const newLines = splitLines(revised);

  if (oldLines.length === 0 && newLines.length === 0) return [];

  // Trim shared prefix and suffix to keep the DP matrix compact.
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const result: DiffLine[] = [];

  for (let i = 0; i < prefixLen; i++) {
    result.push({ kind: 'same', text: oldLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);

  if (midOld.length === 0) {
    for (let j = 0; j < midNew.length; j++) {
      result.push({ kind: 'add', text: midNew[j], newLine: prefixLen + j + 1 });
    }
  } else if (midNew.length === 0) {
    for (let i = 0; i < midOld.length; i++) {
      result.push({ kind: 'remove', text: midOld[i], oldLine: prefixLen + i + 1 });
    }
  } else if (midOld.length * midNew.length > MAX_DP_CELLS) {
    // Fallback for extremely large diffs: show removed block then added block.
    for (let i = 0; i < midOld.length; i++) {
      result.push({ kind: 'remove', text: midOld[i], oldLine: prefixLen + i + 1 });
    }
    for (let j = 0; j < midNew.length; j++) {
      result.push({ kind: 'add', text: midNew[j], newLine: prefixLen + j + 1 });
    }
  } else {
    const m = midOld.length;
    const n = midNew.length;
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);

    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        result.push({
          kind: 'same',
          text: midOld[i],
          oldLine: prefixLen + i + 1,
          newLine: prefixLen + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        result.push({
          kind: 'remove',
          text: midOld[i],
          oldLine: prefixLen + i + 1,
        });
        i++;
      } else {
        result.push({
          kind: 'add',
          text: midNew[j],
          newLine: prefixLen + j + 1,
        });
        j++;
      }
    }

    while (i < m) {
      result.push({ kind: 'remove', text: midOld[i], oldLine: prefixLen + i + 1 });
      i++;
    }
    while (j < n) {
      result.push({ kind: 'add', text: midNew[j], newLine: prefixLen + j + 1 });
      j++;
    }
  }

  for (let k = 0; k < suffixLen; k++) {
    const oldIdx = oldLines.length - suffixLen + k;
    const newIdx = newLines.length - suffixLen + k;
    result.push({
      kind: 'same',
      text: oldLines[oldIdx],
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
  }

  return result;
}

export function summarizeDiff(lines: readonly DiffLine[]): DiffSummary {
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const line of lines) {
    if (line.kind === 'add') added++;
    else if (line.kind === 'remove') removed++;
    else unchanged++;
  }
  return {
    added,
    removed,
    unchanged,
    hasChanges: added > 0 || removed > 0,
  };
}
