import { rememberAnswer } from './child-ended.js';
import type { Envelope } from './envelope.js';
import { storeKeyOf } from './history.js';
import type { ChildEndedPayload } from './run-lifecycle.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';

/**
 * Finds the answer that `ended`, an `m4trix:child.ended` from the store, only names, in the
 * conversation of the run that gave it: so the logic of an agent gets it with the event (see
 * `triggerOf`), as it does in the process in which that run ended. An answer that is a transient
 * event was never stored: of that there is no more than its name.
 */
export async function recallAnswer(
  store: Pick<AgentNetworkStore, 'readRun'>,
  { meta: { principalId }, payload }: Envelope,
): Promise<void> {
  const { runId, contextId, result } = payload as ChildEndedPayload;
  if (!result) return;
  const key = storeKeyOf({ contextId, ...(principalId !== undefined && { principalId }) });
  const events = await store.readRun(key, runId);
  const answer = events.find(({ meta }) => meta.eventId === result.meta.eventId);
  if (answer) rememberAnswer(payload as object, answer);
}
