import { Redacted, Result, type Schema as S } from 'effect';
import { decodeJson, redactedIn } from '../json-codec.js';
import {
  acceptJson,
  acceptValue,
  EmitValidationError,
  InvalidEventError,
  readNested,
  thrownInSchema,
  toValidationIssues,
  type ValidationIssue,
} from '../validation.js';
import type { AgentNetwork } from './agent-network.js';
import type { AgentNetworkEventDef } from './agent-network-event.js';
import type { ChannelName } from './channel.js';
import type { Envelope } from './envelope.js';
import {
  NonJsonPayloadError,
  NotJsonCompatibleError,
  storedJsonOf,
  storedPayloadOf,
  wirePayloadOf,
} from './stored-payload.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { declaredEventDefinitions } from './wiring.js';

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** The stored copy of each durable envelope a plane appended (its wire form, `wireEnvelope`). */
const storedCopies = new WeakMap<Envelope, StoredEvent>();

/** The wire form of each stored copy, made on first use. */
const wireForms = new WeakMap<StoredEvent, Envelope>();

/** The forms a plane's events take: what agents get, what the store keeps, what streams send. */
export type EventPayloads = {
  /**
   * Remembers the schema of an event an agent waits for (`ask`), whose answer may come from
   * outside: when nothing in the network declares it, nothing else says what it looks like.
   * `false` for an event that has a schema already.
   */
  readonly learn: (def: EventDef) => boolean;
  /**
   * Makes the stored payload of a durable event `emitter` emits, when it emits it: encoded with
   * its definition of the event, as a frozen JSON copy. Throws `EmitValidationError`
   * (`invalid-payload`) when the payload cannot be stored.
   */
  readonly prepareEmit: (
    envelope: Envelope,
    emitter: { readonly agentId: string; readonly emitDefs: ReadonlyMap<string, EventDef> },
  ) => void;
  /** See `acceptPublish`. `sentAs` is for its meta, where the event was sent for another run. */
  readonly accept: (envelope: Envelope, sentAs?: string) => AcceptedPublish;
  /** See `acceptWire`. */
  readonly acceptWire: (envelope: Envelope) => AcceptedPublish;
  /**
   * The payload of `envelope` for another process of the network, which accepts it with `acceptWire`.
   * With `isWire` it has that form, and is only checked. Fails for what `accept` fails for, and for a
   * payload with a secret (`S.Redacted`), as it goes through the store.
   */
  readonly toSend: (envelope: Envelope, isWire?: boolean) => StoredPayload;
  /** Gives `copy`, a stamped copy of `envelope`, the payload prepared for it. */
  readonly sharePrepared: (envelope: Envelope, copy: Envelope) => void;
  /**
   * The stored copy of the durable event `envelope` (published to `targets`): its name, meta,
   * payload and channels, as a deep-frozen JSON copy. The payload is the one made before it was
   * published (see `preparedPayloads`). A runtime event (lifecycle, checkpoint) has no schema:
   * it is copied as it is (a checkpoint's state is encoded by its fold already). A failure for what
   * is not JSON-compatible: a runtime event's payload, or meta fields an untyped caller added
   * (typed meta is JSON: a non-finite `ts` or `depth` is stamped, see `stampEnvelope`).
   */
  readonly storedCopyOf: (
    envelope: Envelope,
    targets: readonly ChannelName[],
  ) => Result.Result<StoredEvent, NotJsonCompatibleError>;
  /** See `wireEnvelope`. */
  readonly wire: (envelope: Envelope) => Envelope;
  /** Whether there is a schema for the event `name`. */
  readonly isKnown: (name: string) => boolean;
  /**
   * The payload of a stored event as agents get it: decoded with the event's schema, or with that of
   * `def` when the network knows none. The failure says why it does not decode.
   */
  readonly readStored: (event: Envelope, def?: EventDef) => Result.Result<unknown, string>;
  /**
   * Where in its payload the stored event is not what its schema says, for a message that everybody
   * may see: `" (at items[0].price)"`, without what is there. Empty when nothing says so.
   */
  readonly whereUnreadable: (event: Envelope) => string;
};

/** A payload in the form in which the store has it, or why it has none. */
export type StoredPayload = Result.Result<unknown, InvalidEventError | NonJsonPayloadError>;

/** An event from outside as it is published, or why it is refused (see `acceptPublish`). */
export type AcceptedPublish = Result.Result<Envelope, InvalidEventError | NonJsonPayloadError>;

