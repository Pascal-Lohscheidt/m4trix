import { PushPinIcon, SparkleIcon, WarningIcon } from '@phosphor-icons/react';
import { type ReactNode, useCallback, useState } from 'react';
import { client } from '../api/client';
import { loadSavedAuthor } from '../lib/curation';
import { type CoverageReport, formatCoveragePercent } from '../lib/payload-mapper/coverage';
import type { ProfileAggregates } from '../lib/trace-profiles/types';
import { cx, formatTimestamp, getTraceEnv, statusDotClass, statusTextClass } from '../lib/viewer';
import { useMapperDialog } from '../state/mapper-dialog-context';
import { useViewerSettings } from '../state/viewer-settings-context';
import type { TagGroupDefinition, TraceRow } from '../types';
import { LabelBar } from './LabelBar';
import { CoverageBar, coverageCounts, coverageTone } from './mapper/CoverageSummary';
import { Segmented } from './ui/Segmented';

type TraceHeaderProps = {
  trace: TraceRow;
  aggregates: ProfileAggregates;
  missingTracePayloadCount: number;
  tracePayloadBatchLoading: boolean;
  onLoadTracePayloads: () => void;
  /** When false (e.g. Raw profile), trace-wide payload CTA / aggregate strip is hidden. */
  showTracePayloadControls: boolean;
  /** Custom profile coverage over this trace's loaded payloads. */
  customCoverage?: { profileId: string; report: CoverageReport } | null;
  tagGroups: readonly TagGroupDefinition[];
  onTraceUpdated: () => void | Promise<void>;
};

