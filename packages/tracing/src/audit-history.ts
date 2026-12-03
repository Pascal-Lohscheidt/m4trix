import { randomUUID } from 'node:crypto';
import { isPlainObject } from './annotation-merge.js';
import type { TraceAnnotation } from './types.js';

/**
 * Audit history entries live in the annotation under this key as a plain object map keyed by
 * entry `id`, so `mergeTraceAnnotation` deep-merges concurrent edits without losing entries.
 */
export const HISTORY_ANNOTATION_KEY = 'history' as const;

export type AnnotationHistoryKind = 'label' | 'score' | 'correction' | 'keep';

export type AnnotationHistoryEntry = {
  id: string;
  kind: AnnotationHistoryKind;
  target: string;
  oldValue: unknown;
  newValue: unknown;
  author?: string;
  note?: string;
  timestamp: string;
};

export type CreateHistoryEntryInput = {
  kind: AnnotationHistoryKind;
  target: string;
  oldValue: unknown;
  newValue: unknown;
  author?: string;
  note?: string;
  id?: string;
};

const VALID_HISTORY_KINDS: ReadonlySet<string> = new Set<AnnotationHistoryKind>([
  'label',
  'score',
  'correction',
  'keep',
]);

export function createHistoryEntry(
  input: CreateHistoryEntryInput,
  now = new Date(),
): AnnotationHistoryEntry {
  if (!VALID_HISTORY_KINDS.has(input.kind)) {
    throw new Error(`Invalid history entry kind "${String(input.kind)}"`);
  }

  const target = input.target.trim();
  if (!target) {
    throw new Error('History entry target must not be empty');
  }

  const timestamp = now.toISOString();
  const customId = input.id?.trim();
  const id = customId || `${timestamp}_${randomUUID().slice(0, 8)}`;

  const entry: AnnotationHistoryEntry = {
    id,
    kind: input.kind,
    target,
    oldValue: input.oldValue === undefined ? null : input.oldValue,
    newValue: input.newValue === undefined ? null : input.newValue,
    timestamp,
  };

  const author = input.author?.trim();
  if (author) entry.author = author;

  const note = input.note?.trim();
  if (note) entry.note = note;

  return entry;
}

/**
 * Builds a deep-merge annotation patch that records one or more history entries keyed by `id`.
 */
export function historyAnnotationPatch(
  entries: AnnotationHistoryEntry | readonly AnnotationHistoryEntry[],
): TraceAnnotation {
  const list = Array.isArray(entries) ? entries : [entries];
  if (list.length === 0) return {};

  const map: Record<string, AnnotationHistoryEntry> = {};
  for (const entry of list) {
    const id = entry.id.trim();
    if (!id) {
      throw new Error('History entry id must not be empty');
    }
    map[id] = sanitizeEntry({ ...entry, id });
  }

  return { [HISTORY_ANNOTATION_KEY]: map };
}

/**
 * Reads all well-formed history entries from an annotation, sorted ascending by `timestamp`,
 * then `id`.
 */
export function readAnnotationHistory(annotation?: TraceAnnotation): AnnotationHistoryEntry[] {
  const raw = annotation?.[HISTORY_ANNOTATION_KEY];
  if (!isPlainObject(raw)) return [];

  const entries: AnnotationHistoryEntry[] = [];
  for (const [key, value] of Object.entries(raw)) {
    const parsed = parseHistoryEntry(key, value);
    if (parsed) entries.push(parsed);
  }

  entries.sort((a, b) => compareAscii(a.timestamp, b.timestamp) || compareAscii(a.id, b.id));
  return entries;
}

function sanitizeEntry(entry: AnnotationHistoryEntry): AnnotationHistoryEntry {
  const clean: AnnotationHistoryEntry = {
    id: entry.id,
    kind: entry.kind,
    target: entry.target,
    oldValue: entry.oldValue === undefined ? null : entry.oldValue,
    newValue: entry.newValue === undefined ? null : entry.newValue,
    timestamp: entry.timestamp,
  };
  if (typeof entry.author === 'string' && entry.author.trim().length > 0) {
    clean.author = entry.author.trim();
  }
  if (typeof entry.note === 'string' && entry.note.trim().length > 0) {
    clean.note = entry.note.trim();
  }
  return clean;
}

function parseHistoryEntry(key: string, value: unknown): AnnotationHistoryEntry | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.kind !== 'string' || !VALID_HISTORY_KINDS.has(value.kind)) return null;
  if (typeof value.target !== 'string' || value.target.trim().length === 0) return null;
  if (typeof value.timestamp !== 'string' || value.timestamp.trim().length === 0) return null;

  const id = typeof value.id === 'string' && value.id.trim().length > 0 ? value.id : key;
  if (!id.trim()) return null;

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

  return entry;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
