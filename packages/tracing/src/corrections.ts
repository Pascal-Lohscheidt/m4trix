import { isPlainObject } from './annotation-merge.js';
import {
  type AnnotationHistoryEntry,
  createHistoryEntry,
  historyAnnotationPatch,
} from './audit-history.js';
import {
  BUILTIN_PII_GROUP_NAME,
  effectiveLabel,
  LABELS_ANNOTATION_KEY,
  readLabels,
} from './labels.js';
import type { TraceAnnotation } from './types.js';

export const CORRECTION_ANNOTATION_KEY = 'correction' as const;

export type CorrectedToolCall = {
  id?: string;
  name: string;
  args: unknown;
};

export type CorrectedOutput = {
  text?: string;
  content?: unknown[];
  toolCalls?: CorrectedToolCall[];
  stopReason?: string;
};

export type TraceCorrection = {
  outputRef: string;
  author: string;
  createdAt: string;
  note?: string;
};

export type AddCorrectionInput = {
  traceId: string;
  runId: string;
  output: CorrectedOutput;
  author: string;
  note?: string;
};

export type CorrectionPatchInput = {
  outputRef: string;
  author: string;
  note?: string;
};

export function correctionPayloadPath(traceId: string, runId: string, id: string): string {
  const cleanTraceId = traceId.trim();
  if (!cleanTraceId) throw new Error('traceId must not be empty');

  const cleanRunId = runId.trim();
  if (!cleanRunId) throw new Error('runId must not be empty');

  const cleanId = id.trim();
  if (!cleanId) throw new Error('Correction id must not be empty');

  return `traces/${cleanTraceId}/payloads/${cleanRunId}/correction-${cleanId}.json`;
}

/**
 * Builds an atomic deep-merge annotation patch that:
 * - replaces `annotation.correction` (setting absent `note` to `null` so prior notes do not linger),
 * - resets `annotation.labels.pii` to `'unreviewed'`, and
 * - appends audit history entries for the correction and (when prior effective `pii` was not
 *   `'unreviewed'`) for the automatic PII reset.
 */
export function correctionAnnotationPatch(
  input: CorrectionPatchInput,
  existingAnnotation?: TraceAnnotation,
  now = new Date(),
): TraceAnnotation {
  const outputRef = input.outputRef.trim();
  if (!outputRef) {
    throw new Error('Correction outputRef must not be empty');
  }

  const author = input.author.trim();
  if (!author) {
    throw new Error('Correction author must not be empty');
  }

  const note = input.note?.trim() || undefined;
  const createdAt = now.toISOString();

  const previousCorrection = readCorrection(existingAnnotation);
  const nextCorrection: TraceCorrection = {
    outputRef,
    author,
    createdAt,
    ...(note ? { note } : {}),
  };

  const historyEntries: AnnotationHistoryEntry[] = [
    createHistoryEntry(
      {
        kind: 'correction',
        target: CORRECTION_ANNOTATION_KEY,
        oldValue: previousCorrection ?? null,
        newValue: nextCorrection,
        author,
        note,
      },
      now,
    ),
  ];

  const previousPii = effectiveLabel(readLabels(existingAnnotation), BUILTIN_PII_GROUP_NAME);
  if (previousPii !== 'unreviewed') {
    historyEntries.push(
      createHistoryEntry(
        {
          kind: 'label',
          target: BUILTIN_PII_GROUP_NAME,
          oldValue: previousPii ?? null,
          newValue: 'unreviewed',
          author,
          note: 'Reset PII status after output correction',
        },
        now,
      ),
    );
  }

  return {
    [CORRECTION_ANNOTATION_KEY]: {
      outputRef,
      author,
      createdAt,
      note: note ?? null,
    },
    [LABELS_ANNOTATION_KEY]: {
      [BUILTIN_PII_GROUP_NAME]: 'unreviewed',
    },
    ...historyAnnotationPatch(historyEntries),
  };
}

/** Reads a well-formed correction record from an annotation, stripping null fields. */
export function readCorrection(annotation?: TraceAnnotation): TraceCorrection | undefined {
  const raw = annotation?.[CORRECTION_ANNOTATION_KEY];
  if (!isPlainObject(raw)) return undefined;

  if (
    typeof raw.outputRef !== 'string' ||
    raw.outputRef.trim().length === 0 ||
    typeof raw.author !== 'string' ||
    raw.author.trim().length === 0 ||
    typeof raw.createdAt !== 'string' ||
    raw.createdAt.trim().length === 0
  ) {
    return undefined;
  }

  const correction: TraceCorrection = {
    outputRef: raw.outputRef,
    author: raw.author,
    createdAt: raw.createdAt,
  };

  if (typeof raw.note === 'string' && raw.note.length > 0) {
    correction.note = raw.note;
  }

  return correction;
}
