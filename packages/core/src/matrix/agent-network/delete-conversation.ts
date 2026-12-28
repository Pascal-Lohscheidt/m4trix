import { Effect } from 'effect';
import { assertPrincipal } from '../principal.js';
import type { AgentNetwork } from './agent-network.js';
import { childContextPrefix } from './child-context.js';
import type { ConversationScope } from './conversation-events.js';
import { assertContextId } from './given-ids.js';
import { storeKeyOf } from './history.js';
import type { RunningRun } from './run-registry.js';

const WHERE = 'app.deleteConversation';

/** @internal See `RunningNetwork.deleteConversation`. */
export async function deleteConversation(
  network: AgentNetwork,
  { contextId, principal }: ConversationScope,
): Promise<void> {
  assertContextId(contextId, WHERE);
  if (principal !== undefined) assertPrincipal(principal, WHERE);
  const store = network.getBoundedStore();
  if (!store.deleteContext) {
    throw new Error(`${WHERE}: the store cannot delete, it has no deleteContext`);
  }

  const children = childContextPrefix(contextId);
  const isInIt = ({ meta, principalId }: RunningRun): boolean =>
    principalId === principal?.id &&
    (meta.contextId === contextId || meta.contextId.startsWith(children));
  const stopped = new Set<RunningRun>();
  const next = () =>
    [...network.getRunRegistry().all()].filter((run) => isInIt(run) && !stopped.has(run));
  // An agent may begin another run with its last words.
  for (let runs = next(); runs.length > 0; runs = next()) {
    for (const run of runs) stopped.add(run);
    await Promise.all(runs.map(({ run }) => Effect.runPromise(stop(run))));
  }
  // Not before all is over: a store that has no record of runs would take what they still write.
  await store.deleteContext(storeKeyOf({ contextId, principalId: principal?.id }));
}

const stop = (run: RunningRun['run']): Effect.Effect<void> =>
  Effect.andThen(run.cancel('deleted'), run.awaitConcluded);
