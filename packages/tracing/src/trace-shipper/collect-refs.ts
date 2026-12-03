import type { Dirent } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { upcastRun } from '../schema.js';
import type { TraceRun } from '../types.js';
import { toRef } from './paths.js';

export async function readRunsFile(localPath: string): Promise<TraceRun[]> {
  const content = await readFile(localPath, 'utf-8');
  return content
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => upcastRun(JSON.parse(line) as unknown));
}

export function collectPayloadRefs(runs: TraceRun[]): string[] {
  const refs = new Set<string>();
  for (const run of runs) {
    if (run.inputRef) refs.add(run.inputRef);
    if (run.outputRef) refs.add(run.outputRef);
    if (run.eventsRef) refs.add(run.eventsRef);
  }
  return [...refs];
}

/**
 * A payload is replicated once its local file is gone: the tracer writes a payload before any run
 * that references it, and the shipper deletes it only after a successful upload.
 */
export async function payloadRefsReplicated(root: string, refs: string[]): Promise<boolean> {
  for (const ref of refs) {
    const localPath = join(root, ref);
    toRef(root, localPath); // throws for refs that escape the root
    try {
      await access(localPath);
      return false;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return true;
}

/**
 * Content-addressed blobs referenced inside payloads live under `traces/<traceId>/payloads/_blobs`.
 * They are replicated once no local files remain in that directory.
 */
export async function blobsDirReplicated(root: string, traceId: string): Promise<boolean> {
  const blobsDir = join(root, 'traces', traceId, 'payloads', '_blobs');
  toRef(root, blobsDir); // throws if traceId escapes the root
  return !(await containsLocalFiles(blobsDir));
}

async function containsLocalFiles(dir: string): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) return true;
    if (await containsLocalFiles(join(dir, entry.name))) return true;
  }
  return false;
}
