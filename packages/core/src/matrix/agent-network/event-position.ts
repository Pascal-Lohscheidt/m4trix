import type { EventMeta } from './agent-network-event.js';

/**
 * SSE ids: where an event is in the log of its conversation, as clients send it back
 * (`Last-Event-ID`).
 */

/** What an event is found by. */
export type EventPosition = Pick<EventMeta, 'contextId' | 'runId' | 'eventId'>;

/**
 * The SSE id of a durable event: `<contextId>/<runId>/<eventId>` (each URI-encoded). It is the same
 * on the stream of its run and on that of its conversation. A reconnect sends it back as
 * `Last-Event-ID`; it identifies the run by itself, so resuming works whatever `requestToRunId`
 * returns. Ids are never trusted beyond that: a resume reads the store in the namespace of the
 * request's own principal.
 */
export function sseEventId(
  meta: Pick<EventMeta, 'contextId' | 'runId' | 'eventId'>,
): string | undefined {
  if (meta.eventId === undefined) return undefined;
  return [meta.contextId, meta.runId, meta.eventId].map(encodeURIComponent).join('/');
}

/** The parts of an SSE id; `undefined` for anything that has not three of them. */
function partsOf(id: string): [contextId: string, runId: string, eventId: string] | undefined {
  const parts = id.split('/');
  if (parts.length !== 3) return undefined;
  try {
    return parts.map(decodeURIComponent) as [string, string, string];
  } catch {
    return undefined;
  }
}

/** The event an SSE id names; `undefined` for anything `sseEventId` did not produce. */
export function parseSseEventId(id: string): Required<EventPosition> | undefined {
  const [contextId, runId, eventId] = partsOf(id) ?? [];
  if (!contextId || !runId || !eventId) return undefined;
  return { contextId, runId, eventId };
}

/**
 * The id a stream of a conversation begins with in which nothing has happened yet: the position
 * before its first event. On the stream of a run it says nothing.
 */
export const beginningId = (contextId: string): string => `${encodeURIComponent(contextId)}//`;
