import { Result } from 'effect';
import type { AfterCrash } from '../after-crash.js';
import type { NetworkLogger } from '../logger.js';
import type { EarlierWork } from './earlier-work.js';
import type { Envelope } from './envelope.js';
import type { EventPayloads } from './event-payloads.js';
import { type ChildStartedEnvelope, isReservedEventName } from './run-lifecycle.js';
import { isSameJson } from './same-json.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/** A run that an agent began in a process that is gone. */
export type EarlierChild = {
  /** What the run it was begun in says of it. */
  readonly started: ChildStartedEnvelope;
  /**
   * The event it began with, as far as this process has read it; `undefined` for one that was still
   * in line for its conversation: there is no such run.
   */
  readonly start: { readonly eventId: string; readonly payload?: unknown } | undefined;
  /** By `ctx.run`, which waits for its answer. */
  readonly isAwaited: boolean;
};

/**
 * What an agent has done with an event in the processes before this one, while it handles that once
 * more. Its logic takes the same steps again: so the n-th emit of an event is the n-th one that the
 * log has of it, and is not published another time. What a tool does is counted for each of its calls,
 * as those go on side by side.
 *
 * Each of the methods answers with what is next: call it once for every step.
 */
export type EarlierInvocation = {
  /** The event that the log has for an emit of `name`; `undefined` for one that is new. */
  readonly emitted: (name: string, toolCallId: string | undefined) => StoredEvent | undefined;
  /** The same for the request of an `ask`. */
  readonly asked: (name: string, toolCallId: string | undefined) => StoredEvent | undefined;
  /** The run that was begun with the event `name`. */
  readonly begun: (
    name: string,
    toolCallId: string | undefined,
    how: { readonly isDetached: boolean },
  ) => EarlierChild | undefined;
  /** The correlations of all that it has asked. */
  readonly asks: readonly string[];
  /** The runs it waited for, and has not come to again. */
  readonly unclaimed: () => readonly EarlierChild[];
};

/** Hands out `items` in their order, each once: those of one name and tool call are a line. */
function linesOf<T>(items: ReadonlyArray<readonly [name: string, call: string | undefined, T]>) {
  const lines = new Map<string, T[]>();
  const keyOf = (name: string, call: string | undefined): string => JSON.stringify([name, call]);
  for (const [name, call, item] of items) {
    const line = lines.get(keyOf(name, call));
    if (line) line.push(item);
    else lines.set(keyOf(name, call), [item]);
  }
  return {
    next: (name: string, call: string | undefined): T | undefined =>
      lines.get(keyOf(name, call))?.shift(),
    left: (): T[] => [...lines.values()].flat(),
  };
}

export function createEarlierInvocation(of: {
  readonly agentId: string;
  /** The event that it handles. */
  readonly eventId: string;
  readonly work: Pick<EarlierWork, 'log'>;
  /** All that were begun in the run. */
  readonly children: readonly EarlierChild[];
  /** With `continue`, only what tools do is found again: the logic itself goes on from where it was. */
  readonly afterCrash: AfterCrash;
}): EarlierInvocation {
  const { agentId, eventId, work, children, afterCrash } = of;
  const isFound = (call: string | undefined): boolean =>
    afterCrash !== 'continue' || call !== undefined;

  const emits: Array<readonly [string, string | undefined, StoredEvent]> = [];
  const requests: typeof emits = [];
  const asks: string[] = [];
  for (const event of work.log) {
    const { name, meta } = event;
    if (meta.agent !== agentId || meta.causationId !== eventId || isReservedEventName(name)) {
      continue;
    }
    const line = isAsk(event) ? requests : emits;
    if (isAsk(event)) asks.push(event.meta.eventId);
    if (isFound(meta.toolCallId)) line.push([name, meta.toolCallId, event]);
  }
  const emitted = linesOf(emits);
  const asked = linesOf(requests);

  const own = children.filter(
    ({ started: { meta, payload } }) => meta.causationId === eventId && payload.agent === agentId,
  );
  const runsOf = (isDetached: boolean) =>
    linesOf(
      own.flatMap((child) => {
        const { meta, payload } = child.started;
        const isOne = (payload.detached === true) === isDetached && isFound(meta.toolCallId);
        return isOne ? [[payload.event, meta.toolCallId, child] as const] : [];
      }),
    );
  const begun = runsOf(false);
  const detached = runsOf(true);
  const isClaimed = new Set<EarlierChild>();

  return {
    emitted: emitted.next,
    asked: asked.next,
    begun: (name, call, { isDetached }) => {
      const child = (isDetached ? detached : begun).next(name, call);
      if (child) isClaimed.add(child);
      return child;
    },
    asks,
    unclaimed: () => own.filter((child) => child.isAwaited && !isClaimed.has(child)),
  };
}

/** Whether the event is the request of an `ask`: that has a correlation of its own, which is its id. */
export const isAsk = (
  event: StoredEvent,
): event is StoredEvent & { meta: { eventId: string; correlationId: string } } =>
  event.meta.agent !== undefined &&
  event.meta.eventId !== undefined &&
  event.meta.correlationId === event.meta.eventId;

/**
 * Says that an agent did something else this time than what is stored of it, which counts: once for each
 * event. `did`: what the agent has done, for the message.
 */
export function createComparison(own: {
  readonly agentId: string;
  readonly runId: string;
  readonly payloads: Pick<EventPayloads, 'storedCopyOf'>;
  readonly logger: Pick<Required<NetworkLogger>, 'warn'>;
}): (did: string, stored: { readonly payload?: unknown }, now: Envelope) => void {
  const { agentId, runId, payloads, logger } = own;
  const told = new Set<string>();
  return (did, stored, now) => {
    const { name } = now;
    if (told.has(name)) return;
    const copy = payloads.storedCopyOf(now, []);
    if (Result.isFailure(copy) || isSameJson(stored.payload, copy.success.payload)) return;
    told.add(name);
    logger.warn(
      `[m4trix] agent "${agentId}" ${did} "${name}" once more after a crash, with another payload ` +
        'than before. The one that is stored counts. Put what comes out differently each time, such ' +
        'as a model call, the time or a random id, in ctx.once(key, fn): then it is the same',
      { event: name, agentId, runId },
    );
  };
}
