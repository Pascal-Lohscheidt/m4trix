import type { AgentNetwork } from '../agent-network/agent-network.js';
import { isChildContext } from '../agent-network/child-context.js';
import { withChildren } from '../agent-network/children-elsewhere.js';
import { findId, findNow } from '../agent-network/conversation-reads.js';
import type { Envelope } from '../agent-network/envelope.js';
import { type EventPlane, wireEnvelope } from '../agent-network/event-plane.js';
import { beginningId, sseEventId } from '../agent-network/event-position.js';
import { followConversation } from '../agent-network/follow-conversation.js';
import type { FollowedEvent } from '../agent-network/followed-log.js';
import { runElsewhere } from '../agent-network/run-control.js';
import { PositionNotFoundError } from '../agent-network/run-errors.js';
import { isRunEndEnvelope, RunLifecycleEvent } from '../agent-network/run-lifecycle.js';
import { principalMeta } from '../agent-network/run-starter.js';
import type { StoredEvent } from '../agent-network/stores/agent-network-store.js';
import type { Principal } from '../principal.js';
import { type ClientFailure, tellClient } from './client-errors.js';
import { ExposeConversationNotFoundError, ExposeValidationError } from './expose-errors.js';
import { idIssues, positionOf, signalOf } from './request-payload.js';
import type { ExposedStream, ExposeRequest, StreamFactory } from './types.js';

/**
 * `createConversationStream` of a handle: the stream of the conversation a request names,
 * across its runs. It starts and publishes nothing.
 */
export function conversationStreams(input: {
  readonly network: AgentNetwork;
  /** That of the app, which ends the stream; without an app the client ends it. */
  readonly plane: EventPlane | undefined;
  readonly authorize: (req: ExposeRequest) => Promise<Principal | undefined>;
  /** Whether a stream of the handle has the event: it is on its channel, and one of its `events`. */
  readonly carries: (event: Pick<FollowedEvent, 'name' | 'meta' | 'channels'>) => boolean;
  /** Whether the client gets the events of child runs. */
  readonly children: boolean;
  readonly errorMessage: (failure: ClientFailure) => string;
  readonly toolFiles: boolean | undefined;
}): StreamFactory {
  const { network, plane, authorize, carries, children, errorMessage, toolFiles } = input;
  const store = network.getBoundedStore();
  const registry = network.getRunRegistry();
  const { tails, readers, takerOf } = network.getRunPlaces();

  /** The stream of a request, which follows from now on until `leave()`. */
  const open = async (
    req: ExposeRequest,
  ): Promise<{ readonly stream: ExposedStream; readonly leave: () => void }> => {
    const principal = await authorize(req);
    const { contextId = '' } = req;
    // Whether there is one or not: only agents know the conversations of their child runs.
    if (isChildContext(contextId)) throw new ExposeConversationNotFoundError();
    const issues = idIssues({ contextId });
    if (issues.length > 0) throw new ExposeValidationError(issues);
    const conversation = { contextId, ...principalMeta(principal) };
    const lastEventId = positionOf(req);
    const signal = signalOf(req);
    const log = { store, registry, takerOf, conversation, signal };
    const isNow = lastEventId === undefined;
    const found = isNow ? findNow(log) : findId(log, lastEventId);
    const position = tails && children ? withChildren(log, found, isNow) : found;
    // Before there is an answer: a position that is not there is a 404.
    const startId = await position.then(
      ({ after }) => (after ? sseEventId(after) : beginningId(contextId)),
      (error) => {
        const isUnknown = isNow || error instanceof PositionNotFoundError;
        if (isUnknown && !signal?.aborted) throw error;
        // The store failed. Reading the stream fails with that, too, and ends it, so an
        // `EventSource` comes back. An error for an answer would keep it away for good.
        return lastEventId;
      },
    );

    const ids = new WeakMap<Envelope, string>();
    const view = (event: FollowedEvent, isInConversation: boolean): Envelope | undefined => {
      const { name, meta, stored, told } = event;
      // A detached run is no part of another one, but not one of the conversation either.
      const isOfChild = meta.parentRunId !== undefined || !isInConversation;
      if (isOfChild && !children) return undefined;
      // As on the stream of a run: its end always comes, and that it waits for its turn.
      const isAlwaysSent =
        !isOfChild && (isRunEndEnvelope(event) || name === RunLifecycleEvent.queued);
      if (!isAlwaysSent && !carries(event)) return undefined;
      // What the client gets later is made of what the store has, so it gets the same now.
      const envelope = stored ? toEnvelope(stored) : wireEnvelope(told.plane, told.envelope);
      const sent = tellClient(envelope, { errorMessage, children, toolFiles });
      const id = stored && isInConversation ? sseEventId(meta) : undefined;
      if (id !== undefined) ids.set(sent, id);
      return sent;
    };

    const events = followConversation({
      registry,
      store,
      tails,
      readers,
      elsewhere: (run) => runElsewhere(network, plane, run),
      conversation,
      position,
      fromNow: isNow,
      children,
      view,
      plane,
    });
    // Asked for now, so it follows from here on: a client may send something once it has its answer.
    let first: ReturnType<typeof events.next> | undefined = events.next();
    first.catch(() => {});

    const stream: ExposedStream = {
      contextId,
      startId,
      idOf: (envelope) => ids.get(envelope),
      errorMessage,
      async *[Symbol.asyncIterator](): AsyncIterableIterator<Envelope> {
        try {
          for (;;) {
            const next = await (first ?? events.next());
            first = undefined;
            if (next.done) return;
            yield next.value;
          }
        } catch (error) {
          // The client is gone, or the conversation: then it is told so when it comes back.
          if (!signal?.aborted && !(error instanceof PositionNotFoundError)) throw error;
        }
      },
    };
    return { stream, leave: () => void events.return?.() };
  };

  return async (req, consumer) => {
    const { stream, leave } = await open(req);
    const signal = signalOf(req);
    // Ends a read that waits, too.
    signal?.addEventListener('abort', leave, { once: true });
    if (signal?.aborted) leave();
    try {
      return await consumer(stream);
    } finally {
      signal?.removeEventListener('abort', leave);
      leave();
    }
  };
}

/** A stored event as the envelope a stream yields (without its storage-only `channels`). */
export function toEnvelope(event: StoredEvent): Envelope {
  const { channels: _channels, ...envelope } = event;
  return envelope;
}
