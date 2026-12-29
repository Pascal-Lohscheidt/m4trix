import { Cause, Effect, Exit, Result, Schema as S, SchemaIssue } from 'effect';
import {
  acceptJson,
  InvalidEventError,
  toValidationIssues,
  type ValidationIssue,
} from '../validation.js';
import { isReservedEventName, RESERVED_EVENT_PREFIX } from './run-lifecycle.js';

/**
 * Standard meta carried by every event. The event plane fills in `eventId`, `ts` and `depth` when
 * an event is published without them (or with a non-finite `ts` or `depth`), and sets
 * `causationId`, `depth` and `agentId` on everything an agent emits. All fields but `runId` and
 * `contextId` are optional on decode.
 */
export const EventMetaSchema = S.Struct({
  runId: S.String,
  contextId: S.String,
  /** Unique id of this event. */
  eventId: S.optional(S.String),
  /**
   * Shared by a request and its replies (`ask`): the `eventId` of the request. Emits inherit their
   * trigger's.
   */
  correlationId: S.optional(S.String),
  /**
   * `eventId` of the event whose handling emitted this one, or that this one answers
   * (`app.reply`). Absent on start events.
   */
  causationId: S.optional(S.String),
  /** Publish time, in epoch milliseconds. */
  ts: S.optional(S.Number),
  /**
   * Causation depth: 0 for an event published from outside the run's agents (e.g. the start
   * event); an agent handling an event at depth `d` emits at `d + 1`. See `maxDepth`.
   */
  depth: S.optional(S.Number),
  /**
   * Id of the principal the run belongs to (from `auth`, see `AuthResult`); absent for anonymous
   * runs. It selects the store namespace of the run's history, so the runtime sets it: `expose()`
   * from `auth`, agents' emits from their trigger. Proxy publishes never take it from the event.
   */
  principalId: S.optional(S.String),
  /**
   * Name of the agent that emitted the event (itself or one of its tools); absent on events from
   * outside. The runtime sets it: a value on an event published from outside is dropped.
   */
  agentId: S.optional(S.String),
  /**
   * The call of a tool that emitted the event, or began the run that an `m4trix:child.started` tells
   * of; absent when the agent did so itself. The runtime sets it, as it does `agentId`.
   */
  toolCallId: S.optional(S.String),
  /**
   * `runId` of the run this one was begun in (`ctx.run`, `ctx.start`); absent on events of any other
   * run, also of a detached one. The runtime sets it, as it does `agentId`.
   */
  parentRunId: S.optional(S.String),
  /**
   * The `runId` that the event was sent with, where a run that was at work has taken it
   * (`whenBusy: 'steer'`): it has begun none with that id. Absent on all others. The runtime sets it,
   * as it does `agentId`.
   */
  sentAs: S.optional(S.String),
});

export type EventMeta = S.Schema.Type<typeof EventMetaSchema>;

/**
 * @internal Whether the event is the request of an `ask`, whose answer is what comes of it. That has
 * the same correlation, but ids of its own.
 */
export const isQuestion = ({
  eventId,
  correlationId,
}: Pick<EventMeta, 'eventId' | 'correlationId'>): boolean =>
  correlationId !== undefined && correlationId === eventId;

/** Envelope-like shape for events (avoids circular dep with event-plane) */
export type EnvelopeLike = { name: string; meta: EventMeta; payload: unknown };

// Re-export Schema from effect for convenience
export { Schema as S } from 'effect';

/**
 * An event definition (`AgentNetworkEvent.of`). An event's payload is a value of the schema's type
 * (`payload.at` is a `Date` for `S.Date`) wherever your code meets it; its JSON form is what the
 * store and the wire hold. `make` and `makeBound` take the value, `fromJson` and `decode` the JSON.
 * All four throw `InvalidEventError` with every issue, and drop fields the schema does not know.
 */
export type AgentNetworkEventDef<EventName extends string, PayloadSchema extends S.Constraint> = {
  readonly _tag: 'AgentNetworkEventDef';
  readonly name: EventName;
  readonly payload: PayloadSchema;
  /**
   * Transient events (token deltas, progress ticks) are for whoever is there: agents and streams get
   * them as they come, but they are never stored. So `ctx.history` and folds do not have them, and a
   * client that reconnects is not sent those it missed. Under back-pressure they may be dropped: when
   * an agent's mailbox for the run is full, a new one replaces the oldest buffered one instead of
   * making the publisher wait. Defaults to `false`.
   */
  readonly transient: boolean;

  /**
   * Makes the event with `value` as its payload, to pass to `emit`, `ask`, `app.start` and so on;
   * the runtime adds its meta. `value` is what the schema's constructor takes: fields with a
   * constructor default may be left out, a class takes its fields or an instance.
   */
  make(value: PayloadSchema['~type.make.in']): {
    name: EventName;
    payload: S.Schema.Type<PayloadSchema>;
  };

  /**
   * Makes the event from its payload's JSON form: a request body, a webhook, a queue message. The
   * one place where your code turns JSON into an event. In `onRequest` what it throws is a 400.
   */
  fromJson(json: unknown): {
    name: EventName;
    payload: S.Schema.Type<PayloadSchema>;
  };

  /**
   * Makes the whole event, `meta` included, for tests and for `plane.publish`. A `runId` or
   * `contextId` left out is a fresh one. `value` is what `make` takes.
   */
  makeBound(
    meta: Partial<EventMeta>,
    value: PayloadSchema['~type.make.in'],
  ): {
    name: EventName;
    meta: EventMeta;
    payload: S.Schema.Type<PayloadSchema>;
  };

  /** Reads a whole event from its JSON form: one read from the store, or received over a stream. */
  decode(envelope: unknown): {
    name: EventName;
    meta: EventMeta;
    payload: S.Schema.Type<PayloadSchema>;
  };

  /**
   * Type guard: returns true if `u` is a valid event of this type.
   */
  is(u: unknown): u is {
    name: EventName;
    meta: EventMeta;
    payload: S.Schema.Type<PayloadSchema>;
  };
};

