import type { NetworkLogger } from '../logger.js';
import type { RunMeta } from './envelope.js';
import type { FailedOutcome } from './run-lifecycle.js';

/**
 * Logs a failure that no code of the app is told of: that of the run `meta`, or with `goesOn` that
 * of an agent, which the run survives. Clients only read a general sentence (see `tellClient`), so
 * without it nobody would know.
 */
export function logFailure(
  logger: Required<NetworkLogger>,
  { runId, contextId }: RunMeta,
  { error, payload }: FailedOutcome,
  { goesOn = false } = {},
): void {
  const { agentId, error: about } = payload;
  const agent = agentId === undefined ? '' : ` in agent "${agentId}"`;
  const what = goesOn
    ? `agent "${agentId}" failed in run ${runId} (${about.kind}), which goes on`
    : `run ${runId} failed (${about.kind})${agent}`;
  logger.error(`[m4trix] ${what}:`, error, {
    runId,
    contextId,
    ...(agentId !== undefined && { agentId }),
    kind: about.kind,
  });
}
