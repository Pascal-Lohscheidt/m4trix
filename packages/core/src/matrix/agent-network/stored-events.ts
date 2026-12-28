import { Result, type Schema as S } from 'effect';
import type { NetworkLogger } from '../logger.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import type { EventPayloads } from './event-payloads.js';
import type { StoredEvent } from './stores/agent-network-store.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/**
 * Makes stored events what agents get: their payloads decoded, with the schema of the event or that
 * of `def` when the network knows none. `undefined` for one that does not decode any more, which is
 * logged once for each kind of event; `where` says who leaves it out.
 */
export function createStoredReader(
  { payloads, logger }: { payloads: EventPayloads; logger: Required<NetworkLogger> },
  where: string,
): (event: StoredEvent, def?: EventDef) => Envelope | undefined {
  /** The names of events left out so far: there may be many of one. */
  const leftOut = new Set<string>();
  return ({ name, meta, payload: stored }, def) => {
    const payload = payloads.readStored({ name, meta, payload: stored }, def);
    if (Result.isSuccess(payload)) return { name, meta, payload: payload.success };
    if (!leftOut.has(name)) {
      leftOut.add(name);
      logger.warn(
        `[m4trix] ${where} left out ${JSON.stringify(name)} (${meta.eventId}), and will leave out ` +
          "others like it: its stored payload does not decode with the event's schema (change " +
          `schemas so that stored events still do): ${payload.failure}`,
        { event: name, eventId: meta.eventId },
      );
    }
    return undefined;
  };
}