export type AgentNetworkEventOptions = {
  /** See {@link AgentNetworkEventDef.transient}. Defaults to `false`. */
  transient?: boolean;
};

/** What every schema has; `S.Constraint` does not say so. */
type Constructible = {
  makeEffect(
    input: unknown,
    options: { parseOptions: { errors: 'all' } },
  ): Effect.Effect<unknown, SchemaIssue.Issue>;
};

/** `value` made with the schema's constructor: the made value, or every issue. */
function construct(
  schema: S.Constraint,
  value: unknown,
): Result.Result<unknown, ReadonlyArray<ValidationIssue>> {
  const exit = Effect.runSyncExit(
    (schema as unknown as Constructible).makeEffect(value, { parseOptions: { errors: 'all' } }),
  );
  if (Exit.isSuccess(exit)) return Result.succeed(exit.value);
  const error = Cause.squash(exit.cause);
  // What a constructor default or a filter of the schema threw is no issue with the value.
  if (!SchemaIssue.isIssue(error)) throw error;
  return Result.fail(toValidationIssues(new S.SchemaError(error)));
}

export const AgentNetworkEvent = {
  /**
   * Defines an event: its name, unique in a network, and the schema of its payload.
   *
   * @example
   * const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
   * emit(Question.make({ text: 'Hi' }));
   */
  of<const EventName extends string, PS extends S.Constraint>(
    name: EventName,
    payload: PS,
    options?: AgentNetworkEventOptions,
  ): AgentNetworkEventDef<EventName, PS> {
    if (isReservedEventName(name)) {
      throw new Error(
        `AgentNetworkEvent.of: "${name}" uses the reserved "${RESERVED_EVENT_PREFIX}" prefix`,
      );
    }
    return defineEvent(name, payload, options);
  },
};

/** @internal `AgentNetworkEvent.of`, for the runtime's own events too. */
export function defineEvent<const EventName extends string, PS extends S.Constraint>(
  name: EventName,
  payload: PS,
  options?: AgentNetworkEventOptions,
): AgentNetworkEventDef<EventName, PS> {
  type Payload = S.Schema.Type<PS>;
  type Bound = { name: EventName; meta: EventMeta; payload: Payload };
  const envelopeSchema = S.Struct({
    name: S.Literal(name),
    meta: EventMetaSchema,
    payload,
  });
  const orThrow = <A>(
    result: Result.Result<unknown, ReadonlyArray<ValidationIssue>>,
    isJson = false,
  ): A => {
    if (Result.isFailure(result)) throw new InvalidEventError(name, result.failure, isJson);
    return result.success as A;
  };

  return {
    _tag: 'AgentNetworkEventDef' as const,
    name,
    payload,
    transient: options?.transient ?? false,
    make: (value) => ({ name, payload: orThrow<Payload>(construct(payload, value)) }),
    fromJson: (json) => ({ name, payload: orThrow<Payload>(acceptJson(payload, json), true) }),
    makeBound: (meta, value) => ({
      name,
      meta: orThrow<EventMeta>(boundMeta(meta)),
      payload: orThrow<Payload>(construct(payload, value)),
    }),
    decode: (envelope) => orThrow<Bound>(acceptJson(envelopeSchema, envelope)),
    is: S.is(envelopeSchema) as unknown as (u: unknown) => u is Bound,
  };
}

/** `meta` checked, with fresh ids where it has none; its issues are at `meta`. */
function boundMeta(
  meta: Partial<EventMeta>,
): Result.Result<unknown, ReadonlyArray<ValidationIssue>> {
  const { runId = crypto.randomUUID(), contextId = crypto.randomUUID() } = meta;
  return Result.mapError(construct(EventMetaSchema, { ...meta, runId, contextId }), (issues) =>
    issues.map((issue) => ({ ...issue, path: `meta.${issue.path}` })),
  );
}
