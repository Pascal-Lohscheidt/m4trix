import { useCallback, useEffect, useMemo, useState } from 'react';
import { client } from '../api/client';
import { getTraceEnv, matchesTraceFilters, uniqueSorted } from '../lib/viewer';
import type { AutoUpdatePreset } from '../lib/viewer-settings';
import { presetToIntervalMs } from '../lib/viewer-settings';
import {
  DEFAULT_TRACE_FILTERS,
  type TagGroupDefinition,
  type TraceFilters,
  type TraceRow,
} from '../types';

export function useTraceList(
  autoUpdatePreset: AutoUpdatePreset,
  tagGroups?: readonly TagGroupDefinition[],
) {
  const [traces, setTraces] = useState<TraceRow[]>([]);
  const [hasMoreTraces, setHasMoreTraces] = useState(false);
  const [skippedIncompatibleCount, setSkippedIncompatibleCount] = useState(0);
  const [listErr, setListErr] = useState<string | null>(null);
  const [filters, setFilters] = useState<TraceFilters>(DEFAULT_TRACE_FILTERS);

  const fetchTraces = useCallback(async () => {
    try {
      const r = await client.traces.list.query({});
      setTraces(r.traces as TraceRow[]);
      setHasMoreTraces(Boolean(r.nextCursor));
      setSkippedIncompatibleCount(r.skippedIncompatibleCount ?? 0);
      setListErr(null);
    } catch (e) {
      setListErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void fetchTraces();
  }, [fetchTraces]);

  useEffect(() => {
    const ms = presetToIntervalMs(autoUpdatePreset);
    if (ms == null) return;
    const id = window.setInterval(() => {
      void fetchTraces();
    }, ms);
    return () => window.clearInterval(id);
  }, [autoUpdatePreset, fetchTraces]);

  const filteredTraces = useMemo(
    () => traces.filter((trace) => matchesTraceFilters(trace, filters, tagGroups)),
    [filters, tagGroups, traces],
  );
  const envOptions = useMemo(() => uniqueSorted(traces.map(getTraceEnv)), [traces]);
  const statusOptions = useMemo(() => uniqueSorted(traces.map((trace) => trace.status)), [traces]);
  const projectOptions = useMemo(
    () => uniqueSorted(traces.map((trace) => trace.projectId ?? '')),
    [traces],
  );

  return {
    traces,
    hasMoreTraces,
    skippedIncompatibleCount,
    listErr,
    filters,
    setFilters,
    fetchTraces,
    filteredTraces,
    envOptions,
    statusOptions,
    projectOptions,
  };
}
