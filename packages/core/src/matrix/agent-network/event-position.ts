import type { EventMeta } from './agent-network-event.js';
import { isText } from './given-ids.js';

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
 *
 * For a `contextId` alone it is the id of the place before the first event of the conversation:
 * where the stream of one goes on that had no events when it was loaded.
 */
export function sseEventId(
  meta: Pick<EventMeta, 'contextId'> & Partial<Pick<EventMeta, 'runId' | 'eventId'>>,
): string | undefined {
  if (meta.runId === undefined && meta.eventId === undefined) return beginningId(meta.contextId);
  if (meta.runId === undefined || meta.eventId === undefined) return undefined;
  const [contextId, runId, eventId] = [meta.contextId, meta.runId, meta.eventId].map(
    encodeURIComponent,
  ) as [string, string, string];
  // A `~` is not escaped, and means something here (see `idBefore`).
  return [contextId, runId, eventId.replace(/^~/, '%7E')].join('/');
}

/**
 * The SSE id of the place right before the event a run begins with: that of the event, marked with a
 * `~`. A client that waits for its run to have its turn has it, as nothing of the run is stored yet:
 * who comes back with it gets that event, too.
 */
export const idBefore = ({ contextId, runId, eventId }: Required<EventPosition>): string =>
  `${[contextId, runId].map(encodeURIComponent).join('/')}/~${encodeURIComponent(eventId)}`;

/** The event an SSE id names, and whether the place is before it (`idBefore`) or after it. */
export type ParsedPosition = Required<EventPosition> & { readonly isBefore: boolean };

/** `undefined` for anything that neither `sseEventId` nor `idBefore` produced. */
export function parseSseEventId(id: string): ParsedPosition | undefined {
  const parts = id.split('/');
  const [, , last] = parts;
  if (parts.length !== 3 || last === undefined) return undefined;
  const isBefore = last.startsWith('~');
  if (isBefore) parts[2] = last.slice(1);
  try {
    const ids = parts.map(decodeURIComponent);
    // One that is no text is in no store, and a database would fail to look for it.
    if (!ids.every((part) => part !== '' && isText(part))) return undefined;
    const [contextId, runId, eventId] = ids as [string, string, string];
    return { contextId, runId, eventId, isBefore };
  } catch {
    return undefined;
  }
}

/**
 * The id a stream of a conversation begins with in which nothing has happened yet: the position
 * before its first event. On the stream of a run it says nothing.
 */
export const beginningId = (contextId: string): string => `${encodeURIComponent(contextId)}//`;
