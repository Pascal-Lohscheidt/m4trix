import type {
  AnnotationHistoryEntry,
  AnnotationHistoryKind,
  CorrectedOutput,
  CorrectedToolCall,
  DatasetExportFormat,
  DatasetExportRejection,
  DatasetOverview,
  ExportDatasetResult,
  LabelValue,
  ModelCall,
  PayloadBlobRef,
  PiiLabel,
  ProjectTagGroupsConfig,
  StoredMediaBlob,
  TagGroupDefinition,
  TraceCorrection,
  TraceLabels,
  TruncatedPayloadFlags,
} from '@m4trix/tracing';

export type {
  AnnotationHistoryEntry,
  AnnotationHistoryKind,
  CorrectedOutput,
  CorrectedToolCall,
  DatasetExportFormat,
  DatasetExportRejection,
  DatasetOverview,
  ExportDatasetResult,
  LabelValue,
  ModelCall,
  PayloadBlobRef,
  PiiLabel,
  ProjectTagGroupsConfig,
  StoredMediaBlob,
  TagGroupDefinition,
  TraceCorrection,
  TraceLabels,
  TruncatedPayloadFlags,
};

export type TraceMetadata = Record<string, string | number | boolean>;
export type TraceAnnotation = Record<string, unknown>;
export type TraceAgentRef = { name: string; runId: string };

export type TraceRow = {
  traceId: string;
  name: string;
  status: string;
  startTime: string;
  runCount: number;
  projectId?: string;
  tags?: string[];
  hasTruncatedPayloads?: boolean;
  keep?: boolean;
  metadata?: TraceMetadata;
  annotation?: TraceAnnotation;
};

export type RunNode = {
  runId: string;
  parentRunId?: string;
  name: string;
  type: string;
  agent?: TraceAgentRef;
  status: string;
  startTime: string;
  endTime?: string;
  latencyMs?: number;
  model?: string;
  tokens?: { input: number; output: number; cached?: number };
  costUsd?: number;
  error?: { message: string; type?: string };
  tags?: string[];
  inputRef?: string;
  outputRef?: string;
  truncated?: TruncatedPayloadFlags;
  metadata?: TraceMetadata;
  annotation?: TraceAnnotation;
  children: RunNode[];
};

export type TraceTree = {
  trace: TraceRow;
  root: RunNode;
};

/** Sentinel filter value matching traces with no explicit label in the chosen group. */
export const UNLABELED_FILTER_VALUE = '__unlabeled__' as const;

export type TraceFilters = {
  env: string;
  status: string;
  projectId: string;
  query: string;
  labelGroup: string;
  labelValue: string;
  onlyTruncated: boolean;
  onlyKept: boolean;
};

export const DEFAULT_TRACE_FILTERS: TraceFilters = {
  env: '',
  status: '',
  projectId: '',
  query: '',
  labelGroup: '',
  labelValue: '',
  onlyTruncated: false,
  onlyKept: false,
};
