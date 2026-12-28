import type { NetworkLogger } from '../logger.js';
import type { RunMeta } from './envelope.js';
import type { FailedOutcome } from './run-lifecycle.js';

/**
 * Logs a failure that no code of the app is told of: that of the run `meta`, or with `andRun` that
 * of an agent, which changes nothing for the run. Clients only read a general sentence (see
 * `tellClient`), so without it nobody would know. With `isUnasked` code of the app has the handle of
 * the run, and could have asked.
 */
export function logFailure(
  logger: Required<NetworkLogger>,
  { runId, contextId }: RunMeta,
  { error, payload }: FailedOutcome,
  {
    andRun,
    isUnasked = false,
  }: { readonly andRun?: 'goes on' | 'had completed before'; readonly isUnasked?: boolean } = {},
): void {
  const { agentId, error: about } = payload;
  const agent = agentId === undefined ? '' : ` in agent "${agentId}"`;
  const what = andRun
    ? `agent "${agentId}" failed in run ${runId} (${about.kind}), which ${andRun}`
    : `run ${runId} failed (${about.kind})${agent}${isUnasked ? UNASKED : ''}`;
  logger.error(`[m4trix] ${what}:`, error, {
    runId,
    contextId,
    ...(agentId !== undefined && { agentId }),
    kind: about.kind,
  });
}

const UNASKED = ', and nobody has asked for its outcome';

/**
 * Whether `error` only says that the work of `signal` was stopped: it is what the signal gives as
 * its reason, or what `fetch`, a timer or the runtime throws then, or has one of them as its cause.
 */
export function isAbortOf(signal: AbortSignal, error: unknown): boolean {
  if (!signal.aborted) return false;
  const seen = new Set<unknown>();
  let cause = error;
  while (cause instanceof Error && !seen.has(cause)) {
    if (cause === signal.reason || ABORTS.has(cause.name)) return true;
    seen.add(cause);
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

const ABORTS: ReadonlySet<string> = new Set(['AbortError', 'AgentAbortedError']);