export function createEventPayloads(
  network: AgentNetwork,
  isTransient: (name: string) => boolean,
): EventPayloads {
  let eventSchemas: Map<string, S.Constraint> | undefined;
  const schemas = (): Map<string, S.Constraint> => {
    eventSchemas ??= eventSchemasOf(network);
    return eventSchemas;
  };
  /**
   * The payload schema of the event `name` as the network declares it (see `eventSchemasOf`), or
   * as an `ask` waited for it (see `learn`).
   */
  const schemaOf = (name: string): S.Constraint | undefined => schemas().get(name);
  /**
   * Stored payloads made before an event is published: when an agent emits it (`prepareEmit`)
   * or when it is published from outside (`accept`). A stamped copy of the envelope gets its
   * payload too (see `sharePrepared`).
   */
  const preparedPayloads = new WeakMap<Envelope, unknown>();
  /**
   * What `accept` made of each envelope: one published twice (to two channels, or checked before
   * it is published) is the same event both times.
   */
  const acceptedEnvelopes = new WeakMap<Envelope, Envelope>();

  /** The form in which the store has `payload`, a value of the type of the event `name`. */
  const storedFormFor = (name: string, payload: unknown): StoredPayload => {
    const schema = schemaOf(name);
    const stored = readNested(() =>
      schema
        ? Result.mapError(storedPayloadOf(schema, payload), (error) =>
            error instanceof NotJsonCompatibleError ? error : toValidationIssues(error),
          )
        : storedJsonOf(payload),
    );
    return Result.mapError(stored, (error) =>
      error instanceof NotJsonCompatibleError
        ? new NonJsonPayloadError(name, error.path, error.what)
        : new InvalidEventError(name, error),
    );
  };

  /** `envelope` as it is published with `payload`, a value of its schema's type. */
  const acceptAs = (envelope: Envelope, payload: unknown, sentAs?: string): AcceptedPublish => {
    // Only the runtime says where an event is from: a claim from outside is dropped.
    const { agentId: _agent, toolCallId: _call, sentAs: _run, ...own } = envelope.meta;
    const meta = { ...own, ...(sentAs !== undefined && { sentAs }) };
    const accepted = { ...envelope, meta, payload };
    // Transient events are never stored.
    if (!isTransient(envelope.name)) {
      const stored = storedFormFor(envelope.name, payload);
      if (Result.isFailure(stored)) return Result.fail(stored.failure);
      preparedPayloads.set(accepted, stored.success);
    }
    acceptedEnvelopes.set(envelope, accepted);
    acceptedEnvelopes.set(accepted, accepted);
    return Result.succeed(accepted);
  };

  /** `acceptAs` with what `read` makes of the payload; an event without a schema as it is. */
  const acceptWith = (
    envelope: Envelope,
    read: typeof acceptValue,
    sentAs?: string,
  ): AcceptedPublish => {
    const schema = schemaOf(envelope.name);
    if (!schema) return acceptAs(envelope, envelope.payload, sentAs);
    const payload = read(schema, envelope.payload);
    return Result.isSuccess(payload)
      ? acceptAs(envelope, payload.success, sentAs)
      : Result.fail(new InvalidEventError(envelope.name, payload.failure));
  };

  return {
    learn: (def) => {
      if (schemas().has(def.name)) return false;
      schemas().set(def.name, def.payload);
      return true;
    },

    prepareEmit: (envelope, emitter) => {
      // Transient events are never stored.
      if (isTransient(envelope.name)) return;
      const schema = emitter.emitDefs.get(envelope.name)?.payload ?? schemaOf(envelope.name);
      const stored = schema
        ? storedPayloadOf(schema, envelope.payload)
        : storedJsonOf(envelope.payload);
      if (Result.isFailure(stored)) {
        const error = stored.failure;
        throw new EmitValidationError({
          eventName: envelope.name,
          agentId: emitter.agentId,
          reason: 'invalid-payload',
          ...(error instanceof NotJsonCompatibleError
            ? { issues: [notJsonIssue(error)], notJson: { what: error.what, path: error.path } }
            : { issues: toValidationIssues(error) }),
        });
      }
      preparedPayloads.set(envelope, stored.success);
    },

    accept: (envelope, sentAs) => {
      const accepted = acceptedEnvelopes.get(envelope);
      return accepted ? Result.succeed(accepted) : acceptWith(envelope, acceptValue, sentAs);
    },

    acceptWire: (envelope) => acceptWith(envelope, acceptJson),

    toSend: (envelope, isWire = false) => {
      const { name } = envelope;
      const schema = schemaOf(name);
      return Result.flatMap(
        acceptWith(envelope, isWire ? acceptJson : acceptValue),
        ({ payload }): StoredPayload => {
          const secret = schema ? redactedIn(schema) : redactedInValue(payload);
          return secret
            ? Result.fail(new InvalidEventError(name, [{ ...secret, message: SECRET_ELSEWHERE }]))
            : storedFormFor(name, payload);
        },
      );
    },

    sharePrepared: (envelope, copy) => {
      if (preparedPayloads.has(envelope)) {
        preparedPayloads.set(copy, preparedPayloads.get(envelope));
      }
    },

    storedCopyOf: (envelope, targets) => {
      const payload = preparedPayloads.has(envelope)
        ? preparedPayloads.get(envelope)
        : envelope.payload;
      // The channels are kept with the event: a resumed stream replays only its channel's.
      const copy = { name: envelope.name, meta: envelope.meta, payload, channels: [...targets] };
      const stored = storedJsonOf(copy) as Result.Result<StoredEvent, NotJsonCompatibleError>;
      if (Result.isSuccess(stored)) storedCopies.set(envelope, stored.success);
      return stored;
    },

    wire: (envelope) => {
      const stored = storedCopies.get(envelope);
      if (stored) return wireOf(stored);
      const schema = schemaOf(envelope.name);
      if (!schema) return envelope;
      // A transient event may hold a secret (S.Redacted): it is sent as "<redacted>".
      const payload = wirePayloadOf(schema, envelope.payload);
      return payload === envelope.payload ? envelope : { ...envelope, payload };
    },

    isKnown: (name) => schemaOf(name) !== undefined,

    whereUnreadable: ({ name, payload }) => {
      const schema = schemaOf(name);
      const read =
        schema &&
        readNested(() => Result.mapError(decodeJson(schema, payload), toValidationIssues));
      if (!read || Result.isSuccess(read)) return '';
      const [path = ''] = read.failure.map((issue) => issue.path);
      return path === '' ? '' : ` (at ${path})`;
    },

    readStored: ({ name, payload }, def) => {
      const schema = schemaOf(name) ?? def?.payload;
      if (!schema) return Result.succeed(payload);
      try {
        return Result.mapError(decodeJson(schema, payload), ({ message }) => message);
      } catch (error) {
        return Result.fail(String(thrownInSchema(error)));
      }
    },
  };
}

