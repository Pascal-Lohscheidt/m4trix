import { isPlainObject } from './annotation-merge.js';
import { type AnnotationHistoryEntry, HISTORY_ANNOTATION_KEY } from './audit-history.js';
import { LABELS_ANNOTATION_KEY, normalizeLabelValue } from './labels.js';
import type { LabelValue, TagGroupDefinition, TraceAnnotation, TraceLabels } from './types.js';

export const TRACER_LABEL_AUTHOR = 'tracer' as const;

export type RecordTimeLabelError = {
  group: string;
  message: string;
  error: Error;
};

export type SanitizeRecordTimeLabelsResult = {
  valid: TraceLabels;
  errors: RecordTimeLabelError[];
};

export function tracerLabelHistoryId(group: string): string {
  return `tracer:label:${group.trim()}`;
}

/**
 * Validates and normalizes record-time labels against `definitions` (always enforcing built-in
 * `pii`). Empty / `null` values are silently omitted so callers can suppress inherited default
 * labels on individual runs; invalid entries are collected in `errors` while sibling valid entries
 * are preserved.
 */
export function sanitizeRecordTimeLabels(
  labels: TraceLabels | Record<string, LabelValue | null | undefined> | undefined,
  definitions?: readonly TagGroupDefinition[],
): SanitizeRecordTimeLabelsResult {
  const valid: TraceLabels = {};
  const errors: RecordTimeLabelError[] = [];

  if (!isPlainObject(labels)) {
    return { valid, errors };
  }

  for (const [rawGroup, rawValue] of Object.entries(labels)) {
    if (
      rawValue === undefined ||
      rawValue === null ||
      rawValue === '' ||
      (Array.isArray(rawValue) && rawValue.length === 0)
    ) {
      continue;
    }

    try {
      const normalized = normalizeLabelValue(rawGroup, rawValue as LabelValue, definitions);
      if (normalized !== null) {
        valid[rawGroup.trim()] = normalized;
      }
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught));
      errors.push({
        group: rawGroup.trim() || rawGroup,
        message: error.message,
        error,
      });
    }
  }

  return { valid, errors };
}

/**
 * Builds a deterministic tracer-authored `TraceAnnotation` containing `labels` and matching
 * `history` entries keyed by `tracerLabelHistoryId(group)` using the fixed `timestamp`.
 */
export function buildRecordTimeAnnotation(
  labels: TraceLabels,
  timestamp: string,
): TraceAnnotation | undefined {
  const builtLabels: TraceLabels = {};
  const history: Record<string, AnnotationHistoryEntry> = {};

  for (const [rawGroup, value] of Object.entries(labels)) {
    const group = rawGroup.trim();
    if (!group) continue;
    const id = tracerLabelHistoryId(group);
    builtLabels[group] = cloneLabelValue(value);
    history[id] = {
      id,
      kind: 'label',
      target: `labels.${group}`,
      oldValue: null,
      newValue: cloneLabelValue(value),
      author: TRACER_LABEL_AUTHOR,
      timestamp,
    };
  }

  if (Object.keys(builtLabels).length === 0) {
    return undefined;
  }

  return {
    [LABELS_ANNOTATION_KEY]: builtLabels,
    [HISTORY_ANNOTATION_KEY]: history,
  };
}

/**
 * Extracts only tracer-seeded record-time `{ labels, history }` pairs from `annotation`.
 * Arbitrary local annotations, human edits, and labels whose current value no longer matches the
 * tracer history entry are stripped.
 */
