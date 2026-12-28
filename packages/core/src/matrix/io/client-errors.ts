import type { Envelope, RunMeta } from '../agent-network/event-plane.js';
import {
  type RunErrorKind,
  type RunLifecycleEnvelope,
  RunLifecycleEvent,
  type SerializedRunError,
} from '../agent-network/run-lifecycle.js';
import type { NetworkLogger } from '../logger.js';

/** A failure a client is to be told about (see `errorMessage` of `registerSSEStream`). */
export type ClientFailure = {
  /** An error the run survived (`m4trix:agent.error`) is an `agent-error`. */
  readonly kind: RunErrorKind;
  /** The name of the error, which the client gets as well. */
  readonly name: string;
  /** The message of the error, written for you: it may name anything your code knows. */
  readonly message: string;
  /** The agent that failed, where it was one of the run the event is about. */
  readonly agentId?: string;
};

/** What a client gets for a message that was not written for it. */
const GENERAL_MESSAGE = 'Something went wrong on the server';

/** The kinds of failure whose message is for who wrote the app: from its code, or about it. */
const INTERNAL: ReadonlySet<RunErrorKind> = new Set([
  'agent-error',
  'invalid-emit',
  'store-error',
  'stream-error',
]);

const messageByDefault = ({ kind, message }: ClientFailure): string =>
  INTERNAL.has(kind) ? GENERAL_MESSAGE : message;

/** @internal `errorMessage`, with the general sentence for what it fails to say. */
export function safeErrorMessage(
  errorMessage: ((failure: ClientFailure) => string) | undefined,
  logger: Pick<Required<NetworkLogger>, 'error'>,
): (failure: ClientFailure) => string {
  if (!errorMessage) return messageByDefault;
  return (failure) => {
    try {
      const message: unknown = errorMessage(failure);
      if (typeof message === 'string') return message;
      throw new TypeError(`Expected a string, got ${typeof message}`);
    } catch (error) {
      logger.error('[m4trix] errorMessage of registerSSEStream failed:', error);
      return GENERAL_MESSAGE;
    }
  };
}

/** @internal What a client is told is up to its endpoint. */
export type ClientView = {
  readonly errorMessage?: (failure: ClientFailure) => string;
  /** Whether it gets the events of child runs. */
  readonly children?: boolean;
};

/**
 * @internal `envelope` as a client gets it: with what `errorMessage` says of the failure in it, and
 * with the conversation of a child run only when it gets the events of that one too.
 */
export function tellClient(
  envelope: Envelope,
  { errorMessage = messageByDefault, children = false }: ClientView = {},
): Envelope {
  const told = <E extends Omit<SerializedRunError, 'kind'>>(
    error: E,
    kind: RunErrorKind,
    agentId?: string,
  ): E => {
    const { name, message } = error;
    const failure = { kind, name, message, ...(agentId !== undefined && { agentId }) };
    return { ...error, message: errorMessage(failure) };
  };
  const event = envelope as RunLifecycleEnvelope;
  switch (event.name) {
    case RunLifecycleEvent.failed: {
      const { error, agentId } = event.payload;
      return { ...event, payload: { ...event.payload, error: told(error, error.kind, agentId) } };
    }
    case RunLifecycleEvent.agentError: {
      const { error, agentId } = event.payload;
      return {
        ...event,
        payload: { ...event.payload, error: told(error, 'agent-error', agentId) },
      };
    }
    case RunLifecycleEvent.childStarted:
      return { ...event, payload: withoutContext(event.payload, children) };
    case RunLifecycleEvent.childEnded: {
      const { error } = event.payload;
      const payload = withoutContext(event.payload, children);
      return {
        ...event,
        payload: { ...payload, ...(error && { error: told(error, error.kind) }) },
      };
    }
    default:
      return envelope;
  }
}

function withoutContext<T extends RunMeta>(payload: T, isShown: boolean): T | Omit<T, 'contextId'> {
  if (isShown) return payload;
  const { contextId: _hidden, ...rest } = payload;
  return rest;
}