export function TraceHeader({
  trace,
  aggregates,
  missingTracePayloadCount,
  tracePayloadBatchLoading,
  onLoadTracePayloads,
  showTracePayloadControls,
  customCoverage,
  tagGroups,
  onTraceUpdated,
}: TraceHeaderProps): ReactNode {
  const { profileTabs, settings, setActiveProfileId, autoLoad } = useViewerSettings();
  const mapper = useMapperDialog();
  const activeProfileId = settings.activeTraceProfileId;
  const env = getTraceEnv(trace);

  const [keepBusy, setKeepBusy] = useState(false);
  const [keepErr, setKeepErr] = useState<string | null>(null);

  const handleToggleKeep = useCallback(async () => {
    setKeepBusy(true);
    setKeepErr(null);
    try {
      const author = loadSavedAuthor().trim() || undefined;
      await client.traces.setKeep.mutate({
        traceId: trace.traceId,
        keep: !trace.keep,
        ...(author ? { author } : {}),
      });
      await onTraceUpdated();
    } catch (e) {
      setKeepErr(e instanceof Error ? e.message : String(e));
    } finally {
      setKeepBusy(false);
    }
  }, [onTraceUpdated, trace.keep, trace.traceId]);

  const showAggregateChips =
    showTracePayloadControls &&
    (aggregates.pendingReason != null ||
      aggregates.cards.length > 0 ||
      missingTracePayloadCount > 0);

  return (
    <header className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-4 py-2.5">
      {/* Row 1: Status + Trace title + Keep / Truncated + Profile switcher & Mapper */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium"
            title={`Status: ${trace.status}`}
          >
            <span
              aria-hidden="true"
              className={cx('h-2 w-2 rounded-full', statusDotClass(trace.status))}
            />
            <span className={cx('sr-only sm:not-sr-only', statusTextClass(trace.status))}>
              {trace.status}
            </span>
          </span>

          <h1
            title={trace.name || trace.traceId}
            className="min-w-0 truncate text-base font-semibold tracking-tight text-zinc-50"
          >
            {trace.name || trace.traceId}
          </h1>

          <button
            type="button"
            disabled={keepBusy}
            aria-pressed={Boolean(trace.keep)}
            onClick={() => void handleToggleKeep()}
            title={
              trace.keep
                ? 'Pinned — protected from retention cleanup. Click to unpin.'
                : 'Pin this trace to outlive retention / lifecycle rules.'
            }
            className={cx(
              'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] disabled:cursor-wait disabled:opacity-60',
              trace.keep
                ? 'border-sky-400/45 bg-sky-500/15 text-sky-200 hover:bg-sky-500/22'
                : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 hover:border-[var(--border-strong)] hover:bg-[var(--surface-chip-hover)] hover:text-zinc-100',
            )}
          >
            <PushPinIcon
              aria-hidden="true"
              weight={trace.keep ? 'fill' : 'bold'}
              className={cx('h-3.5 w-3.5', trace.keep ? 'text-sky-300' : 'text-zinc-400')}
            />
            <span>{trace.keep ? 'Kept' : 'Keep'}</span>
          </button>

          {trace.hasTruncatedPayloads && (
            <span
              title="One or more payloads in this trace were truncated above maxPayloadBytes and cannot be exported."
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-200 ring-1 ring-amber-400/30 ring-inset"
            >
              <WarningIcon aria-hidden="true" weight="fill" className="h-3 w-3 text-amber-300" />
              Truncated
            </span>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Segmented
            legend="Trace profile"
            size="sm"
            value={activeProfileId}
            onChange={setActiveProfileId}
            items={profileTabs.map((tab) => ({
              key: tab.id,
              title: tab.kind === 'custom' ? 'Custom mapped profile' : undefined,
              label: (
                <>
                  {tab.kind === 'custom' && (
                    <SparkleIcon
                      aria-hidden="true"
                      weight="fill"
                      className="h-3 w-3 text-indigo-400"
                    />
                  )}
                  {tab.label}
                </>
              ),
            }))}
          />

          {mapper && (
            <div className="flex items-center gap-1.5">
              {customCoverage && customCoverage.report.total > 0 && (
                <span
                  className="glass-well flex h-7 items-center gap-1.5 rounded-md px-2 text-[11px] text-zinc-400"
                  title={[
                    `Coverage on ${customCoverage.report.total} loaded payloads: ${coverageCounts(customCoverage.report)}`,
                    ...customCoverage.report.groups
                      .filter((g) => g.mapped < g.total)
                      .slice(0, 8)
                      .map((g) => `• ${g.key}: ${coverageCounts(g)}`),
                  ].join('\n')}
                >
                  <span
                    className={cx(
                      'font-mono tabular-nums',
                      coverageTone(customCoverage.report.score),
                    )}
                  >
                    {formatCoveragePercent(customCoverage.report.score)}
                  </span>
                  <CoverageBar report={customCoverage.report} className="w-10" />
                </span>
              )}
              {customCoverage && (
                <button
                  type="button"
                  onClick={() =>
                    mapper.openMapper({ mode: 'improve', profileId: customCoverage.profileId })
                  }
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-indigo-400/35 bg-indigo-500/15 px-2.5 text-xs font-medium whitespace-nowrap text-indigo-200 transition-colors hover:bg-indigo-500/25 active:scale-[0.98]"
                >
                  <SparkleIcon aria-hidden="true" weight="fill" className="h-3 w-3" />
                  Improve
                </button>
              )}
              <button
                type="button"
                onClick={() => mapper.openMapper({ mode: 'create' })}
                className="glass-chip inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium whitespace-nowrap text-zinc-300 hover:text-zinc-100 active:scale-[0.98]"
              >
                <SparkleIcon aria-hidden="true" weight="bold" className="h-3 w-3 text-indigo-400" />
                New AI profile
              </button>
            </div>
          )}
        </div>
      </div>

      {keepErr && <div className="mt-1.5 text-xs text-rose-300">{keepErr}</div>}

      {/* Row 2: Compact inline metadata + inline aggregate metric chips */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-400">
          <span className="font-mono text-zinc-300 tabular-nums">{trace.runCount} runs</span>
          {trace.projectId && (
            <>
              <span aria-hidden="true" className="text-zinc-700">
                ·
              </span>
              <span className="text-zinc-400">
                project <span className="font-mono text-zinc-300">{trace.projectId}</span>
              </span>
            </>
          )}
          <span aria-hidden="true" className="text-zinc-700">
            ·
          </span>
          <span className="font-mono text-zinc-400 tabular-nums" title={trace.startTime}>
            {formatTimestamp(trace.startTime)}
          </span>
          {env && (
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--surface-hover)] px-2 py-px text-[11px] text-zinc-300">
              {env}
            </span>
          )}
        </div>

        {showAggregateChips && (
          <div className="flex flex-wrap items-center gap-1.5">
            {aggregates.pendingReason === 'missing_trace_payloads' &&
              missingTracePayloadCount > 0 && (
                <div className="inline-flex items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-well)] px-2.5 py-1 text-[11px] text-zinc-400">
                  <span>
                    {autoLoad && tracePayloadBatchLoading
                      ? 'Loading trace payloads…'
                      : autoLoad
                        ? 'Waiting for payloads…'
                        : `${missingTracePayloadCount} payload${missingTracePayloadCount === 1 ? '' : 's'} unloaded`}
                  </span>
                  {!autoLoad && (
                    <button
                      type="button"
                      disabled={tracePayloadBatchLoading}
                      onClick={onLoadTracePayloads}
                      className="btn-primary rounded-md px-2 py-0.5 text-[11px] font-medium disabled:cursor-wait disabled:opacity-60"
                    >
                      {tracePayloadBatchLoading ? 'Loading…' : 'Load payloads'}
                    </button>
                  )}
                </div>
              )}
            {aggregates.cards.map((card) => (
              <div
                key={card.id}
                className="inline-flex items-baseline gap-1.5 rounded-md border border-[var(--border-muted)] bg-[var(--surface-well)] px-2 py-0.5 text-[11px]"
              >
                <span className="text-zinc-500">{card.label}</span>
                <span className="font-mono font-medium text-zinc-100 tabular-nums">
                  {card.value}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Inline LabelBar strip */}
      <div className="mt-2 border-t border-[var(--border-muted)] pt-2">
        <LabelBar
          traceId={trace.traceId}
          annotation={trace.annotation}
          tagGroups={tagGroups}
          onUpdated={onTraceUpdated}
          compact
          inline
        />
      </div>
    </header>
  );
}
