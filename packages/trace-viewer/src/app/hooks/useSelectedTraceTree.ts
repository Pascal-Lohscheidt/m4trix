import { useCallback, useEffect, useRef, useState } from 'react';
import { client } from '../api/client';
import type { RunNode, TraceRow, TraceTree } from '../types';

export function useSelectedTraceTree(traceId: string | null) {
  const [tree, setTree] = useState<TraceTree | null>(null);
  const [treeErr, setTreeErr] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const loadTree = useCallback(
    async (clearBeforeLoad: boolean) => {
      const requestId = ++requestIdRef.current;
      if (clearBeforeLoad) {
        // Drop the previous trace right away so its runs never pair with the new selection.
        setTree(null);
        setTreeErr(null);
      }
      if (!traceId) return;
      try {
        const r = await client.traces.getTree.query({ traceId });
        if (requestIdRef.current !== requestId) return;
        if (!r) {
          setTreeErr('Trace not found');
          return;
        }
        setTree({ trace: r.trace as TraceRow, root: r.root as RunNode });
        setTreeErr(null);
      } catch (e) {
        if (requestIdRef.current !== requestId) return;
        setTreeErr(e instanceof Error ? e.message : String(e));
      }
    },
    [traceId],
  );

  useEffect(() => {
    void loadTree(true);
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadTree]);

  const refresh = useCallback(async () => {
    await loadTree(false);
  }, [loadTree]);

  return { tree, treeErr, refresh };
}
