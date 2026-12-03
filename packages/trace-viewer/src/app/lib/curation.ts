import type {
  AnnotationHistoryEntry,
  AnnotationHistoryKind,
  LabelValue,
  PayloadBlobRef,
  PiiLabel,
  RunNode,
  StoredMediaBlob,
  TagGroupDefinition,
  TraceAnnotation,
  TraceCorrection,
  TraceLabels,
  TruncatedPayloadFlags,
} from '../types';

export const BUILTIN_PII_GROUP_NAME = 'pii' as const;

const PII_STRICTNESS_RANK: Record<string, number> = {
  freeOfPII: 0,
  redacted: 1,
  unreviewed: 2,
  containsPII: 3,
};

function piiStrictnessRank(value: LabelValue): number {
  return typeof value === 'string' && value in PII_STRICTNESS_RANK
    ? PII_STRICTNESS_RANK[value]
    : PII_STRICTNESS_RANK.unreviewed;
}

export const PII_VALUES: readonly PiiLabel[] = [
  'unreviewed',
  'freeOfPII',
  'containsPII',
  'redacted',
];

export const BUILTIN_PII_TAG_GROUP: TagGroupDefinition = {
  name: BUILTIN_PII_GROUP_NAME,
  values: [...PII_VALUES],
  multiple: false,
  defaultValue: 'unreviewed',
  builtIn: true,
  description: 'Personal data review status; export requires freeOfPII or redacted.',
};

export const CURATION_AUTHOR_STORAGE_KEY = 'm4trix.traceViewer.curationAuthor.v1';

const VALID_HISTORY_KINDS: ReadonlySet<string> = new Set<AnnotationHistoryKind>([
  'label',
  'score',
  'correction',
  'keep',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLabelValue(value: unknown): LabelValue | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    return items.length > 0 ? [...new Set(items)] : undefined;
  }
  return undefined;
}

/** Reads explicit curation labels from `annotation.labels`. */
export function readAnnotationLabels(annotation?: TraceAnnotation): TraceLabels {
  const raw = annotation?.labels;
  if (!isPlainObject(raw)) return {};

  const labels: TraceLabels = {};
  for (const [group, value] of Object.entries(raw)) {
    const name = group.trim();
    if (!name) continue;
    const parsed = parseLabelValue(value);
    if (parsed !== undefined) {
      labels[name] = parsed;
    }
  }
  return labels;
}

/** Ensures the built-in `pii` group is present and always first. */
export function normalizeTagGroups(groups?: readonly TagGroupDefinition[]): TagGroupDefinition[] {
  const custom = (groups ?? []).filter((g) => g.name !== BUILTIN_PII_GROUP_NAME);
  return [BUILTIN_PII_TAG_GROUP, ...custom];
}

/**
 * Returns the effective label value for `group`, falling back to `defaultValue`
 * (always `'unreviewed'` for `'pii'`).
 */
export function effectiveAnnotationLabel(
  annotation: TraceAnnotation | undefined,
  group: string,
  tagGroups?: readonly TagGroupDefinition[],
): LabelValue | undefined {
  const groupName = group.trim();
  if (!groupName) return undefined;

  const labels = readAnnotationLabels(annotation);
  if (labels[groupName] !== undefined) return labels[groupName];

  const allGroups = normalizeTagGroups(tagGroups);
  const definition = allGroups.find((entry) => entry.name === groupName);
  if (definition?.defaultValue) {
    return definition.multiple ? [definition.defaultValue] : definition.defaultValue;
  }
  return undefined;
}

/**
 * Resolves effective curation labels for a run within a trace, matching `@m4trix/tracing`'s
 * `effectiveRunLabels`:
 * - Non-`pii` groups merge `{ ...traceLabels, ...runLabels }` (`null`/unset on run inherits trace).
 * - For `pii`, when both trace and run explicitly specify a value, the stricter value wins
 *   (`containsPII` > `unreviewed` > `redacted` > `freeOfPII`; unknown values rank like `unreviewed`).
 * - When neither specifies `pii`, it defaults to `'unreviewed'`.
 */
export function effectiveRunAnnotationLabels(
  traceAnnotation?: TraceAnnotation,
  runAnnotation?: TraceAnnotation,
): TraceLabels {
  const traceLabels = readAnnotationLabels(traceAnnotation);
  const runLabels = readAnnotationLabels(runAnnotation);

  const merged: TraceLabels = {
    ...traceLabels,
    ...runLabels,
  };

  const tracePii = traceLabels[BUILTIN_PII_GROUP_NAME];
  const runPii = runLabels[BUILTIN_PII_GROUP_NAME];

  let resolvedPii: LabelValue;
  if (tracePii !== undefined && runPii !== undefined) {
    resolvedPii = piiStrictnessRank(runPii) >= piiStrictnessRank(tracePii) ? runPii : tracePii;
  } else {
    resolvedPii = runPii ?? tracePii ?? 'unreviewed';
  }

  merged[BUILTIN_PII_GROUP_NAME] = resolvedPii;
  return merged;
}

