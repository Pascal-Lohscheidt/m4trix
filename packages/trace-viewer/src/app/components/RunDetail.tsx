import { RobotIcon, WarningCircleIcon, WarningIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import {
  formatTruncatedParts,
  isModelCallRun,
  isTruncatedRun,
  readAnnotationCorrection,
} from '../lib/curation';
import { cx, formatLatency, formatTimestamp, statusDotClass, statusTextClass } from '../lib/viewer';
import { useViewerSettings } from '../state/viewer-settings-context';
import type { RunNode, TagGroupDefinition, TraceAnnotation } from '../types';
import { CorrectionEditor } from './CorrectionEditor';
import { LabelBar } from './LabelBar';
import { GlassCard } from './ui/GlassCard';

type RunDetailProps = {
  traceId: string;
  traceAnnotation?: TraceAnnotation;
  run: RunNode | null;
  payloadCache: Record<string, unknown>;
  payloadLoading: string | null;
  onLoadPayload: (ref: string) => void;
  tagGroups: readonly TagGroupDefinition[];
  onRunUpdated: () => void | Promise<void>;
};

export function RunDetail(props: RunDetailProps): ReactNode {
  const {
    traceId,
    traceAnnotation,
    run,
    payloadCache,
    payloadLoading,
    onLoadPayload,
    tagGroups,
    onRunUpdated,
  } = props;
  const { activeProfile: profile } = useViewerSettings();

  const truncated = isTruncatedRun(run);
  const truncatedParts = formatTruncatedParts(run?.truncated);
  const showCorrection = isModelCallRun(run);
  const agentRef =
    run?.agent ?? (run?.type === 'agent' ? { name: run.name, runId: run.runId } : null);

  return (
    <GlassCard title="Run detail" className="min-h-0 min-w-0 flex-1">
      {!run && <div className="px-1 text-xs text-zinc-500">Select a run in the tree.</div>}
      {run && (
        <div className="px-1 text-[13px] text-zinc-300">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="min-w-0 text-base leading-snug font-semibold tracking-tight break-words text-zinc-50">
              {run.name}
            </h3>
            {truncated && (
              <span
                title={`Truncated payload: ${truncatedParts}`}
                className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-200 ring-1 ring-amber-400/30 ring-inset"
              >
                <WarningIcon aria-hidden="true" weight="fill" className="h-3 w-3 text-amber-300" />
                Truncated{truncatedParts ? ` (${truncatedParts})` : ''}
              </span>
            )}
          </div>

          {/* Compact single-row horizontal metadata bar */}
          <dl className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 border-y border-[var(--border-muted)] py-2 text-xs tabular-nums">
            <div className="flex items-center gap-1.5">
              <dt className="text-zinc-500">Status</dt>
              <dd className="m-0 inline-flex items-center gap-1.5 font-medium">
                <span
                  aria-hidden="true"
                  className={cx('h-1.5 w-1.5 rounded-full', statusDotClass(run.status))}
                />
                <span className={statusTextClass(run.status)}>{run.status}</span>
              </dd>
            </div>
            <div className="flex items-center gap-1.5">
              <dt className="text-zinc-500">Latency</dt>
              <dd className="m-0 font-mono font-medium text-zinc-100">
                {run.latencyMs != null ? formatLatency(run.latencyMs) : '—'}
              </dd>
            </div>
            <div className="flex items-center gap-1.5">
              <dt className="text-zinc-500">Type</dt>
              <dd className="m-0 font-mono text-zinc-200">{run.type}</dd>
            </div>
            {agentRef && (
              <div className="flex items-center gap-1.5">
                <dt className="text-zinc-500">Agent</dt>
                <dd className="m-0">
                  <span
                    title={`Agent run: ${agentRef.runId}`}
                    className="inline-flex items-center gap-1 rounded-full border border-indigo-400/30 bg-indigo-500/12 px-2 py-0.5 font-mono text-[11px] font-medium text-indigo-200"
                  >
                    <RobotIcon
                      aria-hidden="true"
                      weight="bold"
                      className="h-3 w-3 shrink-0 text-indigo-300"
                    />
                    {agentRef.name}
                  </span>
                </dd>
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <dt className="text-zinc-500">Time</dt>
              <dd
                className="m-0 font-mono text-zinc-300"
                title={run.endTime ? `${run.startTime} → ${run.endTime}` : run.startTime}
              >
                {formatTimestamp(run.startTime)}
                {run.endTime ? (
                  <>
                    <span className="mx-1 text-zinc-600">→</span>
                    {formatTimestamp(run.endTime)}
                  </>
                ) : null}
              </dd>
            </div>
          </dl>

          <div className="mt-2.5">
            <LabelBar
              traceId={traceId}
              runId={run.runId}
              annotation={run.annotation}
              inheritedAnnotation={traceAnnotation}
              tagGroups={tagGroups}
              onUpdated={onRunUpdated}
              compact
            />
          </div>

          {showCorrection && (
            <div className="mt-2.5">
              <CorrectionEditor
                key={run.runId}
                traceId={traceId}
                runId={run.runId}
                existingCorrection={readAnnotationCorrection(run.annotation)}
                onSaved={onRunUpdated}
              />
            </div>
          )}

          {run.error && (
            <div className="mt-2.5 flex gap-2 rounded-lg bg-rose-500/10 p-2.5 text-rose-200 ring-1 ring-rose-400/20 ring-inset">
              <WarningCircleIcon
                aria-hidden="true"
                weight="fill"
                className="mt-px h-4 w-4 shrink-0 text-rose-400"
              />
              <div className="min-w-0 break-words">
                {run.error.type && (
                  <div className="font-medium text-rose-100">{run.error.type}</div>
                )}
                {run.error.message}
              </div>
            </div>
          )}

          <div>
            {profile.renderMetadata({
              run,
              payloadCache,
              payloadLoading,
              onLoadPayload,
            })}
            {profile.renderInput({
              run,
              payloadCache,
              payloadLoading,
              onLoadPayload,
            })}
            {profile.renderOutput({
              run,
              payloadCache,
              payloadLoading,
              onLoadPayload,
            })}
          </div>
        </div>
      )}
    </GlassCard>
  );
}
