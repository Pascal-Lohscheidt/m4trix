import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
  Switch,
  SwitchGroup,
  SwitchLabel,
} from '@headlessui/react';
import {
  ArrowsClockwiseIcon,
  CheckCircleIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadSimpleIcon,
  ExportIcon,
  LockSimpleIcon,
  PlusIcon,
  ShieldWarningIcon,
  TagIcon,
  TrashIcon,
  WarningIcon,
  XIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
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

type DatasetModalProps = {
  open: boolean;
  onClose: () => void;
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
};

type DatasetTab = 'overview' | 'tag-groups' | 'export';
type ScopeMode = 'filtered' | 'selected' | 'project';

const MAX_EXPLICIT_TRACE_IDS = 500;
const DEFAULT_QUERY_LIMIT = 2000;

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

export function DatasetModal({
  open,
  onClose,
  traces,
  filters,
  selectedTraceId,
  projectId,
  tagGroups,
  tagGroupsConfig,
  savingTagGroups,
  onSaveTagGroups,
}: DatasetModalProps): ReactNode {
  const [tab, setTab] = useState<DatasetTab>('overview');
  const [scope, setScope] = useState<ScopeMode>('filtered');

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

  return (
    <Dialog open={open} onClose={onClose} className="relative z-[100]">
      <DialogBackdrop
        transition
        className="fixed inset-0 bg-[#07060f]/65 backdrop-blur-[8px] transition duration-150 ease-out data-closed:opacity-0"
      />
      <div className="fixed inset-0 flex w-screen items-center justify-center p-3 sm:p-5">
        <DialogPanel
          transition
          className="glass glass-strong flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-[28px] transition duration-150 ease-out data-closed:scale-95 data-closed:opacity-0"
        >
          {/* Header */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] px-6 py-4">
            <div className="flex items-center gap-2.5">
              <DatabaseIcon aria-hidden="true" weight="bold" className="h-5 w-5 text-violet-300" />
              <div>
                <DialogTitle className="text-base font-semibold text-zinc-50">
                  Dataset curation
                </DialogTitle>
                <div className="text-[11px] text-zinc-500">
                  Project:{' '}
                  <span className="font-mono text-zinc-300">{projectId || '_default'}</span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2.5">
              <Segmented<DatasetTab>
                legend="Dataset sections"
                size="sm"
                value={tab}
                onChange={setTab}
                items={[
                  { key: 'overview', label: 'Overview' },
                  { key: 'tag-groups', label: 'Tag Groups' },
                  { key: 'export', label: 'Export JSONL' },
                ]}
              />
              <button
                type="button"
                aria-label="Close dataset modal"
                onClick={onClose}
                className="inline-flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100"
              >
                <XIcon aria-hidden="true" weight="bold" className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Content */}
          <div className="min-h-0 flex-1 overflow-y-auto p-6">
            {tab === 'overview' && (
              <OverviewTab
                open={open}
                scope={scope}
                onScopeChange={setScope}
                scopeQuery={scopeQuery}
                truncatedClientScope={truncatedClientScope}
                filteredCount={filteredTraceIds.length}
                selectedTraceId={selectedTraceId}
                projectId={projectId}
              />
            )}
            {tab === 'tag-groups' && (
              <TagGroupsTab
                tagGroups={tagGroups}
                config={tagGroupsConfig}
                saving={savingTagGroups}
                onSave={onSaveTagGroups}
              />
            )}
            {tab === 'export' && (
              <ExportTab
                scope={scope}
                onScopeChange={setScope}
                scopeQuery={scopeQuery}
                truncatedClientScope={truncatedClientScope}
                filteredCount={filteredTraceIds.length}
                selectedTraceId={selectedTraceId}
                projectId={projectId}
              />
            )}
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}

function ScopeSelector({
  scope,
  onScopeChange,
  filteredCount,
  selectedTraceId,
  projectId,
}: {
  scope: ScopeMode;
  onScopeChange: (scope: ScopeMode) => void;
  filteredCount: number;
  selectedTraceId: string | null;
  projectId?: string;
}): ReactNode {
  const items: Array<{ key: ScopeMode; label: string }> = [
    { key: 'filtered', label: `Filtered traces (${filteredCount})` },
    ...(selectedTraceId ? [{ key: 'selected' as const, label: 'Selected trace' }] : []),
    {
      key: 'project',
      label: projectId ? `All in ${projectId}` : `All traces (up to ${DEFAULT_QUERY_LIMIT})`,
    },
  ];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Segmented<ScopeMode>
        legend="Dataset scope"
        size="sm"
        value={scope}
        onChange={onScopeChange}
        items={items}
      />
    </div>
  );
}

