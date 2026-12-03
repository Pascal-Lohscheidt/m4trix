import { useCallback, useEffect, useState } from 'react';
import { client } from '../api/client';
import { normalizeTagGroups } from '../lib/curation';
import type { ProjectTagGroupsConfig, TagGroupDefinition } from '../types';

export function useProjectTagGroups(projectId?: string) {
  const [config, setConfig] = useState<ProjectTagGroupsConfig | null>(null);
  const [groups, setGroups] = useState<TagGroupDefinition[]>(() => normalizeTagGroups());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await client.projects.getTagGroups.query(projectId ? { projectId } : {});
      setConfig(next);
      setGroups(normalizeTagGroups(next.groups));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveGroups = useCallback(
    async (nextGroups: TagGroupDefinition[], updatedBy?: string) => {
      setSaving(true);
      setError(null);
      try {
        const saved = await client.projects.putTagGroups.mutate({
          ...(projectId ? { projectId } : {}),
          groups: nextGroups,
          ...(updatedBy?.trim() ? { updatedBy: updatedBy.trim() } : {}),
        });
        setConfig(saved);
        setGroups(normalizeTagGroups(saved.groups));
        return saved;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        throw e;
      } finally {
        setSaving(false);
      }
    },
    [projectId],
  );

  return {
    config,
    groups,
    loading,
    saving,
    error,
    refresh,
    saveGroups,
  };
}
