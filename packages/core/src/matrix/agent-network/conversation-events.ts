import { Result, type Schema as S } from 'effect';
import { isEventDefinition } from '../context/context-fold.js';
import { assertPrincipal } from '../principal.js';
import type { AgentNetwork } from './agent-network.js';
import type { AgentNetworkEventDef, EventMeta } from './agent-network-event.js';
import { findNow, findPosition } from './conversation-reads.js';
import type { Envelope } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { followConversation } from './follow-conversation.js';
import type { FollowedEvent } from './followed-log.js';
import { assertContextId } from './given-ids.js';
import { internalsOf } from './plane-internals.js';
import type { ActingPrincipal } from './run-control.js';
import type { RunEventsOptions } from './run-options.js';
import { principalMeta } from './run-starter.js';
import type { RunningNetwork } from './running-network.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Which conversation, and whose: without a `principal`, an anonymous one. */
export type ConversationScope = ActingPrincipal & { readonly contextId: string };

/** Options of `app.events()`. */
export type FollowOptions = RunEventsOptions & {
  /**
   * The event to go on after: its `meta`, its SSE id, or the `head` of a page of
   * `app.history(scope).context()`. It is one that this conversation has stored: a transient one is no
   * place to go on from. `{ contextId }` alone is the place before the first event, for a conversation
   * that had none yet. Without `after`: from now on, which is when `app.events` is called.
   */
  readonly after?:
    | (Pick<EventMeta, 'contextId'> & Partial<Pick<EventMeta, 'runId' | 'eventId'>>)
    | string;
};

/** `app.events` of the app on `plane`. */
export function eventsOfConversations(
  network: AgentNetwork,
  plane: EventPlane,
): RunningNetwork['events'] {
  const { payloads, logger } = internalsOf(plane);
  const store = network.getBoundedStore();
  const registry = network.getRunRegistry();
  /** The names of events left out so far: there may be many of one. */
  const leftOut = new Set<string>();

  return (
    scope: ConversationScope,
    options: FollowOptions & { events?: readonly EventDef[] } = {},
  ) => {
    const { contextId, principal } = scope;
    const { after, children = false, events } = options;
    assertContextId(contextId, 'app.events');
    if (principal !== undefined) assertPrincipal(principal, 'app.events');
    if (events !== undefined && !(Array.isArray(events) && events.every(isEventDefinition))) {
      throw new Error('app.events: events must be an array of events (AgentNetworkEvent.of)');
    }
    if (events?.length === 0) {
      throw new Error(
        'app.events: events is empty, so none would come. Leave it out for all events',
      );
    }
    const only = events && new Map(events.map((def) => [def.name, def]));
    const conversation = { contextId, ...principalMeta(principal) };
    const log = { store, registry, conversation };
    const position = after === undefined ? findNow(log) : findPosition(log, after);
    // Who reads is told. Nobody may.
    position.catch(() => {});

    const view = ({ name, meta, stored, told }: FollowedEvent): Envelope | undefined => {
      if (only && !only.has(name)) return undefined;
      if (told || !stored) return told?.envelope;
      const payload = payloads.readStored({ name, meta, payload: stored.payload }, only?.get(name));
      if (Result.isSuccess(payload)) return { name, meta, payload: payload.success };
      if (!leftOut.has(name)) {
        leftOut.add(name);
        logger.warn(
          `[m4trix] app.events left out ${JSON.stringify(name)} (${meta.eventId}), and will leave out ` +
            "others like it: its stored payload does not decode with the event's schema (change " +
            `schemas so that stored events still do): ${payload.failure}`,
          { event: name, eventId: meta.eventId },
        );
      }
      return undefined;
    };
    return {
      [Symbol.asyncIterator]: () =>
        followConversation({
          registry,
          store,
          conversation,
          position,
          fromNow: after === undefined,
          children,
          view,
          plane,
        }),
    } as AsyncIterable<never>;
  };
}
