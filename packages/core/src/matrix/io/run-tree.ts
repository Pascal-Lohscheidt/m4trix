import type { Envelope, RunMeta } from '../agent-network/event-plane.js';
import {
  type ChildStartedEnvelope,
  isRunEndEnvelope,
  RunLifecycleEvent,
} from '../agent-network/run-lifecycle.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';

/** A run together with those begun in it (`ctx.run`, `ctx.start`), as streams carry them. */

/** Not of a detached one: that is a run of its own. */
const isChildStarted = <E extends { readonly name: string; readonly payload: unknown }>(
  event: E,
): event is E & Pick<ChildStartedEnvelope, 'payload'> =>
  event.name === RunLifecycleEvent.childStarted &&
  (event.payload as ChildStartedEnvelope['payload']).detached !== true;

type ReadRun = (run: RunMeta) => Promise<ReadonlyArray<StoredEvent>>;

/** What a resumed stream sends before it goes on live. */
export type Replay = {
  readonly events: StoredEvent[];
  /**
   * Ids of every stored event that was looked at, sent or not. Those up to the position are among
   * them: a store may have an event a while before it says so, and only then the run is told of it.
   */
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
  readonly readRun: ReadRun;
  readonly run: RunMeta;
  readonly position: string;
  readonly children: boolean;
}): Promise<Replay | undefined> {
  const { readRun, run, children } = input;
  const stored = await readRun(run);
  const at = stored.findIndex((event) => event.meta.eventId === input.position);
  const position = stored[at];
  if (!position) return undefined;

  const seen = new Set(idsOf(stored.slice(0, at + 1)));
  const events = await takeUnseen(stored, { readRun, seen, children });
  return { events, seen, position };
}

/**
 * Reads what a run has in the store that is not among the events `seen`, in its order. With
 * `children` the runs begun in it come too, each after the event that says it began, but for those
 * that were over by then. With `since` it is all from the event with that id on.
 */
export const readUnseen = async (input: {
  readonly readRun: ReadRun;
  readonly run: RunMeta;
  readonly seen: ReadonlySet<string>;
  readonly children: boolean;
  readonly since?: string | undefined;
}): Promise<StoredEvent[]> => {
  const { readRun, run, seen, since } = input;
  const stored = await readRun(run);
  const at = since === undefined ? 0 : stored.findIndex((event) => event.meta.eventId === since);
  return takeUnseen(stored.slice(Math.max(at, 0)), { ...input, seen: new Set(seen) });
};

const idsOf = (events: ReadonlyArray<StoredEvent>): string[] =>
  events.flatMap(({ meta: { eventId } }) => eventId ?? []);

/** Those of `stored`, all events of a run, that are not `seen`, which they are from then on. */
async function takeUnseen(
  stored: ReadonlyArray<StoredEvent>,
  options: {
    readonly readRun: ReadRun;
    readonly seen: Set<string>;
    readonly children: boolean;
  },
): Promise<StoredEvent[]> {
  const { readRun, seen, children } = options;
  const isSeen = ({ meta: { eventId } }: StoredEvent): boolean =>
    eventId !== undefined && seen.has(eventId);
  /** The runs that were over: all there is of them was seen. */
  const over = new Set(
    stored
      .filter((event) => event.name === RunLifecycleEvent.childEnded && isSeen(event))
      .map(({ payload }) => (payload as RunMeta).runId),
  );
  const unseen: StoredEvent[] = [];
  for (const event of stored) {
    if (!isSeen(event)) {
      unseen.push(event);
      if (event.meta.eventId !== undefined) seen.add(event.meta.eventId);
    }
    if (!children || !isChildStarted(event) || over.has(event.payload.runId)) continue;
    // One after the other: a run may have begun many, and the store has others to serve.
    unseen.push(...(await takeUnseen(await readRun(event.payload), options)));
  }
  return unseen;
}

/** True for the event that ends the run `runId` itself, not one begun in it. */
export const isEndOf = (runId: string, event: Pick<Envelope, 'name' | 'meta'>): boolean =>
  event.meta.runId === runId && isRunEndEnvelope(event);