/** Returns label values as an array of strings for uniform chip rendering. */
export function labelValueToArray(value: LabelValue | undefined | null): string[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Reads chronological audit history entries from `annotation.history`. */
export function readAnnotationHistoryEntries(
  annotation?: TraceAnnotation,
): AnnotationHistoryEntry[] {
  const raw = annotation?.history;
  if (!isPlainObject(raw)) return [];

  const entries: AnnotationHistoryEntry[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!isPlainObject(value)) continue;
    if (typeof value.kind !== 'string' || !VALID_HISTORY_KINDS.has(value.kind)) continue;
    if (typeof value.target !== 'string' || value.target.trim().length === 0) continue;
    if (typeof value.timestamp !== 'string' || value.timestamp.trim().length === 0) continue;

    const id = typeof value.id === 'string' && value.id.trim().length > 0 ? value.id : key;
    const entry: AnnotationHistoryEntry = {
      id,
      kind: value.kind as AnnotationHistoryKind,
      target: value.target,
      oldValue: value.oldValue === undefined ? null : value.oldValue,
      newValue: value.newValue === undefined ? null : value.newValue,
      timestamp: value.timestamp,
    };
    if (typeof value.author === 'string' && value.author.length > 0) {
      entry.author = value.author;
    }
    if (typeof value.note === 'string' && value.note.length > 0) {
      entry.note = value.note;
    }
    entries.push(entry);
  }

  entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
  return entries;
}

/** Reads a correction record from `annotation.correction`. */
export function readAnnotationCorrection(
  annotation?: TraceAnnotation,
): TraceCorrection | undefined {
  const raw = annotation?.correction;
  if (!isPlainObject(raw)) return undefined;
  if (
    typeof raw.outputRef !== 'string' ||
    !raw.outputRef.trim() ||
    typeof raw.author !== 'string' ||
    !raw.author.trim() ||
    typeof raw.createdAt !== 'string' ||
    !raw.createdAt.trim()
  ) {
    return undefined;
  }
  return {
    outputRef: raw.outputRef,
    author: raw.author,
    createdAt: raw.createdAt,
    ...(typeof raw.note === 'string' && raw.note.length > 0 ? { note: raw.note } : {}),
  };
}

export function isModelCallRun(run: Pick<RunNode, 'type'> | null | undefined): boolean {
  if (!run) return false;
  return run.type === 'llm' || run.type === 'chat_model';
}

export function isTruncatedRun(run: Pick<RunNode, 'truncated'> | null | undefined): boolean {
  if (!run?.truncated) return false;
  return Boolean(run.truncated.input || run.truncated.output || run.truncated.events);
}

export function formatTruncatedParts(truncated?: TruncatedPayloadFlags): string {
  if (!truncated) return '';
  const parts: string[] = [];
  if (truncated.input) parts.push('input');
  if (truncated.output) parts.push('output');
  if (truncated.events) parts.push('events');
  return parts.join(', ');
}

export function isMediaBlobRef(value: unknown): value is PayloadBlobRef {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.$m4trixBlob === 'string' &&
    value.$m4trixBlob.length > 0 &&
    value.kind === 'media' &&
    typeof value.mediaType === 'string' &&
    typeof value.bytes === 'number'
  );
}

export function isStoredMediaBlobPayload(value: unknown): value is StoredMediaBlob {
  if (!isPlainObject(value)) return false;
  return (
    value.$m4trixBlobData === true &&
    value.kind === 'media' &&
    typeof value.mediaType === 'string' &&
    value.encoding === 'base64' &&
    typeof value.data === 'string'
  );
}

/** Recursively collects deduplicated media blob refs from any loaded payload object. */
export function collectMediaBlobRefs(value: unknown): PayloadBlobRef[] {
  const found: PayloadBlobRef[] = [];
  const seenRefs = new Set<string>();
  const visited = new Set<object>();

  const walk = (node: unknown): void => {
    if (node == null || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (isMediaBlobRef(node)) {
      if (!seenRefs.has(node.$m4trixBlob)) {
        seenRefs.add(node.$m4trixBlob);
        found.push(node);
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    for (const child of Object.values(node as Record<string, unknown>)) {
      walk(child);
    }
  };

  walk(value);
  return found;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function base64ToBlobUrl(base64: string, mediaType: string): string | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mediaType });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export function loadSavedAuthor(): string {
  try {
    return window.localStorage.getItem(CURATION_AUTHOR_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveAuthor(author: string): void {
  try {
    const trimmed = author.trim();
    if (trimmed) {
      window.localStorage.setItem(CURATION_AUTHOR_STORAGE_KEY, trimmed);
    } else {
      window.localStorage.removeItem(CURATION_AUTHOR_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatHistoryValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.join(', ');
  if (isPlainObject(value) && typeof value.outputRef === 'string') {
    const author = typeof value.author === 'string' ? ` by ${value.author}` : '';
    return `correction${author}`;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