export function extractRecordTimeAnnotation(
  annotation?: TraceAnnotation,
): TraceAnnotation | undefined {
  if (!isPlainObject(annotation)) return undefined;

  const rawLabels = annotation[LABELS_ANNOTATION_KEY];
  const rawHistory = annotation[HISTORY_ANNOTATION_KEY];
  if (!isPlainObject(rawLabels) || !isPlainObject(rawHistory)) return undefined;

  const extractedLabels: TraceLabels = {};
  const extractedHistory: Record<string, AnnotationHistoryEntry> = {};

  for (const [rawGroup, rawValue] of Object.entries(rawLabels)) {
    const group = rawGroup.trim();
    if (!group || group !== rawGroup) continue;
    if (!isValidLabelValue(rawValue)) continue;

    const historyId = tracerLabelHistoryId(group);
    const entry = rawHistory[historyId];
    if (!isPlainObject(entry)) continue;
    if (entry.id !== undefined && entry.id !== historyId) continue;
    if (entry.kind !== 'label') continue;
    if (entry.author !== TRACER_LABEL_AUTHOR) continue;
    if (entry.target !== `labels.${group}`) continue;
    if (typeof entry.timestamp !== 'string' || entry.timestamp.trim().length === 0) continue;
    if (!labelValuesEqual(rawValue, entry.newValue)) continue;

    extractedLabels[group] = cloneLabelValue(rawValue);
    const cleanEntry: AnnotationHistoryEntry = {
      id: historyId,
      kind: 'label',
      target: `labels.${group}`,
      oldValue: entry.oldValue === undefined ? null : entry.oldValue,
      newValue: cloneLabelValue(rawValue),
      author: TRACER_LABEL_AUTHOR,
      timestamp: entry.timestamp,
    };
    if (typeof entry.note === 'string' && entry.note.trim().length > 0) {
      cleanEntry.note = entry.note;
    }
    extractedHistory[historyId] = cleanEntry;
  }

  if (Object.keys(extractedLabels).length === 0) {
    return undefined;
  }

  return {
    [LABELS_ANNOTATION_KEY]: extractedLabels,
    [HISTORY_ANNOTATION_KEY]: extractedHistory,
  };
}

/**
 * Merges each group in `seed.labels` into `existing.labels` only when `existing.labels[group]` is
 * `undefined`, copying the matching `seed.history[tracerLabelHistoryId(group)]` entry only for
 * groups actually added. Preserves all existing annotation fields untouched.
 */
export function mergeRecordTimeLabelsIfAbsent(
  existing: TraceAnnotation | undefined,
  seed: TraceAnnotation,
): { annotation: TraceAnnotation; changed: boolean } {
  const seedLabels = isPlainObject(seed[LABELS_ANNOTATION_KEY])
    ? seed[LABELS_ANNOTATION_KEY]
    : undefined;
  if (!seedLabels) {
    return { annotation: existing ?? {}, changed: false };
  }

  const seedHistory = isPlainObject(seed[HISTORY_ANNOTATION_KEY])
    ? seed[HISTORY_ANNOTATION_KEY]
    : undefined;
  const existingLabels = isPlainObject(existing?.[LABELS_ANNOTATION_KEY])
    ? (existing[LABELS_ANNOTATION_KEY] as Record<string, unknown>)
    : undefined;
  const existingHistory = isPlainObject(existing?.[HISTORY_ANNOTATION_KEY])
    ? (existing[HISTORY_ANNOTATION_KEY] as Record<string, unknown>)
    : undefined;

  const addedLabels: Record<string, unknown> = {};
  const addedHistory: Record<string, unknown> = {};
  let changed = false;

  for (const [group, value] of Object.entries(seedLabels)) {
    if (value === undefined) continue;
    if (existingLabels && existingLabels[group] !== undefined) continue;

    addedLabels[group] = isValidLabelValue(value) ? cloneLabelValue(value) : value;
    const historyId = tracerLabelHistoryId(group);
    const historyEntry = seedHistory?.[historyId];
    if (historyEntry !== undefined) {
      addedHistory[historyId] = isPlainObject(historyEntry)
        ? {
            ...historyEntry,
            ...(isValidLabelValue(historyEntry.newValue)
              ? { newValue: cloneLabelValue(historyEntry.newValue) }
              : {}),
          }
        : historyEntry;
    }
    changed = true;
  }

  if (!changed) {
    return { annotation: existing ?? {}, changed: false };
  }

  const nextLabels: Record<string, unknown> = {
    ...(existingLabels ?? {}),
    ...addedLabels,
  };
  const nextHistory: Record<string, unknown> = {
    ...(existingHistory ?? {}),
    ...addedHistory,
  };

  const annotation: TraceAnnotation = {
    ...(existing ?? {}),
    [LABELS_ANNOTATION_KEY]: nextLabels,
    ...(Object.keys(nextHistory).length > 0 ? { [HISTORY_ANNOTATION_KEY]: nextHistory } : {}),
  };

  return { annotation, changed: true };
}

function cloneLabelValue(value: LabelValue): LabelValue {
  return Array.isArray(value) ? [...value] : value;
}

function isValidLabelValue(value: unknown): value is LabelValue {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return (
      value.length > 0 && value.every((item) => typeof item === 'string' && item.trim().length > 0)
    );
  }
  return false;
}

function labelValuesEqual(left: LabelValue, right: unknown): boolean {
  if (typeof left === 'string') {
    return typeof right === 'string' && left === right;
  }
  if (!Array.isArray(right) || left.length !== right.length) {
    return false;
  }
  return left.every((item, index) => right[index] === item);
}