function OverviewTab({
  open,
  scope,
  onScopeChange,
  scopeQuery,
  truncatedClientScope,
  filteredCount,
  selectedTraceId,
  projectId,
}: {
  open: boolean;
  scope: ScopeMode;
  onScopeChange: (scope: ScopeMode) => void;
  scopeQuery: DatasetScopeQuery | null;
  truncatedClientScope: boolean;
  filteredCount: number;
  selectedTraceId: string | null;
  projectId?: string;
}): ReactNode {
  const [overview, setOverview] = useState<DatasetOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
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
      });
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await client.traces.datasetOverview.query(scopeQuery);
      setOverview(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [scopeQuery]);

  useEffect(() => {
    if (!open) return;
    void loadOverview();
  }, [loadOverview, open]);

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

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ScopeSelector
          scope={scope}
          onScopeChange={onScopeChange}
          filteredCount={filteredCount}
          selectedTraceId={selectedTraceId}
          projectId={projectId}
        />
        <button
          type="button"
          disabled={loading}
          onClick={() => void loadOverview()}
          className="glass-chip inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs text-zinc-300 transition-colors hover:text-zinc-50 disabled:opacity-50"
        >
          <ArrowsClockwiseIcon
            aria-hidden="true"
            weight="bold"
            className={cx('h-3.5 w-3.5', loading && 'animate-spin')}
          />
          Refresh
        </button>
      </div>

      {truncatedClientScope && (
        <div className="rounded-2xl bg-amber-400/12 px-3.5 py-2.5 text-xs text-amber-200 ring-1 ring-amber-300/25">
          Client-side search/env filter matched more than {MAX_EXPLICIT_TRACE_IDS} traces; showing
          the first {MAX_EXPLICIT_TRACE_IDS}. Clear the search/env filter to query up to{' '}
          {DEFAULT_QUERY_LIMIT} traces server-side.
        </div>
      )}

      {error && (
        <div className="rounded-2xl bg-rose-500/10 p-3.5 text-xs text-rose-300 ring-1 ring-rose-400/20">
          {error}
        </div>
      )}

      {loading && !overview && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {['calls', 'eligible', 'truncated', 'corrected', 'dupes', 'tokens'].map((slot) => (
            <div key={slot} className="h-20 animate-pulse rounded-2xl bg-white/[0.04]" />
          ))}
        </div>
      )}

      {overview && (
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
              accent="violet"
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
            <div className="glass-well flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-2xl px-4 py-2.5 font-mono text-xs text-zinc-400 tabular-nums">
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

          {/* Label breakdowns */}
          <div>
            <h3 className="mb-2.5 text-xs font-medium text-zinc-400">Label breakdowns</h3>
            {labelGroups.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-white/10 p-5 text-center text-xs text-zinc-500">
                No model calls to summarize in this scope.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {labelGroups.map(({ name, counts }) => {
                  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
                  const maxVal = Math.max(1, overview.totalCalls);
                  return (
                    <div key={name} className="glass-well rounded-2xl p-3.5">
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
                                    : 'bg-amber-300/75'
                              : 'bg-violet-400/75';
                          return (
                            <div key={val}>
                              <div className="mb-0.5 flex items-center justify-between text-xs">
                                <span className="truncate font-mono text-zinc-300">{val}</span>
                                <span className="ml-2 shrink-0 font-mono text-zinc-400 tabular-nums">
                                  {formatNumber(count)}{' '}
                                  <span className="text-zinc-600">({pct}%)</span>
                                </span>
                              </div>
                              <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                                <div
                                  className={cx('h-full rounded-full transition-all', barColor)}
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
          </div>
        </>
      )}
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
  accent?: 'emerald' | 'amber' | 'violet';
}): ReactNode {
  const valueColor =
    accent === 'emerald'
      ? 'text-emerald-200'
      : accent === 'amber'
        ? 'text-amber-200'
        : accent === 'violet'
          ? 'text-violet-200'
          : 'text-zinc-50';

  return (
    <div className="glass-well rounded-2xl px-4 py-3">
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

function TagGroupsTab({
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
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
        <span>
          Define structured curation tag groups for this project. Leave allowed values empty for
          free-text groups.
        </span>
        {config && config.version > 0 && (
          <span className="font-mono text-[11px] text-zinc-500">
            v{config.version} · {formatTimestamp(config.updatedAt)}
          </span>
        )}
      </div>

      {/* Built-in PII group (locked / read-only) */}
      <div className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <LockSimpleIcon aria-hidden="true" weight="bold" className="h-4 w-4 text-zinc-400" />
            <span className="font-mono text-sm font-semibold text-zinc-100">pii</span>
            <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-[10px] font-medium text-zinc-400">
              Built-in · Read-only
            </span>
          </div>
          <span className="font-mono text-[11px] text-zinc-500">default: unreviewed</span>
        </div>
        <p className="mt-1 text-xs text-zinc-500">{BUILTIN_PII_TAG_GROUP.description}</p>
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {BUILTIN_PII_TAG_GROUP.values.map((val) => (
            <span
              key={val}
              className="rounded-full border border-white/10 bg-black/30 px-2.5 py-0.5 font-mono text-[11px] text-zinc-300"
            >
              {val}
            </span>
          ))}
        </div>
      </div>

      {/* Quick preset chips */}
      {availablePresets.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-zinc-500">Quick add:</span>
          {availablePresets.map((preset) => (
            <button
              key={preset.name}
              type="button"
              onClick={() => addDraft(preset)}
              className="glass-chip inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] text-zinc-300 transition-colors hover:text-violet-100"
            >
              <PlusIcon aria-hidden="true" weight="bold" className="h-3 w-3 text-violet-300" />
              {preset.name}
            </button>
          ))}
        </div>
      )}

      {/* Custom groups editor */}
      <div className="space-y-3">
        {drafts.map((draft) => {
          const parsedValues = draft.valuesText
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean);
          return (
            <div key={draft.id} className="glass-well space-y-3 rounded-2xl p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor={`tg-name-${draft.id}`}
                      className="mb-1 block text-[11px] font-medium text-zinc-400"
                    >
                      Group name
                    </label>
                    <input
                      id={`tg-name-${draft.id}`}
                      type="text"
                      value={draft.name}
                      onChange={(e) => updateDraft(draft.id, { name: e.target.value })}
                      placeholder="e.g. quality, split, issue"
                      className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-1.5 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-violet-400/55"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor={`tg-desc-${draft.id}`}
                      className="mb-1 block text-[11px] font-medium text-zinc-400"
                    >
                      Description <span className="font-normal text-zinc-500">(optional)</span>
                    </label>
                    <input
                      id={`tg-desc-${draft.id}`}
                      type="text"
                      value={draft.description}
                      onChange={(e) => updateDraft(draft.id, { description: e.target.value })}
                      placeholder="What does this group track?"
                      className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-1.5 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-violet-400/55"
                    />
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${draft.name || 'custom'} group`}
                  onClick={() => removeDraft(draft.id)}
                  className="mt-5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-zinc-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300"
                >
                  <TrashIcon aria-hidden="true" weight="bold" className="h-4 w-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1.5fr_1fr]">
                <div>
                  <label
                    htmlFor={`tg-values-${draft.id}`}
                    className="mb-1 block text-[11px] font-medium text-zinc-400"
                  >
                    Allowed values{' '}
                    <span className="font-normal text-zinc-500">
                      (comma-separated; leave empty for free text)
                    </span>
                  </label>
                  <input
                    id={`tg-values-${draft.id}`}
                    type="text"
                    value={draft.valuesText}
                    onChange={(e) => updateDraft(draft.id, { valuesText: e.target.value })}
                    placeholder="good, bad, needs_edit"
                    className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-1.5 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-violet-400/55"
                  />
                </div>
                <div>
                  <label
                    htmlFor={`tg-default-${draft.id}`}
                    className="mb-1 block text-[11px] font-medium text-zinc-400"
                  >
                    Default value <span className="font-normal text-zinc-500">(optional)</span>
                  </label>
                  {parsedValues.length > 0 ? (
                    <select
                      id={`tg-default-${draft.id}`}
                      value={draft.defaultValue}
                      onChange={(e) => updateDraft(draft.id, { defaultValue: e.target.value })}
                      className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-violet-400/55"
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
                      placeholder="Optional default"
                      className="w-full rounded-xl border border-white/10 bg-black/35 px-3 py-1.5 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-violet-400/55"
                    />
                  )}
                </div>
              </div>

              <SwitchGroup as="div" className="flex items-center justify-between pt-0.5">
                <SwitchLabel className="text-xs text-zinc-300">
                  Allow multiple values per trace/run
                </SwitchLabel>
                <Switch
                  checked={draft.multiple}
                  onChange={(checked) => updateDraft(draft.id, { multiple: checked })}
                  className="group relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-white/10 bg-white/[0.07] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/80 data-checked:border-violet-400/50 data-checked:bg-violet-500/30"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none inline-block h-4 w-4 translate-x-0.5 rounded-full bg-zinc-300 shadow transition group-data-checked:translate-x-4 group-data-checked:bg-violet-200"
                  />
                </Switch>
              </SwitchGroup>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <button
          type="button"
          onClick={() => addDraft()}
          className="glass-chip inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:text-violet-100"
        >
          <TagIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-violet-300" />
          Add custom group
        </button>

        <div className="flex items-center gap-3">
          {savedOk && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
              <CheckCircleIcon aria-hidden="true" weight="fill" className="h-4 w-4" />
              Tag groups saved
            </span>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="btn-primary rounded-full px-4 py-1.5 text-xs font-medium whitespace-nowrap disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save tag groups'}
          </button>
        </div>
      </div>

      {saveErr && (
        <div className="rounded-2xl bg-rose-500/10 p-3 text-xs text-rose-300 ring-1 ring-rose-400/20">
          {saveErr}
        </div>
      )}
    </div>
  );
}

function ExportTab({
  scope,
  onScopeChange,
  scopeQuery,
  truncatedClientScope,
  filteredCount,
  selectedTraceId,
  projectId,
}: {
  scope: ScopeMode;
  onScopeChange: (scope: ScopeMode) => void;
  scopeQuery: DatasetScopeQuery | null;
  truncatedClientScope: boolean;
  filteredCount: number;
  selectedTraceId: string | null;
  projectId?: string;
}): ReactNode {
  const [format, setFormat] = useState<DatasetExportFormat>('openai-sft-jsonl');
  const [useCorrection, setUseCorrection] = useState(true);
  const [skipIneligible, setSkipIneligible] = useState(false);
  const [inlineMedia, setInlineMedia] = useState(false);

  const [exporting, setExporting] = useState(false);
  const [exportErr, setExportErr] = useState<string | null>(null);
  const [exportRejections, setExportRejections] = useState<DatasetExportRejection[] | null>(null);
  const [result, setResult] = useState<ExportDatasetResult | null>(null);
  const [copiedSha, setCopiedSha] = useState(false);

  const handleExport = async () => {
    if (!scopeQuery) return;
    setExporting(true);
    setExportErr(null);
    setExportRejections(null);
    setResult(null);
    try {
      const res = await client.traces.exportDataset.mutate({
        ...scopeQuery,
        format,
        useCorrection,
        skipIneligible,
        inlineMedia,
      });
      setResult(res);
    } catch (e) {
      setExportRejections(extractExportRejections(e));
      setExportErr(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  const handleCopySha = () => {
    if (!result) return;
    void navigator.clipboard?.writeText(result.manifest.sha256);
    setCopiedSha(true);
    window.setTimeout(() => setCopiedSha(false), 1800);
  };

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

  return (
    <div className="space-y-5">
      <ScopeSelector
        scope={scope}
        onScopeChange={onScopeChange}
        filteredCount={filteredCount}
        selectedTraceId={selectedTraceId}
        projectId={projectId}
      />

      {truncatedClientScope && (
        <div className="rounded-2xl bg-amber-400/12 px-3.5 py-2.5 text-xs text-amber-200 ring-1 ring-amber-300/25">
          Client-side search/env filter matched more than {MAX_EXPLICIT_TRACE_IDS} traces; exporting
          the first {MAX_EXPLICIT_TRACE_IDS}. Clear the search/env filter to export up to{' '}
          {DEFAULT_QUERY_LIMIT} traces server-side.
        </div>
      )}

      {/* Format selection */}
      <div>
        <div className="mb-2 text-xs font-medium text-zinc-400">Export format</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {EXPORT_FORMATS.map((option) => {
            const active = format === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => setFormat(option.value)}
                className={cx(
                  'rounded-2xl border p-3 text-left transition-colors',
                  active
                    ? 'border-violet-300/45 bg-violet-400/15 text-violet-50'
                    : 'border-white/[0.08] bg-white/[0.03] text-zinc-300 hover:border-white/20 hover:bg-white/[0.05]',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{option.label}</span>
                  <span className="font-mono text-[10px] text-zinc-500">{option.value}</span>
                </div>
                <p className="mt-1 text-[11px] text-zinc-400">{option.description}</p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Options */}
      <SwitchGroup as="div" className="glass-well space-y-3 rounded-2xl p-4">
        <ToggleRow
          label="Use human corrections"
          description="Prefer corrected assistant outputs when available for SFT formats."
          checked={useCorrection}
          onChange={setUseCorrection}
        />
        <ToggleRow
          label="Skip ineligible calls"
          description="Omit unreviewed/containsPII, truncated, or uncorrected calls instead of refusing the export."
          checked={skipIneligible}
          onChange={setSkipIneligible}
        />
        <ToggleRow
          label="Inline media blobs"
          description="Embed base64 image/PDF blobs directly into exported JSONL lines."
          checked={inlineMedia}
          onChange={setInlineMedia}
        />
      </SwitchGroup>

      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
          <WarningIcon aria-hidden="true" weight="fill" className="h-3.5 w-3.5 text-amber-300" />
          <span>
            Export guard requires <code className="font-mono text-zinc-300">pii</code> ={' '}
            <code className="font-mono text-emerald-300">freeOfPII</code> or{' '}
            <code className="font-mono text-sky-300">redacted</code> and non-truncated payloads.
          </span>
        </div>
        <button
          type="button"
          disabled={exporting || !scopeQuery}
          onClick={() => void handleExport()}
          className="btn-primary inline-flex shrink-0 items-center gap-1.5 rounded-full px-5 py-2 text-xs font-medium whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-45"
        >
          <ExportIcon aria-hidden="true" weight="bold" className="h-4 w-4" />
          {exporting ? 'Exporting…' : 'Export JSONL'}
        </button>
      </div>

      {/* Guard refusal / error banner */}
      {exportErr && (
        <div className="rounded-2xl border border-rose-400/30 bg-rose-500/12 p-4 text-xs text-rose-100">
          <div className="flex items-start gap-2.5">
            <ShieldWarningIcon
              aria-hidden="true"
              weight="fill"
              className="mt-0.5 h-5 w-5 shrink-0 text-rose-400"
            />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="font-semibold text-rose-50">
                {isPiiOrTruncatedBlock ? 'Export blocked by safety guard' : 'Export failed'}
              </div>
              <div className="font-mono text-[11px] break-words text-rose-200">{exportErr}</div>
              {exportRejections && exportRejections.length > 0 && (
                <div className="rounded-xl bg-black/25 p-2.5 text-[11px]">
                  <div className="mb-1 font-medium text-rose-100">
                    Rejected calls ({exportRejections.length})
                  </div>
                  <ul className="m-0 max-h-32 list-none space-y-1 overflow-y-auto p-0 font-mono text-[10px]">
                    {exportRejections.slice(0, 25).map((item) => (
                      <li
                        key={`${item.sourceTraceId}-${item.sourceRunId}`}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="truncate text-rose-200/80">
                          {item.sourceTraceId} / {item.sourceRunId}
                        </span>
                        <span className="shrink-0 text-rose-300">{item.reasons.join(', ')}</span>
                      </li>
                    ))}
                    {exportRejections.length > 25 && (
                      <li className="text-rose-200/60">…and {exportRejections.length - 25} more</li>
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
                      Preference JSONL requires a human output correction on every exported call.
                    </li>
                  )}
                  <li>
                    Or toggle <strong>Skip ineligible calls</strong> above to export only eligible
                    records and log skipped calls in <code>manifest.json</code>.
                  </li>
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Export result + downloads */}
      {result && (
        <div className="space-y-3 rounded-2xl border border-emerald-400/25 bg-emerald-500/[0.08] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-emerald-100">
              <CheckCircleIcon
                aria-hidden="true"
                weight="fill"
                className="h-4 w-4 text-emerald-400"
              />
              Export ready
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  downloadTextFile('dataset.jsonl', result.jsonl, 'application/x-ndjson')
                }
                className="btn-primary inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium whitespace-nowrap"
              >
                <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                Download dataset.jsonl
              </button>
              <button
                type="button"
                onClick={() =>
                  downloadTextFile(
                    'manifest.json',
                    JSON.stringify(result.manifest, null, 2),
                    'application/json',
                  )
                }
                className="glass-chip inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium whitespace-nowrap text-zinc-100 hover:text-violet-100"
              >
                <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                Download manifest.json
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div className="glass-well rounded-xl px-3 py-2">
              <div className="text-[10px] text-zinc-400">Records exported</div>
              <div className="mt-0.5 font-mono text-base font-semibold text-emerald-200 tabular-nums">
                {formatNumber(result.manifest.recordCount)}
              </div>
            </div>
            <div className="glass-well rounded-xl px-3 py-2">
              <div className="text-[10px] text-zinc-400">Skipped</div>
              <div className="mt-0.5 font-mono text-base font-semibold text-amber-200 tabular-nums">
                {formatNumber(result.manifest.skippedCount)}
              </div>
            </div>
            <div className="glass-well col-span-2 rounded-xl px-3 py-2 sm:col-span-1">
              <div className="flex items-center justify-between text-[10px] text-zinc-400">
                <span>SHA-256</span>
                <button
                  type="button"
                  onClick={handleCopySha}
                  className="inline-flex items-center gap-0.5 text-violet-300 hover:text-violet-100"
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

          {result.manifest.skipped.length > 0 && (
            <div className="glass-well rounded-xl p-3 text-[11px] text-zinc-300">
              <div className="mb-1.5 font-medium text-amber-200">
                Skipped calls ({result.manifest.skipped.length})
              </div>
              <ul className="m-0 max-h-32 list-none space-y-1 overflow-y-auto p-0 font-mono text-[10px]">
                {result.manifest.skipped.slice(0, 25).map((item) => (
                  <li
                    key={`${item.sourceTraceId}-${item.sourceRunId}`}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="truncate text-zinc-400">{item.sourceRunId}</span>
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
        </div>
      )}
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}): ReactNode {
  return (
    <div className="flex items-center justify-between gap-4">
      <SwitchLabel className="text-xs font-medium text-zinc-200">
        {label}
        <span className="mt-0.5 block text-[11px] font-normal text-zinc-500">{description}</span>
      </SwitchLabel>
      <Switch
        checked={checked}
        onChange={onChange}
        className="group relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-white/10 bg-white/[0.07] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/80 data-checked:border-violet-400/50 data-checked:bg-violet-500/30"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none inline-block h-4 w-4 translate-x-0.5 rounded-full bg-zinc-300 shadow transition group-data-checked:translate-x-4 group-data-checked:bg-violet-200"
        />
      </Switch>
    </div>
  );
}
