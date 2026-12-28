import type { Envelope, RunMeta } from '../agent-network/event-plane.js';
import {
  type ChildStartedEnvelope,
  isRunEndEnvelope,
  RunLifecycleEvent,
} from '../agent-network/run-lifecycle.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';

/** A run together with those begun in it (`ctx.run`, `ctx.start`), as streams carry them. */

const isChildStarted = <E extends { readonly name: string }>(
  event: E,
): event is E & Pick<ChildStartedEnvelope, 'payload'> =>
  event.name === RunLifecycleEvent.childStarted;

/**
 * Tells the events of the run `runId`, and of all runs begun in it, from those of others. It has to
 * be asked about every event, in the order they were published: a run says that it began another
 * one before that one's first event.
 */
export function createTreeFilter(runId: string): (event: Envelope) => boolean {
  const runs = new Set([runId]);
  return (event) => {
    if (!runs.has(event.meta.runId)) return false;
    if (isChildStarted(event)) runs.add(event.payload.runId);
    return true;
  };
}

/** What a resumed stream sends before it goes on live. */
export type Replay = {
  readonly events: StoredEvent[];
  /** Ids of every stored event that was looked at, sent or not. */
  readonly seen: ReadonlySet<string>;
  /** The event the stream resumes after. */
  readonly position: StoredEvent;
};

/**
 * Reads what a stream of `run` has to send again after `position` (an event id); `undefined` when
 * the run has no such event.
 *
 * With `children` the runs begun in it come too, each right after the event that says it began. A
 * position is one of the run itself and does not say how much of another run was sent, so those
 * going on at the position come from their beginning. Those over by then have been sent.
 */
export async function readReplay(input: {
  readonly readRun: (run: RunMeta) => Promise<ReadonlyArray<StoredEvent>>;
  readonly run: RunMeta;
  readonly position: string;
  readonly children: boolean;
}): Promise<Replay | undefined> {
  const { readRun, run, children } = input;
  const stored = await readRun(run);
  const at = stored.findIndex((event) => event.meta.eventId === input.position);
  const position = stored[at];
  if (!position) return undefined;

  const events: StoredEvent[] = [];
  const seen = new Set<string>();
  const replay = async (run: ReadonlyArray<StoredEvent>): Promise<void> => {
    for (const event of run) {
      const id = event.meta.eventId;
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      events.push(event);
      // One after the other: a run may have begun many, and the store has others to serve.
      if (children && isChildStarted(event)) await replay(await readRun(event.payload));
    }
  };
  if (children) {
    const goingOn = new Map<string, RunMeta>();
    for (const event of stored.slice(0, at + 1)) {
      if (isChildStarted(event)) goingOn.set(event.payload.runId, event.payload);
      if (event.name === RunLifecycleEvent.childEnded) {
        goingOn.delete((event.payload as RunMeta).runId);
      }
    }
    for (const child of goingOn.values()) await replay(await readRun(child));
  }
  await replay(stored.slice(at + 1));
  return { events, seen, position };
}

/** True for the event that ends the run `runId` itself, not one begun in it. */
export const isEndOf = (runId: string, event: Pick<Envelope, 'name' | 'meta'>): boolean =>
  event.meta.runId === runId && isRunEndEnvelope(event);
