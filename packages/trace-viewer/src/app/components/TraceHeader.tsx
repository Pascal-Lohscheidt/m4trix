import { PushPinIcon, WarningIcon } from '@phosphor-icons/react';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { client } from '../api/client';
import { loadSavedAuthor } from '../lib/curation';
import { useReveal } from '../lib/motion';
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
  const headerRef = useRef<HTMLElement>(null);
  useReveal(headerRef, trace.traceId, { distance: 12, staggerMs: 60 });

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

  const showAggregateRow =
    showTracePayloadControls &&
    (aggregates.pendingReason != null ||
      aggregates.cards.length > 0 ||
      missingTracePayloadCount > 0);

  return (
    <header ref={headerRef} className="shrink-0 px-2 pt-1">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1">
          <div
            data-reveal
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-zinc-400"
          >
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cx('h-1.5 w-1.5 rounded-full', statusDotClass(trace.status))}
              />
              <span className={statusTextClass(trace.status)}>{trace.status}</span>
            </span>
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span className="tabular-nums">{trace.runCount} runs</span>
            {trace.projectId && (
              <>
                <span aria-hidden="true" className="text-zinc-600">
                  ·
                </span>
                <span>project {trace.projectId}</span>
              </>
            )}
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span className="tabular-nums" title={trace.startTime}>
              {formatTimestamp(trace.startTime)}
            </span>
            {env && (
              <span className="ml-1 rounded-full bg-violet-400/10 px-2.5 py-0.5 text-xs text-violet-200 ring-1 ring-violet-300/20">
                {env}
              </span>
            )}
            {trace.hasTruncatedPayloads && (
              <span
                title="One or more payloads in this trace were truncated above maxPayloadBytes and cannot be exported."
                className="inline-flex items-center gap-1 rounded-full bg-amber-400/15 px-2.5 py-0.5 text-xs font-medium text-amber-200 ring-1 ring-amber-300/30 ring-inset"
              >
                <WarningIcon aria-hidden="true" weight="fill" className="h-3 w-3 text-amber-300" />
                Truncated
              </span>
            )}
          </div>
          <div data-reveal className="mt-1.5 flex items-center gap-3">
            <h1 className="min-w-0 truncate text-[clamp(1.5rem,2.4vw,2.2rem)] leading-tight font-semibold tracking-[-0.025em] text-zinc-50">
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
                'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium whitespace-nowrap transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.97] disabled:cursor-wait disabled:opacity-60',
                trace.keep
                  ? 'border-amber-300/45 bg-amber-400/18 text-amber-100 shadow-[inset_0_1px_0_rgb(255_255_255_/_0.18),0_4px_14px_-4px_rgb(251_191_36_/_0.35)] hover:bg-amber-400/24'
                  : 'glass-chip border-white/10 text-zinc-300 hover:border-white/20 hover:text-zinc-50',
              )}
            >
              <PushPinIcon
                aria-hidden="true"
                weight={trace.keep ? 'fill' : 'bold'}
                className={cx('h-3.5 w-3.5', trace.keep ? 'text-amber-300' : 'text-zinc-400')}
              />
              <span>{trace.keep ? 'Kept' : 'Keep'}</span>
            </button>
          </div>
          {keepErr && <div className="mt-1 text-xs text-rose-300">{keepErr}</div>}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          <Segmented
            legend="Trace profile"
            value={activeProfileId}
            onChange={setActiveProfileId}
            items={profileTabs.map((tab) => ({
              key: tab.id,
              title: tab.kind === 'custom' ? 'Custom mapped profile' : undefined,
              label: (
                <>
                  {tab.kind === 'custom' && (
                    <span aria-hidden="true" className="text-violet-300">
                      ✦
                    </span>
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
                  className="glass-well flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] text-zinc-400"
                  title={[
                    `Coverage on ${customCoverage.report.total} loaded payloads: ${coverageCounts(customCoverage.report)}`,
                    ...customCoverage.report.groups
                      .filter((g) => g.mapped < g.total)
                      .slice(0, 8)
                      .map((g) => `• ${g.key}: ${coverageCounts(g)}`),
                  ].join('\n')}
                >
                  <span className={cx('font-mono', coverageTone(customCoverage.report.score))}>
                    {formatCoveragePercent(customCoverage.report.score)}
                  </span>
                  <CoverageBar report={customCoverage.report} className="w-12" />
                </span>
              )}
              {customCoverage && (
                <button
                  type="button"
                  onClick={() =>
                    mapper.openMapper({ mode: 'improve', profileId: customCoverage.profileId })
                  }
                  className="rounded-full bg-violet-400/15 px-3 py-1 text-xs text-violet-100 ring-1 ring-violet-300/25 transition-colors hover:bg-violet-400/25"
                >
                  ✦ Improve
                </button>
              )}
              <button
                type="button"
                onClick={() => mapper.openMapper({ mode: 'create' })}
                className="glass-chip rounded-full px-3 py-1 text-xs text-zinc-300 transition-colors hover:text-violet-100"
              >
                ✦ New AI profile
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="mt-3">
        <LabelBar
          traceId={trace.traceId}
          annotation={trace.annotation}
          tagGroups={tagGroups}
          onUpdated={onTraceUpdated}
          compact
        />
      </div>

      {showAggregateRow && (
        <div className="mt-3 flex flex-wrap items-stretch gap-2">
          {aggregates.pendingReason === 'missing_trace_payloads' &&
            missingTracePayloadCount > 0 && (
              <div className="glass flex items-center gap-3 rounded-2xl px-4 py-2.5">
                <span className="text-xs text-zinc-400">
                  {autoLoad && tracePayloadBatchLoading
                    ? 'Loading trace payloads for aggregates…'
                    : autoLoad
                      ? 'Waiting for trace payloads…'
                      : `Aggregates need ${missingTracePayloadCount} payload${missingTracePayloadCount === 1 ? '' : 's'} from this trace.`}
                </span>
                {!autoLoad && (
                  <button
                    type="button"
                    disabled={tracePayloadBatchLoading}
                    onClick={onLoadTracePayloads}
                    className="btn-primary rounded-full px-3.5 py-1.5 text-xs font-medium disabled:cursor-wait disabled:opacity-60"
                  >
                    {tracePayloadBatchLoading ? 'Loading…' : 'Load trace payloads'}
                  </button>
                )}
              </div>
            )}
          {aggregates.cards.map((card) => (
            <div key={card.id} data-reveal className="glass min-w-[7.5rem] rounded-2xl px-4 py-2.5">
              <div className="text-[11px] text-zinc-400">{card.label}</div>
              <div className="mt-0.5 font-mono text-lg leading-tight font-medium tracking-tight text-zinc-50 tabular-nums">
                {card.value}
              </div>
            </div>
          ))}
        </div>
      )}
    </header>
  );
}
