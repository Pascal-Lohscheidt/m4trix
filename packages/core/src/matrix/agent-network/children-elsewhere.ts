import { type LogPosition, readRun } from './conversation-reads.js';
import type { RunMeta } from './envelope.js';
import { type ChildStartedPayload, isRunEndEnvelope, RunLifecycleEvent } from './run-lifecycle.js';
import { type Conversation, hasBegunHere, type RunRegistry } from './run-registry.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';

/** A child run that goes on in another process. */
export type ChildElsewhere = {
  readonly run: RunMeta;
  /** The run it was begun in. */
  readonly parentRunId: string;
  readonly isDetached: boolean;
  /** The newest event it has, for who follows it from now on. */
  readonly last: string | undefined;
};

/** A place in a conversation, and the child runs that go on there in other processes. */
export type PositionWithChildren = LogPosition & { readonly children?: readonly ChildElsewhere[] };

/** The runs that begin in `events`, all of one run, and do not end there. */
function goingOnIn(events: readonly StoredEvent[]): Iterable<ChildStartedPayload> {
  const begun = new Map<string, ChildStartedPayload>();
  for (const { name, payload } of events) {
    const child = payload as ChildStartedPayload;
    if (name === RunLifecycleEvent.childStarted) begun.set(child.runId, child);
    if (name === RunLifecycleEvent.childEnded) begun.delete(child.runId);
  }
  return begun.values();
}

/**
 * Finds the child runs that go on at `position` in the run whose event is right before it, when that
 * is in another process: only the store knows of those. With `isNow` also what was begun in them, and
 * so on; each comes after the one it was begun in.
 */
export async function withChildren(
  from: {
    readonly store: AgentNetworkStore;
    readonly registry: RunRegistry;
    readonly conversation: Conversation;
    readonly signal?: AbortSignal;
  },
  position: Promise<LogPosition>,
  isNow: boolean,
): Promise<PositionWithChildren> {
  const { registry, conversation } = from;
  const { contextId, principalId } = conversation;
  const readOne = (run: RunMeta): Promise<readonly StoredEvent[]> =>
    readRun({ ...from, conversation: { ...conversation, contextId: run.contextId } }, run.runId);

  const found = await position;
  const { runId, eventId } = found.after ?? {};
  // Of those that go on here, the registry knows.
  const running = runId === undefined ? undefined : registry.find(runId, principalId);
  if (runId === undefined || (running && hasBegunHere(running))) return found;
  const children: ChildElsewhere[] = [];
  const add = async (parentRunId: string, events: readonly StoredEvent[]): Promise<void> => {
    for (const { runId, contextId, detached } of goingOnIn(events)) {
      const run = { runId, contextId };
      const child = { run, parentRunId, isDetached: detached === true, last: undefined };
      if (!isNow) {
        children.push(child);
        continue;
      }
      const its = await readOne(run);
      if (its.some((event) => event.meta.runId === runId && isRunEndEnvelope(event))) continue;
      children.push({ ...child, last: its[its.length - 1]?.meta.eventId });
      await add(runId, its);
    }
  };
  const events = await readOne({ runId, contextId });
  const end = events.findIndex(({ meta }) => meta.eventId === eventId);
  await add(runId, events.slice(0, end + 1));
  return { ...found, children };
}