/**
 * The payload schema of every event the network declares, by name (see
 * `declaredEventDefinitions`): the first definition of a name wins. The wiring check warns when a
 * name has different schemas (`event-schema-mismatch`).
 */
function eventSchemasOf(network: AgentNetwork): Map<string, S.Constraint> {
  const schemas = new Map<string, S.Constraint>();
  for (const { def } of declaredEventDefinitions(network)) {
    if (!schemas.has(def.name)) schemas.set(def.name, def.payload);
  }
  return schemas;
}

const SECRET_ELSEWHERE =
  'a secret (S.Redacted) only gets to a run in this process: for another one the store would keep it';

/** Where `payload`, which is JSON-compatible, holds a Redacted value. */
function redactedInValue(payload: unknown): { readonly path: string } | undefined {
  let found: { readonly path: string } | undefined;
  JSON.stringify(payload, function (this: Record<string, unknown>, key, json) {
    if (Redacted.isRedacted(this[key])) found ??= { path: key };
    return json;
  });
  return found;
}

/** The issue of an emit whose (encoded) payload is not JSON-compatible. */
function notJsonIssue(error: NotJsonCompatibleError): ValidationIssue {
  return {
    path: error.path,
    message:
      `${error.what} is not JSON-compatible: events are stored as JSON, encoded with their ` +
      'schema; give it a schema with a JSON form (e.g. S.Date, not S.instanceOf(Date))',
  };
}

/** A stored event as it is sent: without its storage-only `channels`. */
function wireOf(stored: StoredEvent): Envelope {
  let wire = wireForms.get(stored);
  if (!wire) {
    const { channels: _channels, ...envelope } = stored;
    wire = envelope;
    wireForms.set(stored, wire);
  }
  return wire;
}

/** Serialize payload for span attributes; truncate if too long */
export function payloadForSpan(payload: unknown, maxLen = 500): string {
  try {
    const s = JSON.stringify(payload);
    return s.length > maxLen ? `${s.slice(0, maxLen)}...` : s;
  } catch {
    return String(payload);
  }
}
