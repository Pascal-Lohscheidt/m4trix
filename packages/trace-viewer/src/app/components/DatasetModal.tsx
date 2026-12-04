import { Switch, SwitchGroup, SwitchLabel } from '@headlessui/react';
import {
  ArrowsClockwiseIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CopyIcon,
  DownloadSimpleIcon,
  ExportIcon,
  FingerprintIcon,
  ListChecksIcon,
  LockSimpleIcon,
  PlusIcon,
  RobotIcon,
  ShieldWarningIcon,
  TagIcon,
  TrashIcon,
  WarningIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { client } from '../api/client';
import {
  BUILTIN_PII_GROUP_NAME,
  BUILTIN_PII_TAG_GROUP,
  downloadTextFile,
  loadSavedAuthor,
} from '../lib/curation';
import { cx, formatTimestamp } from '../lib/viewer';
import {
  type DatasetExportFormat,
  type DatasetExportRejection,
  type DatasetOverview,
  type ExportDatasetResult,
  type ProjectTagGroupsConfig,
  type TagGroupDefinition,
  type TraceFilters,
  type TraceRow,
  UNLABELED_FILTER_VALUE,
} from '../types';
import { Segmented } from './ui/Segmented';

export type DatasetWorkspaceProps = {
  traces: readonly TraceRow[];
  filters: TraceFilters;
  selectedTraceId: string | null;
  projectId?: string;
  tagGroups: readonly TagGroupDefinition[];
  tagGroupsConfig: ProjectTagGroupsConfig | null;
  savingTagGroups: boolean;
  onSaveTagGroups: (
    groups: TagGroupDefinition[],
    updatedBy?: string,
  ) => Promise<ProjectTagGroupsConfig>;
  onOpenReview?: () => void;
  onOpenInTraces?: (traceId: string, runId?: string | null) => void;
};

type ScopeMode = 'project' | 'filtered' | 'selected';
type PreviewTab = 'jsonl' | 'manifest';

const MAX_EXPLICIT_TRACE_IDS = 500;
const DEFAULT_QUERY_LIMIT = 2000;
const MAX_PREVIEW_LINES = 50;

type DatasetScopeQuery = {
  traceIds?: string[];
  projectId?: string;
  status?: 'running' | 'success' | 'error' | 'cancelled';
  labels?: Record<string, string | string[] | null>;
  hasTruncatedPayloads?: boolean;
  keep?: boolean;
  limit?: number;
};

function isValidTraceStatus(
  status: string,
): status is 'running' | 'success' | 'error' | 'cancelled' {
  return (
    status === 'running' || status === 'success' || status === 'error' || status === 'cancelled'
  );
}

function buildScopeQuery(
  scope: ScopeMode,
  options: {
    filters: TraceFilters;
    filteredTraceIds: string[];
    selectedTraceId: string | null;
    projectId?: string;
  },
): { query: DatasetScopeQuery | null; truncatedClientScope: boolean } {
  if (scope === 'selected') {
    if (!options.selectedTraceId) return { query: null, truncatedClientScope: false };
    return { query: { traceIds: [options.selectedTraceId] }, truncatedClientScope: false };
  }

  if (scope === 'project') {
    return {
      query: {
        ...(options.projectId ? { projectId: options.projectId } : {}),
        limit: DEFAULT_QUERY_LIMIT,
      },
      truncatedClientScope: false,
    };
  }

  // Filtered traces scope:
  // When client-only filters (env or search query) are active, send bounded traceIds (<= 500).
  // Otherwise forward server-side filter params so >500 matching traces paginate cleanly.
  const hasClientOnlyFilter = Boolean(options.filters.env || options.filters.query.trim());
  if (hasClientOnlyFilter) {
    if (options.filteredTraceIds.length === 0) {
      return { query: null, truncatedClientScope: false };
    }
    return {
      query: { traceIds: options.filteredTraceIds.slice(0, MAX_EXPLICIT_TRACE_IDS) },
      truncatedClientScope: options.filteredTraceIds.length > MAX_EXPLICIT_TRACE_IDS,
    };
  }

  const labels: Record<string, string | string[] | null> | undefined =
    options.filters.labelGroup && options.filters.labelValue
      ? {
          [options.filters.labelGroup]:
            options.filters.labelValue === UNLABELED_FILTER_VALUE
              ? null
              : options.filters.labelValue,
        }
      : undefined;

  return {
    query: {
      ...(options.filters.projectId ? { projectId: options.filters.projectId } : {}),
      ...(isValidTraceStatus(options.filters.status) ? { status: options.filters.status } : {}),
      ...(labels ? { labels } : {}),
      ...(options.filters.onlyTruncated ? { hasTruncatedPayloads: true } : {}),
      ...(options.filters.onlyKept ? { keep: true } : {}),
      limit: DEFAULT_QUERY_LIMIT,
    },
    truncatedClientScope: false,
  };
}

function extractExportRejections(error: unknown): DatasetExportRejection[] | null {
  if (typeof error !== 'object' || error === null || !('data' in error)) return null;
  const data = (error as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null || !('exportRejections' in data)) return null;
  const rejections = (data as { exportRejections?: unknown }).exportRejections;
  return Array.isArray(rejections) && rejections.length > 0
    ? (rejections as DatasetExportRejection[])
    : null;
}

const EXPORT_FORMATS: Array<{
  value: DatasetExportFormat;
  label: string;
  description: string;
}> = [
  {
    value: 'neutral-jsonl',
    label: 'Neutral JSONL',
    description: 'Provider-agnostic ModelCall records with full metadata & labels.',
  },
  {
    value: 'openai-sft-jsonl',
    label: 'OpenAI SFT JSONL',
    description: 'Chat Completions fine-tuning format (messages + tools).',
  },
  {
    value: 'anthropic-sft-jsonl',
    label: 'Anthropic SFT JSONL',
    description: 'Messages API training format with content blocks.',
  },
  {
    value: 'bedrock-sft-jsonl',
    label: 'Bedrock SFT JSONL',
    description: 'AWS Bedrock Converse fine-tuning schema.',
  },
  {
    value: 'preference-jsonl',
    label: 'Preference JSONL (DPO)',
    description: 'Chosen/rejected pairs built from human output corrections.',
  },
];

const SUGGESTED_TAG_GROUPS: TagGroupDefinition[] = [
  {
    name: 'quality',
    values: ['good', 'bad', 'needs_edit'],
    multiple: false,
    description: 'Overall response quality rating.',
  },
  {
    name: 'split',
    values: ['train', 'val', 'eval', 'holdout'],
    multiple: false,
    description: 'Dataset split assignment.',
  },
  {
    name: 'task',
    values: [],
    multiple: false,
    description: 'Task or workflow category (free text).',
  },
  {
    name: 'language',
    values: ['en', 'de', 'fr', 'es', 'ja'],
    multiple: false,
    description: 'Primary conversation language.',
  },
  {
    name: 'issue',
    values: ['hallucination', 'wrong_tool', 'format_error', 'incomplete', 'unsafe'],
    multiple: true,
    description: 'Failure modes or defect tags (multi-select).',
  },
];

function formatNumber(value: number): string {
  return value.toLocaleString();
}

export function DatasetWorkspace({
  traces,
  filters,
  selectedTraceId,
  projectId,
  tagGroups,
  tagGroupsConfig,
  savingTagGroups,
  onSaveTagGroups,
  onOpenReview,
  onOpenInTraces,
}: DatasetWorkspaceProps): ReactNode {
  const [scope, setScope] = useState<ScopeMode>('filtered');
  const [selectedAgent, setSelectedAgent] = useState<string>('');
  const [customAgentInput, setCustomAgentInput] = useState<string>('');
  const [knownAgents, setKnownAgents] = useState<Record<string, number>>({});
  const [format, setFormat] = useState<DatasetExportFormat>('openai-sft-jsonl');
  const [useCorrection, setUseCorrection] = useState(true);
  const [inlineMedia, setInlineMedia] = useState(false);
  const [skipIneligible, setSkipIneligible] = useState(false);
  const [tagGroupsOpen, setTagGroupsOpen] = useState(false);

  const [overview, setOverview] = useState<DatasetOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewErr, setOverviewErr] = useState<string | null>(null);
  const overviewRequestIdRef = useRef(0);

  const [exporting, setExporting] = useState(false);
  const [exportErr, setExportErr] = useState<string | null>(null);
  const [exportRejections, setExportRejections] = useState<DatasetExportRejection[] | null>(null);
  const [result, setResult] = useState<ExportDatasetResult | null>(null);
  const [previewTab, setPreviewTab] = useState<PreviewTab>('jsonl');
  const [copiedSha, setCopiedSha] = useState(false);
  const [copiedPreview, setCopiedPreview] = useState(false);

  const filteredTraceIds = useMemo(() => traces.map((t) => t.traceId), [traces]);

  useEffect(() => {
    if (scope === 'selected' && !selectedTraceId) {
      setScope('filtered');
    }
  }, [scope, selectedTraceId]);

  const { query: scopeQuery, truncatedClientScope } = useMemo(
    () =>
      buildScopeQuery(scope, {
        filters,
        filteredTraceIds,
        selectedTraceId,
        projectId,
      }),
    [filteredTraceIds, filters, projectId, scope, selectedTraceId],
  );

  const loadOverview = useCallback(async () => {
    const requestId = ++overviewRequestIdRef.current;
    if (!scopeQuery) {
      setOverview({
        totalCalls: 0,
        exportEligibleCalls: 0,
        truncatedCalls: 0,
        correctedCalls: 0,
        duplicateInputCount: 0,
        duplicateInputGroups: [],
        tokens: { input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0, total: 0 },
        byLabel: {},
        byAgent: {},
      });
      setKnownAgents({});
      setOverviewErr(null);
      setLoadingOverview(false);
      return;
    }

    setLoadingOverview(true);
    setOverviewErr(null);
    try {
      const res = await client.traces.datasetOverview.query({
        ...scopeQuery,
        ...(selectedAgent ? { agent: selectedAgent } : {}),
      });
      if (requestId !== overviewRequestIdRef.current) return;
      setOverview(res);
      if (!selectedAgent) {
        setKnownAgents(res.byAgent);
      } else {
        setKnownAgents((prev) => ({ ...prev, ...res.byAgent }));
      }
    } catch (e) {
      if (requestId !== overviewRequestIdRef.current) return;
      setOverviewErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (requestId === overviewRequestIdRef.current) {
        setLoadingOverview(false);
      }
    }
  }, [scopeQuery, selectedAgent]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleExport = useCallback(async () => {
    if (!scopeQuery) return;
    setExporting(true);
    setExportErr(null);
    setExportRejections(null);
    setResult(null);
    try {
      const res = await client.traces.exportDataset.mutate({
        ...scopeQuery,
        ...(selectedAgent ? { agent: selectedAgent } : {}),
        format,
        useCorrection,
        skipIneligible,
        inlineMedia,
      });
      setResult(res);
      setPreviewTab('jsonl');
    } catch (e) {
      setExportRejections(extractExportRejections(e));
      setExportErr(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  }, [format, inlineMedia, scopeQuery, selectedAgent, skipIneligible, useCorrection]);

  const handleSelectAgent = useCallback((agentName: string) => {
    const trimmed = agentName.trim();
    setSelectedAgent(trimmed);
    setCustomAgentInput('');
  }, []);

  const handleToggleAgent = useCallback((agentName: string) => {
    setSelectedAgent((prev) => (prev === agentName ? '' : agentName));
    setCustomAgentInput('');
  }, []);

  const handleCustomAgentSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmed = customAgentInput.trim();
      setSelectedAgent(trimmed);
      if (!trimmed) {
        setCustomAgentInput('');
      }
    },
    [customAgentInput],
  );

  const handleCopySha = useCallback(() => {
    if (!result) return;
    void navigator.clipboard?.writeText(result.manifest.sha256);
    setCopiedSha(true);
    window.setTimeout(() => setCopiedSha(false), 1800);
  }, [result]);

  const manifestJson = useMemo(
    () => (result ? JSON.stringify(result.manifest, null, 2) : ''),
    [result],
  );

  const jsonlPreview = useMemo(() => {
    if (!result) return { text: '', totalLines: 0, truncated: false };
    const lines = result.jsonl ? result.jsonl.split('\n') : [];
    const nonEmptyCount = lines.filter((line) => line.length > 0).length;
    if (lines.length <= MAX_PREVIEW_LINES) {
      return { text: result.jsonl, totalLines: nonEmptyCount, truncated: false };
    }
    return {
      text: lines.slice(0, MAX_PREVIEW_LINES).join('\n'),
      totalLines: nonEmptyCount,
      truncated: true,
    };
  }, [result]);

  const handleCopyPreviewContent = useCallback(() => {
    if (!result) return;
    const text = previewTab === 'jsonl' ? result.jsonl : manifestJson;
    void navigator.clipboard?.writeText(text);
    setCopiedPreview(true);
    window.setTimeout(() => setCopiedPreview(false), 1800);
  }, [manifestJson, previewTab, result]);

  const labelGroups = useMemo(() => {
    if (!overview) return [];
    const standardOrder = ['pii', 'quality', 'split', 'task', 'language'];
    const keys = Object.keys(overview.byLabel);
    const ordered = [
      ...standardOrder.filter((k) => keys.includes(k)),
      ...keys.filter((k) => !standardOrder.includes(k)).sort(),
    ];
    return ordered
      .map((name) => ({ name, counts: overview.byLabel[name] ?? {} }))
      .filter((entry) => Object.keys(entry.counts).length > 0);
  }, [overview]);

  const knownAgentEntries = useMemo(
    () => Object.entries(knownAgents).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    [knownAgents],
  );

  const overviewAgentEntries = useMemo(
    () =>
      overview
        ? Object.entries(overview.byAgent).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        : [],
    [overview],
  );

  const hasCustomSelectedAgent = Boolean(selectedAgent && !(selectedAgent in knownAgents));

  const structuredReasonSet = useMemo(() => {
    if (!exportRejections) return null;
    return new Set(exportRejections.flatMap((item) => item.reasons));
  }, [exportRejections]);

  const hasPiiRejection = structuredReasonSet
    ? structuredReasonSet.has('pii_not_approved')
    : Boolean(exportErr?.includes('pii_not_approved'));
  const hasTruncatedRejection = structuredReasonSet
    ? structuredReasonSet.has('truncated')
    : Boolean(exportErr?.includes('truncated'));
  const hasMissingCorrectionRejection = structuredReasonSet
    ? structuredReasonSet.has('missing_correction')
    : Boolean(exportErr?.includes('missing_correction'));

  const isPiiOrTruncatedBlock =
    (exportRejections !== null && exportRejections.length > 0) ||
    (exportErr != null &&
      (hasPiiRejection ||
        hasTruncatedRejection ||
        hasMissingCorrectionRejection ||
        exportErr.includes('refused')));

  const scopeOptions: Array<{ key: ScopeMode; label: string; detail: string; disabled?: boolean }> =
    [
      {
        key: 'project',
        label: projectId ? `All in ${projectId}` : 'All traces',
        detail: `Up to ${formatNumber(DEFAULT_QUERY_LIMIT)} traces`,
      },
      {
        key: 'filtered',
        label: 'Filtered traces',
        detail: `${formatNumber(filteredTraceIds.length)} matching active filters`,
      },
      {
        key: 'selected',
        label: 'Selected trace',
        detail: selectedTraceId ? selectedTraceId : 'Select a trace first',
        disabled: !selectedTraceId,
      },
    ];

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-[var(--surface-canvas)]">
      {/* Left configuration rail */}
      <aside className="flex w-[340px] shrink-0 flex-col gap-5 overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--surface-panel)] p-4">
        {/* Scope selector */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold text-zinc-200">Scope</h2>
            <span className="font-mono text-[10px] text-zinc-500">{projectId || '_default'}</span>
          </div>
          <fieldset className="m-0 space-y-1.5 border-0 p-0">
            <legend className="sr-only">Dataset scope</legend>
            {scopeOptions.map((option) => {
              const active = scope === option.key;
              return (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={active}
                  disabled={option.disabled}
                  onClick={() => setScope(option.key)}
                  className={cx(
                    'flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                    active
                      ? 'border-indigo-400/45 bg-indigo-500/15 text-indigo-50'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-well)] text-zinc-300 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]',
                  )}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium">{option.label}</div>
                    <div className="truncate font-mono text-[10px] text-zinc-500">
                      {option.detail}
                    </div>
                  </div>
                  <span
                    aria-hidden="true"
                    className={cx(
                      'h-2 w-2 shrink-0 rounded-full',
                      active ? 'bg-indigo-400' : 'bg-[var(--border-strong)]',
                    )}
                  />
                </button>
              );
            })}
          </fieldset>
        </section>

        {/* Agent filter */}
        <section className="space-y-2 border-t border-[var(--border-muted)] pt-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
              <RobotIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-indigo-400" />
              Agent filter
            </h2>
            {selectedAgent ? (
              <button
                type="button"
                onClick={() => handleSelectAgent('')}
                className="inline-flex items-center gap-0.5 text-[10px] font-medium text-indigo-300 transition-colors hover:text-indigo-200"
              >
                <XIcon aria-hidden="true" weight="bold" className="h-2.5 w-2.5" />
                Clear
              </button>
            ) : knownAgentEntries.length > 0 ? (
              <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
                {knownAgentEntries.length} {knownAgentEntries.length === 1 ? 'agent' : 'agents'}
              </span>
            ) : null}
          </div>

          <fieldset className="m-0 flex flex-wrap gap-1.5 border-0 p-0">
            <legend className="sr-only">Filter by agent</legend>
            <button
              type="button"
              aria-pressed={!selectedAgent}
              onClick={() => handleSelectAgent('')}
              className={cx(
                'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors',
                !selectedAgent
                  ? 'border-indigo-400/45 bg-indigo-500/15 text-indigo-50'
                  : 'border-[var(--border-subtle)] bg-[var(--surface-well)] text-zinc-300 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]',
              )}
            >
              All agents
            </button>
            {knownAgentEntries.map(([agentName, count]) => {
              const active = selectedAgent === agentName;
              return (
                <button
                  key={agentName}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleToggleAgent(agentName)}
                  className={cx(
                    'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors',
                    active
                      ? 'border-indigo-400/45 bg-indigo-500/15 font-medium text-indigo-50'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-well)] text-zinc-300 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]',
                  )}
                >
                  <span className="truncate font-mono">{agentName}</span>
                  <span
                    className={cx(
                      'shrink-0 font-mono text-[10px] tabular-nums',
                      active ? 'text-indigo-200' : 'text-zinc-500',
                    )}
                  >
                    {formatNumber(count)}
                  </span>
                </button>
              );
            })}
            {hasCustomSelectedAgent && (
              <button
                type="button"
                aria-pressed
                onClick={() => handleSelectAgent('')}
                title="Click to clear custom agent filter"
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-indigo-400/45 bg-indigo-500/15 px-2 py-1 font-mono text-[11px] font-medium text-indigo-50 transition-colors hover:bg-indigo-500/20"
              >
                <span className="truncate">{selectedAgent}</span>
                <XIcon
                  aria-hidden="true"
                  weight="bold"
                  className="h-3 w-3 shrink-0 text-indigo-300"
                />
              </button>
            )}
          </fieldset>

          <form onSubmit={handleCustomAgentSubmit} className="flex items-center gap-1.5">
            <input
              type="text"
              value={customAgentInput}
              onChange={(e) => setCustomAgentInput(e.target.value)}
              placeholder="Custom agent name…"
              aria-label="Filter by custom agent name"
              className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-well)] px-2.5 py-1 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-500 focus:border-indigo-500/60"
            />
            <button
              type="submit"
              disabled={!customAgentInput.trim() || customAgentInput.trim() === selectedAgent}
              className="glass-chip shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:text-zinc-50 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Apply
            </button>
          </form>
        </section>

        {/* Export format */}
        <section className="space-y-2 border-t border-[var(--border-muted)] pt-4">
          <h2 className="text-xs font-semibold text-zinc-200">Export format</h2>
          <fieldset className="m-0 space-y-1.5 border-0 p-0">
            <legend className="sr-only">Export format</legend>
            {EXPORT_FORMATS.map((option) => {
              const active = format === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFormat(option.value)}
                  className={cx(
                    'w-full rounded-md border px-3 py-2 text-left transition-colors',
                    active
                      ? 'border-indigo-400/45 bg-indigo-500/15 text-indigo-50'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-well)] text-zinc-300 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium">{option.label}</span>
                    <span className="font-mono text-[10px] text-zinc-500">{option.value}</span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
                    {option.description}
                  </p>
                </button>
              );
            })}
          </fieldset>
        </section>

        {/* Options */}
        <section className="space-y-2 border-t border-[var(--border-muted)] pt-4">
          <h2 className="text-xs font-semibold text-zinc-200">Options</h2>
          <SwitchGroup as="div" className="glass-well space-y-3 rounded-lg p-3">
            <ToggleRow
              label="Use human corrections"
              description="Prefer corrected outputs when available."
              checked={useCorrection}
              onChange={setUseCorrection}
            />
            <ToggleRow
              label="Inline media blobs"
              description="Embed base64 image/PDF blobs into JSONL."
              checked={inlineMedia}
              onChange={setInlineMedia}
            />
            <ToggleRow
              label="Include tool outputs"
              description="Joined tool run results are always included in exports."
              checked
              disabled
              onChange={() => undefined}
            />
            <ToggleRow
              label="Skip ineligible calls"
              description="Omit unreviewed, PII, truncated, or uncorrected calls."
              checked={skipIneligible}
              onChange={setSkipIneligible}
            />
          </SwitchGroup>
        </section>

        {/* Export & Download actions */}
        <section className="space-y-2.5 border-t border-[var(--border-muted)] pt-4">
          <button
            type="button"
            disabled={exporting || !scopeQuery}
            onClick={() => void handleExport()}
            className="btn-primary inline-flex w-full items-center justify-center gap-1.5 rounded-md px-4 py-2 text-xs font-medium whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ExportIcon aria-hidden="true" weight="bold" className="h-4 w-4" />
            {exporting ? 'Exporting…' : 'Export JSONL'}
          </button>

          {result && (
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() =>
                  downloadTextFile('dataset.jsonl', result.jsonl, 'application/x-ndjson')
                }
                className="glass-chip inline-flex items-center justify-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-medium text-zinc-100 hover:text-zinc-50"
              >
                <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                dataset.jsonl
              </button>
              <button
                type="button"
                onClick={() => downloadTextFile('manifest.json', manifestJson, 'application/json')}
                className="glass-chip inline-flex items-center justify-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-medium text-zinc-100 hover:text-zinc-50"
              >
                <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                manifest.json
              </button>
            </div>
          )}

          <div className="flex items-start gap-1.5 text-[11px] leading-snug text-zinc-500">
            <WarningIcon
              aria-hidden="true"
              weight="fill"
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
            />
            <span>
              Guard requires <code className="font-mono text-zinc-300">pii</code> ={' '}
              <code className="font-mono text-emerald-300">freeOfPII</code> or{' '}
              <code className="font-mono text-sky-300">redacted</code> and non-truncated payloads.
            </span>
          </div>
        </section>

        {/* Collapsible Tag Groups editor */}
        <section className="border-t border-[var(--border-muted)] pt-4">
          <button
            type="button"
            aria-expanded={tagGroupsOpen}
            onClick={() => setTagGroupsOpen((prev) => !prev)}
            className="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left transition-colors hover:text-zinc-50"
          >
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
              {tagGroupsOpen ? (
                <CaretDownIcon
                  aria-hidden="true"
                  weight="bold"
                  className="h-3.5 w-3.5 text-zinc-400"
                />
              ) : (
                <CaretRightIcon
                  aria-hidden="true"
                  weight="bold"
                  className="h-3.5 w-3.5 text-zinc-400"
                />
              )}
              <TagIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-indigo-400" />
              <span>Tag groups</span>
            </span>
            <span className="rounded-full bg-[var(--surface-active)] px-2 py-0.5 font-mono text-[10px] text-zinc-400 tabular-nums">
              {tagGroups.length}
            </span>
          </button>

          {tagGroupsOpen && (
            <div className="mt-3">
              <TagGroupsEditor
                tagGroups={tagGroups}
                config={tagGroupsConfig}
                saving={savingTagGroups}
                onSave={onSaveTagGroups}
              />
            </div>
          )}
        </section>
      </aside>

      {/* Right full-height overview & export output area */}
      <main className="min-h-0 flex-1 overflow-y-auto p-5">
        <div className="mx-auto max-w-5xl space-y-5">
          {/* Overview header */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-sm font-semibold text-zinc-50">Dataset readiness</h1>
                {selectedAgent && (
                  <button
                    type="button"
                    onClick={() => handleSelectAgent('')}
                    title="Click to clear agent filter"
                    className="inline-flex items-center gap-1 rounded-full border border-indigo-400/35 bg-indigo-500/12 px-2 py-0.5 font-mono text-[11px] font-medium text-indigo-200 transition-colors hover:bg-indigo-500/20"
                  >
                    <RobotIcon
                      aria-hidden="true"
                      weight="bold"
                      className="h-3 w-3 shrink-0 text-indigo-300"
                    />
                    {selectedAgent}
                    <XIcon aria-hidden="true" weight="bold" className="h-2.5 w-2.5 shrink-0" />
                  </button>
                )}
              </div>
              <p className="mt-0.5 text-xs text-zinc-500">
                Inspect export eligibility, label coverage, duplicate inputs, and JSONL output for
                the selected scope.
              </p>
            </div>
            <button
              type="button"
              disabled={loadingOverview}
              onClick={() => void loadOverview()}
              className="glass-chip inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs text-zinc-300 hover:text-zinc-50 disabled:opacity-50"
            >
              <ArrowsClockwiseIcon
                aria-hidden="true"
                weight="bold"
                className={cx('h-3.5 w-3.5', loadingOverview && 'animate-spin')}
              />
              Refresh
            </button>
          </div>

          {truncatedClientScope && (
            <div className="rounded-lg bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-200 ring-1 ring-amber-400/25">
              Client-side search/env filter matched more than {MAX_EXPLICIT_TRACE_IDS} traces;
              querying the first {MAX_EXPLICIT_TRACE_IDS}. Clear the search/env filter to query up
              to {DEFAULT_QUERY_LIMIT} traces server-side.
            </div>
          )}

          {overviewErr && (
            <div className="rounded-lg bg-rose-500/10 p-3.5 text-xs text-rose-300 ring-1 ring-rose-400/20">
              {overviewErr}
            </div>
          )}

          {/* Structured export rejections / guard refusal banner (M8) */}
          {exportErr && (
            <div className="rounded-lg border border-rose-400/30 bg-rose-500/12 p-4 text-xs text-rose-100">
              <div className="flex items-start gap-2.5">
                <ShieldWarningIcon
                  aria-hidden="true"
                  weight="fill"
                  className="mt-0.5 h-5 w-5 shrink-0 text-rose-400"
                />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-rose-50">
                      {isPiiOrTruncatedBlock ? 'Export blocked by safety guard' : 'Export failed'}
                    </span>
                    {hasPiiRejection && onOpenReview && (
                      <button
                        type="button"
                        onClick={onOpenReview}
                        className="inline-flex items-center gap-1 rounded-md border border-rose-300/30 bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium text-rose-50 transition-colors hover:bg-rose-500/30"
                      >
                        <ListChecksIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                        Review PII labels
                      </button>
                    )}
                  </div>
                  <div className="font-mono text-[11px] break-words text-rose-200">{exportErr}</div>
                  {exportRejections && exportRejections.length > 0 && (
                    <div className="rounded-lg border border-rose-400/20 bg-[var(--surface-well)] p-2.5 text-[11px]">
                      <div className="mb-1 font-medium text-rose-100">
                        Rejected calls ({exportRejections.length})
                      </div>
                      <ul className="m-0 max-h-40 list-none space-y-1 overflow-y-auto p-0 font-mono text-[10px]">
                        {exportRejections.slice(0, 25).map((item) => (
                          <li
                            key={`${item.sourceTraceId}-${item.sourceRunId}`}
                            className="flex items-center justify-between gap-2"
                          >
                            {onOpenInTraces ? (
                              <button
                                type="button"
                                onClick={() => onOpenInTraces(item.sourceTraceId, item.sourceRunId)}
                                className="truncate text-left text-rose-200/85 underline decoration-rose-300/30 underline-offset-2 hover:text-rose-50"
                              >
                                {item.sourceTraceId} / {item.sourceRunId}
                              </button>
                            ) : (
                              <span className="truncate text-rose-200/80">
                                {item.sourceTraceId} / {item.sourceRunId}
                              </span>
                            )}
                            <span className="shrink-0 text-rose-300">
                              {item.reasons.join(', ')}
                            </span>
                          </li>
                        ))}
                        {exportRejections.length > 25 && (
                          <li className="text-rose-200/60">
                            …and {exportRejections.length - 25} more
                          </li>
                        )}
                      </ul>
                    </div>
                  )}
                  {isPiiOrTruncatedBlock && (
                    <ul className="m-0 list-disc space-y-0.5 pl-4 text-[11px] text-rose-200/85">
                      {hasPiiRejection && (
                        <li>
                          One or more calls have <code>pii</code> set to <code>unreviewed</code> or{' '}
                          <code>containsPII</code>. Use Review Mode to approve PII status first.
                        </li>
                      )}
                      {hasTruncatedRejection && (
                        <li>
                          One or more calls have truncated payloads and cannot be exported cleanly.
                        </li>
                      )}
                      {hasMissingCorrectionRejection && (
                        <li>
                          Preference JSONL requires a human output correction on every exported
                          call.
                        </li>
                      )}
                      <li>
                        Or enable <strong>Skip ineligible calls</strong> in the left rail to export
                        only eligible records and record skipped calls in <code>manifest.json</code>
                        .
                      </li>
                    </ul>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Export output + live JSONL / Manifest preview */}
          {result && (
            <section className="space-y-3 rounded-lg border border-emerald-400/25 bg-emerald-500/[0.06] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-emerald-100">
                  <CheckCircleIcon
                    aria-hidden="true"
                    weight="fill"
                    className="h-4 w-4 text-emerald-400"
                  />
                  Export ready
                  <span className="rounded-full bg-[var(--surface-active)] px-2 py-0.5 font-mono text-[10px] font-normal text-zinc-300">
                    {format}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile('dataset.jsonl', result.jsonl, 'application/x-ndjson')
                    }
                    className="btn-primary inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap"
                  >
                    <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                    Download dataset.jsonl
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile('manifest.json', manifestJson, 'application/json')
                    }
                    className="glass-chip inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap text-zinc-100 hover:text-zinc-50"
                  >
                    <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                    Download manifest.json
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <div className="glass-well rounded-lg px-3 py-2">
                  <div className="text-[10px] text-zinc-400">Records exported</div>
                  <div className="mt-0.5 font-mono text-base font-semibold text-emerald-200 tabular-nums">
                    {formatNumber(result.manifest.recordCount)}
                  </div>
                </div>
                <div className="glass-well rounded-lg px-3 py-2">
                  <div className="text-[10px] text-zinc-400">Skipped</div>
                  <div className="mt-0.5 font-mono text-base font-semibold text-amber-200 tabular-nums">
                    {formatNumber(result.manifest.skippedCount)}
                  </div>
                </div>
                <div className="glass-well col-span-2 rounded-lg px-3 py-2 sm:col-span-1">
                  <div className="flex items-center justify-between text-[10px] text-zinc-400">
                    <span>SHA-256</span>
                    <button
                      type="button"
                      onClick={handleCopySha}
                      className="inline-flex items-center gap-0.5 text-indigo-400 hover:text-indigo-200"
                    >
                      <CopyIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
                      {copiedSha ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div
                    title={result.manifest.sha256}
                    className="mt-0.5 truncate font-mono text-xs text-zinc-200"
                  >
                    {result.manifest.sha256}
                  </div>
                </div>
              </div>

              {/* Live preview tabs (JSONL + Manifest) */}
              <div className="glass-well overflow-hidden rounded-lg">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-muted)] bg-[var(--surface-panel)] px-3 py-2">
                  <Segmented<PreviewTab>
                    legend="Export preview file"
                    size="sm"
                    value={previewTab}
                    onChange={setPreviewTab}
                    items={[
                      {
                        key: 'jsonl',
                        label: `dataset.jsonl (${formatNumber(jsonlPreview.totalLines)} lines)`,
                      },
                      { key: 'manifest', label: 'manifest.json' },
                    ]}
                  />
                  <button
                    type="button"
                    onClick={handleCopyPreviewContent}
                    className="glass-chip inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11px] font-medium text-zinc-200 hover:text-zinc-50"
                  >
                    <CopyIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
                    {copiedPreview
                      ? 'Copied'
                      : previewTab === 'jsonl'
                        ? 'Copy JSONL'
                        : 'Copy manifest'}
                  </button>
                </div>
                <pre className="m-0 max-h-72 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
                  {previewTab === 'jsonl' ? jsonlPreview.text || '(empty dataset)' : manifestJson}
                </pre>
                {previewTab === 'jsonl' && jsonlPreview.truncated && (
                  <div className="border-t border-[var(--border-muted)] bg-[var(--surface-panel)] px-3 py-1.5 font-mono text-[10px] text-zinc-500">
                    Showing first {MAX_PREVIEW_LINES} of {formatNumber(jsonlPreview.totalLines)}{' '}
                    lines — download or copy for the full file.
                  </div>
                )}
              </div>

              {result.manifest.skipped.length > 0 && (
                <div className="glass-well rounded-lg p-3 text-[11px] text-zinc-300">
                  <div className="mb-1.5 font-medium text-amber-200">
                    Skipped calls ({result.manifest.skipped.length})
                  </div>
                  <ul className="m-0 max-h-32 list-none space-y-1 overflow-y-auto p-0 font-mono text-[10px]">
                    {result.manifest.skipped.slice(0, 25).map((item) => (
                      <li
                        key={`${item.sourceTraceId}-${item.sourceRunId}`}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="truncate text-zinc-400">
                          {item.sourceTraceId} / {item.sourceRunId}
                        </span>
                        <span className="shrink-0 text-amber-300">{item.reasons.join(', ')}</span>
                      </li>
                    ))}
                    {result.manifest.skipped.length > 25 && (
                      <li className="text-zinc-500">
                        …and {result.manifest.skipped.length - 25} more in manifest.json
                      </li>
                    )}
                  </ul>
                </div>
              )}
            </section>
          )}

          {/* Readiness KPIs */}
          {loadingOverview && !overview ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {['calls', 'eligible', 'truncated', 'corrected', 'dupes', 'tokens'].map((slot) => (
                <div
                  key={slot}
                  className="h-20 animate-pulse rounded-lg bg-[var(--surface-hover)]"
                />
              ))}
            </div>
          ) : (
            overview && (
              <>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <MetricTile label="Total model calls" value={formatNumber(overview.totalCalls)} />
                  <MetricTile
                    label="Export-eligible"
                    value={formatNumber(overview.exportEligibleCalls)}
                    accent="emerald"
                    sublabel={
                      overview.totalCalls > 0
                        ? `${Math.round((overview.exportEligibleCalls / overview.totalCalls) * 100)}% of calls`
                        : undefined
                    }
                  />
                  <MetricTile
                    label="Truncated"
                    value={formatNumber(overview.truncatedCalls)}
                    accent={overview.truncatedCalls > 0 ? 'amber' : undefined}
                  />
                  <MetricTile
                    label="Corrected"
                    value={formatNumber(overview.correctedCalls)}
                    accent="indigo"
                  />
                  <MetricTile
                    label="Duplicate inputs"
                    value={formatNumber(overview.duplicateInputCount)}
                    sublabel={
                      overview.duplicateInputGroups.length > 0
                        ? `${overview.duplicateInputGroups.length} duplicate group${overview.duplicateInputGroups.length === 1 ? '' : 's'}`
                        : 'All unique'
                    }
                  />
                  <MetricTile
                    label="Total tokens"
                    value={formatNumber(overview.tokens.total)}
                    sublabel={`${formatNumber(overview.tokens.input)} in · ${formatNumber(overview.tokens.output)} out`}
                  />
                </div>

                {/* Token detail strip when cached / reasoning tokens are present */}
                {(overview.tokens.cached > 0 ||
                  overview.tokens.cacheWrite > 0 ||
                  overview.tokens.reasoning > 0) && (
                  <div className="glass-well flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-lg px-4 py-2.5 font-mono text-xs text-zinc-400 tabular-nums">
                    <span>Input: {formatNumber(overview.tokens.input)}</span>
                    <span>Output: {formatNumber(overview.tokens.output)}</span>
                    {overview.tokens.cached > 0 && (
                      <span>Cached: {formatNumber(overview.tokens.cached)}</span>
                    )}
                    {overview.tokens.cacheWrite > 0 && (
                      <span>Cache write: {formatNumber(overview.tokens.cacheWrite)}</span>
                    )}
                    {overview.tokens.reasoning > 0 && (
                      <span>Reasoning: {formatNumber(overview.tokens.reasoning)}</span>
                    )}
                  </div>
                )}

                {/* Calls by agent distribution */}
                {overviewAgentEntries.length > 0 && (
                  <section>
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-xs font-medium text-zinc-400">Calls by agent</h2>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
                          {overviewAgentEntries.length}{' '}
                          {overviewAgentEntries.length === 1 ? 'agent' : 'agents'}
                        </span>
                        {selectedAgent && (
                          <button
                            type="button"
                            onClick={() => handleSelectAgent('')}
                            className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 transition-colors hover:border-[var(--border-strong)] hover:text-zinc-50"
                          >
                            <XIcon aria-hidden="true" weight="bold" className="h-2.5 w-2.5" />
                            Show all
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="glass-well rounded-lg p-3.5">
                      <div className="space-y-1.5">
                        {overviewAgentEntries.map(([agentName, count]) => {
                          const maxVal = Math.max(1, overview.totalCalls);
                          const pct = Math.min(100, Math.round((count / maxVal) * 100));
                          const active = selectedAgent === agentName;
                          return (
                            <button
                              key={agentName}
                              type="button"
                              aria-pressed={active}
                              title={
                                active
                                  ? 'Click to clear agent filter'
                                  : `Filter dataset by agent "${agentName}"`
                              }
                              onClick={() => handleToggleAgent(agentName)}
                              className={cx(
                                'block w-full rounded-md px-2 py-1.5 text-left transition-colors',
                                active
                                  ? 'bg-indigo-500/12 ring-1 ring-indigo-400/30 ring-inset'
                                  : 'hover:bg-[var(--surface-hover)]',
                              )}
                            >
                              <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <RobotIcon
                                    aria-hidden="true"
                                    weight="bold"
                                    className={cx(
                                      'h-3.5 w-3.5 shrink-0',
                                      active ? 'text-indigo-300' : 'text-indigo-400/80',
                                    )}
                                  />
                                  <span
                                    className={cx(
                                      'truncate font-mono',
                                      active ? 'font-medium text-indigo-100' : 'text-zinc-200',
                                    )}
                                  >
                                    {agentName}
                                  </span>
                                  {active && (
                                    <span className="shrink-0 rounded-full bg-indigo-500/20 px-1.5 py-px text-[10px] font-medium text-indigo-200">
                                      Filtered
                                    </span>
                                  )}
                                </span>
                                <span className="ml-2 shrink-0 font-mono text-zinc-400 tabular-nums">
                                  {formatNumber(count)}{' '}
                                  <span className="text-zinc-600">({pct}%)</span>
                                </span>
                              </div>
                              <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-active)]">
                                <div
                                  className="h-full rounded-full bg-indigo-400/75 transition-all"
                                  style={{ width: `${Math.max(pct, count > 0 ? 3 : 0)}%` }}
                                />
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </section>
                )}

                {/* Label distribution breakdown */}
                <section>
                  <h2 className="mb-2.5 text-xs font-medium text-zinc-400">Label distribution</h2>
                  {labelGroups.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-5 text-center text-xs text-zinc-500">
                      No model calls to summarize in this scope.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      {labelGroups.map(({ name, counts }) => {
                        const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
                        const maxVal = Math.max(1, overview.totalCalls);
                        return (
                          <div key={name} className="glass-well rounded-lg p-3.5">
                            <div className="mb-2.5 flex items-center justify-between">
                              <span className="font-mono text-xs font-semibold text-zinc-100">
                                {name}
                              </span>
                              <span className="font-mono text-[10px] text-zinc-500">
                                {entries.length} {entries.length === 1 ? 'bucket' : 'buckets'}
                              </span>
                            </div>
                            <div className="space-y-2">
                              {entries.map(([val, count]) => {
                                const pct = Math.min(100, Math.round((count / maxVal) * 100));
                                const barColor =
                                  name === 'pii'
                                    ? val === 'freeOfPII'
                                      ? 'bg-emerald-400/75'
                                      : val === 'containsPII'
                                        ? 'bg-rose-400/75'
                                        : val === 'redacted'
                                          ? 'bg-sky-400/75'
                                          : 'bg-amber-400/75'
                                    : 'bg-indigo-400/75';
                                return (
                                  <div key={val}>
                                    <div className="mb-0.5 flex items-center justify-between text-xs">
                                      <span className="truncate font-mono text-zinc-300">
                                        {val}
                                      </span>
                                      <span className="ml-2 shrink-0 font-mono text-zinc-400 tabular-nums">
                                        {formatNumber(count)}{' '}
                                        <span className="text-zinc-600">({pct}%)</span>
                                      </span>
                                    </div>
                                    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-active)]">
                                      <div
                                        className={cx(
                                          'h-full rounded-full transition-all',
                                          barColor,
                                        )}
                                        style={{ width: `${Math.max(pct, count > 0 ? 3 : 0)}%` }}
                                      />
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Duplicate input groups */}
                {overview.duplicateInputGroups.length > 0 && (
                  <section>
                    <div className="mb-2.5 flex items-center justify-between gap-2">
                      <h2 className="text-xs font-medium text-zinc-400">
                        Duplicate input groups ({overview.duplicateInputGroups.length})
                      </h2>
                      <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                        {formatNumber(overview.duplicateInputCount)} duplicate calls
                      </span>
                    </div>
                    <div className="glass-well divide-y divide-[var(--border-muted)] overflow-hidden rounded-lg">
                      {overview.duplicateInputGroups.slice(0, 20).map((group) => (
                        <div
                          key={group.inputHash}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              title={`Input SHA-256: ${group.inputHash}`}
                              className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-hover)] px-2 py-0.5 font-mono text-[11px] text-zinc-200"
                            >
                              <FingerprintIcon
                                aria-hidden="true"
                                weight="bold"
                                className="h-3 w-3 text-indigo-400"
                              />
                              {group.inputHash.slice(0, 12)}
                            </span>
                            <span className="rounded-full bg-amber-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-amber-200 ring-1 ring-amber-400/25 tabular-nums">
                              ×{group.count}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-zinc-400">
                            {group.traceIds.slice(0, 4).map((tid, idx) => {
                              const rid = group.runIds[idx];
                              return onOpenInTraces ? (
                                <button
                                  key={`${tid}-${rid ?? idx}`}
                                  type="button"
                                  onClick={() => onOpenInTraces(tid, rid)}
                                  className="rounded border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-1.5 py-0.5 text-zinc-300 transition-colors hover:border-indigo-400/40 hover:text-indigo-200"
                                >
                                  {tid.slice(0, 10)}
                                </button>
                              ) : (
                                <span
                                  key={`${tid}-${rid ?? idx}`}
                                  className="rounded border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-1.5 py-0.5"
                                >
                                  {tid.slice(0, 10)}
                                </span>
                              );
                            })}
                            {group.traceIds.length > 4 && (
                              <span className="text-zinc-500">
                                +{group.traceIds.length - 4} more
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                      {overview.duplicateInputGroups.length > 20 && (
                        <div className="px-3.5 py-2 text-[11px] text-zinc-500">
                          …and {overview.duplicateInputGroups.length - 20} more duplicate groups
                        </div>
                      )}
                    </div>
                  </section>
                )}
              </>
            )
          )}
        </div>
      </main>
    </div>
  );
}

function MetricTile({
  label,
  value,
  sublabel,
  accent,
}: {
  label: string;
  value: string;
  sublabel?: string;
  accent?: 'emerald' | 'amber' | 'indigo';
}): ReactNode {
  const valueColor =
    accent === 'emerald'
      ? 'text-emerald-200'
      : accent === 'amber'
        ? 'text-amber-200'
        : accent === 'indigo'
          ? 'text-indigo-200'
          : 'text-zinc-50';

  return (
    <div className="glass-well rounded-lg px-4 py-3">
      <div className="text-[11px] text-zinc-400">{label}</div>
      <div
        className={cx(
          'mt-1 font-mono text-2xl leading-tight font-semibold tracking-tight tabular-nums',
          valueColor,
        )}
      >
        {value}
      </div>
      {sublabel && <div className="mt-0.5 text-[11px] text-zinc-500">{sublabel}</div>}
    </div>
  );
}

type EditableGroupDraft = {
  id: string;
  name: string;
  valuesText: string;
  multiple: boolean;
  defaultValue: string;
  description: string;
};

function toDrafts(groups: readonly TagGroupDefinition[]): EditableGroupDraft[] {
  return groups
    .filter((g) => g.name !== BUILTIN_PII_GROUP_NAME && !g.builtIn)
    .map((g, idx) => ({
      id: `${g.name}-${idx}`,
      name: g.name,
      valuesText: g.values.join(', '),
      multiple: Boolean(g.multiple),
      defaultValue: g.defaultValue ?? '',
      description: g.description ?? '',
    }));
}

function TagGroupsEditor({
  tagGroups,
  config,
  saving,
  onSave,
}: {
  tagGroups: readonly TagGroupDefinition[];
  config: ProjectTagGroupsConfig | null;
  saving: boolean;
  onSave: (groups: TagGroupDefinition[], updatedBy?: string) => Promise<ProjectTagGroupsConfig>;
}): ReactNode {
  const [drafts, setDrafts] = useState<EditableGroupDraft[]>(() => toDrafts(tagGroups));
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [savedOk, setSavedOk] = useState(false);

  useEffect(() => {
    setDrafts(toDrafts(tagGroups));
  }, [tagGroups]);

  const existingNames = useMemo(
    () => new Set([BUILTIN_PII_GROUP_NAME, ...drafts.map((d) => d.name.trim().toLowerCase())]),
    [drafts],
  );

  const addDraft = (preset?: TagGroupDefinition) => {
    setSavedOk(false);
    setDrafts((prev) => [
      ...prev,
      {
        id: `new-${Date.now()}-${prev.length}`,
        name: preset?.name ?? '',
        valuesText: preset ? preset.values.join(', ') : '',
        multiple: Boolean(preset?.multiple),
        defaultValue: preset?.defaultValue ?? '',
        description: preset?.description ?? '',
      },
    ]);
  };

  const updateDraft = (id: string, patch: Partial<EditableGroupDraft>) => {
    setSavedOk(false);
    setDrafts((prev) => prev.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  };

  const removeDraft = (id: string) => {
    setSavedOk(false);
    setDrafts((prev) => prev.filter((d) => d.id !== id));
  };

  const handleSave = async () => {
    setSaveErr(null);
    setSavedOk(false);

    const seen = new Set<string>([BUILTIN_PII_GROUP_NAME]);
    const customGroups: TagGroupDefinition[] = [];

    for (const draft of drafts) {
      const name = draft.name.trim();
      if (!name) {
        setSaveErr('Every tag group must have a non-empty name.');
        return;
      }
      if (seen.has(name)) {
        setSaveErr(`Duplicate or reserved tag group name "${name}".`);
        return;
      }
      seen.add(name);

      const values = [
        ...new Set(
          draft.valuesText
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      ];
      const defaultValue = draft.defaultValue.trim();
      if (defaultValue && values.length > 0 && !values.includes(defaultValue)) {
        setSaveErr(
          `Default value "${defaultValue}" for "${name}" must be one of its allowed values.`,
        );
        return;
      }

      customGroups.push({
        name,
        values,
        multiple: draft.multiple,
        ...(defaultValue ? { defaultValue } : {}),
        ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
      });
    }

    try {
      const author = loadSavedAuthor().trim() || undefined;
      await onSave([BUILTIN_PII_TAG_GROUP, ...customGroups], author);
      setSavedOk(true);
    } catch (e) {
      setSaveErr(e instanceof Error ? e.message : String(e));
    }
  };

  const availablePresets = SUGGESTED_TAG_GROUPS.filter(
    (preset) => !existingNames.has(preset.name.toLowerCase()),
  );

  return (
    <div className="space-y-3">
      {config && config.version > 0 && (
        <div className="font-mono text-[10px] text-zinc-500">
          v{config.version} · {formatTimestamp(config.updatedAt)}
        </div>
      )}

      {/* Built-in PII group (locked / read-only) */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-well)] p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <LockSimpleIcon
              aria-hidden="true"
              weight="bold"
              className="h-3.5 w-3.5 text-zinc-400"
            />
            <span className="font-mono text-xs font-semibold text-zinc-100">pii</span>
          </div>
          <span className="rounded-full bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] text-zinc-400">
            Built-in
          </span>
        </div>
        <div className="mt-2 flex flex-wrap gap-1">
          {BUILTIN_PII_TAG_GROUP.values.map((val) => (
            <span
              key={val}
              className="rounded-full border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-px font-mono text-[10px] text-zinc-300"
            >
              {val}
            </span>
          ))}
        </div>
      </div>

      {/* Quick preset chips */}
      {availablePresets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[10px] text-zinc-500">Quick add:</span>
          {availablePresets.map((preset) => (
            <button
              key={preset.name}
              type="button"
              onClick={() => addDraft(preset)}
              className="glass-chip inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 text-[10px] text-zinc-300 hover:text-zinc-50"
            >
              <PlusIcon aria-hidden="true" weight="bold" className="h-2.5 w-2.5 text-indigo-400" />
              {preset.name}
            </button>
          ))}
        </div>
      )}

      {/* Custom groups editor */}
      <div className="space-y-2.5">
        {drafts.map((draft) => {
          const parsedValues = draft.valuesText
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean);
          return (
            <div key={draft.id} className="glass-well space-y-2.5 rounded-lg p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor={`tg-name-${draft.id}`}
                    className="mb-1 block text-[10px] font-medium text-zinc-400"
                  >
                    Group name
                  </label>
                  <input
                    id={`tg-name-${draft.id}`}
                    type="text"
                    value={draft.name}
                    onChange={(e) => updateDraft(draft.id, { name: e.target.value })}
                    placeholder="e.g. quality, split"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
                  />
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${draft.name || 'custom'} group`}
                  onClick={() => removeDraft(draft.id)}
                  className="mt-4 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300"
                >
                  <TrashIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                </button>
              </div>

              <div>
                <label
                  htmlFor={`tg-values-${draft.id}`}
                  className="mb-1 block text-[10px] font-medium text-zinc-400"
                >
                  Allowed values{' '}
                  <span className="font-normal text-zinc-500">(comma-separated)</span>
                </label>
                <input
                  id={`tg-values-${draft.id}`}
                  type="text"
                  value={draft.valuesText}
                  onChange={(e) => updateDraft(draft.id, { valuesText: e.target.value })}
                  placeholder="good, bad, needs_edit"
                  className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label
                    htmlFor={`tg-default-${draft.id}`}
                    className="mb-1 block text-[10px] font-medium text-zinc-400"
                  >
                    Default
                  </label>
                  {parsedValues.length > 0 ? (
                    <select
                      id={`tg-default-${draft.id}`}
                      value={draft.defaultValue}
                      onChange={(e) => updateDraft(draft.id, { defaultValue: e.target.value })}
                      className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 font-mono text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
                    >
                      <option value="">None</option>
                      {parsedValues.map((val) => (
                        <option key={val} value={val}>
                          {val}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id={`tg-default-${draft.id}`}
                      type="text"
                      value={draft.defaultValue}
                      onChange={(e) => updateDraft(draft.id, { defaultValue: e.target.value })}
                      placeholder="Optional"
                      className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
                    />
                  )}
                </div>
                <div>
                  <label
                    htmlFor={`tg-desc-${draft.id}`}
                    className="mb-1 block text-[10px] font-medium text-zinc-400"
                  >
                    Description
                  </label>
                  <input
                    id={`tg-desc-${draft.id}`}
                    type="text"
                    value={draft.description}
                    onChange={(e) => updateDraft(draft.id, { description: e.target.value })}
                    placeholder="Optional"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
                  />
                </div>
              </div>

              <SwitchGroup as="div" className="flex items-center justify-between pt-0.5">
                <SwitchLabel className="text-[11px] text-zinc-300">
                  Allow multiple values
                </SwitchLabel>
                <Switch
                  checked={draft.multiple}
                  onChange={(checked) => updateDraft(draft.id, { multiple: checked })}
                  className="group relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-active)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/80 data-checked:border-indigo-500/60 data-checked:bg-indigo-500"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none inline-block h-4 w-4 translate-x-0.5 rounded-full bg-white shadow-sm transition group-data-checked:translate-x-4"
                  />
                </Switch>
              </SwitchGroup>
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2 pt-1">
        <button
          type="button"
          onClick={() => addDraft()}
          className="glass-chip inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:text-zinc-50"
        >
          <PlusIcon aria-hidden="true" weight="bold" className="h-3 w-3 text-indigo-400" />
          Add group
        </button>

        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="btn-primary rounded-md px-3 py-1.5 text-[11px] font-medium whitespace-nowrap disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save groups'}
        </button>
      </div>

      {savedOk && (
        <div className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
          <CheckCircleIcon aria-hidden="true" weight="fill" className="h-3.5 w-3.5" />
          Tag groups saved
        </div>
      )}

      {saveErr && (
        <div className="rounded-lg bg-rose-500/10 p-2.5 text-[11px] text-rose-300 ring-1 ring-rose-400/20">
          {saveErr}
        </div>
      )}
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}): ReactNode {
  return (
    <div className={cx('flex items-center justify-between gap-3', disabled && 'opacity-70')}>
      <SwitchLabel className="text-xs font-medium text-zinc-200">
        {label}
        <span className="mt-0.5 block text-[11px] font-normal text-zinc-500">{description}</span>
      </SwitchLabel>
      <Switch
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="group relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-active)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/80 disabled:cursor-not-allowed data-checked:border-indigo-500/60 data-checked:bg-indigo-500"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none inline-block h-4 w-4 translate-x-0.5 rounded-full bg-white shadow-sm transition group-data-checked:translate-x-4"
        />
      </Switch>
    </div>
  );
}
