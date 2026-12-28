import { Cause, Result, type Schema as S } from 'effect';
import type { AnyAgent } from './agent-network/agent-network.js';
import type { AgentNetworkEventDef } from './agent-network/agent-network-event.js';
import type { AskFn, AskHandler, AskOptions, AwaitedEvents } from './agent-network/replies.js';
import { isReservedEventName } from './agent-network/reserved-events.js';
import type {
  ChildRunOptions,
  ChildRunUntilOptions,
  RunFn,
  RunHandler,
  StartFn,
  StartHandler,
} from './agent-network/run-options.js';
import type { CallScope } from './call-scope.js';
import { linkOf } from './invocation-link.js';
import { decodeWire, jsonCodecOf } from './json-codec.js';
import type { TracedToolCall } from './tracing/network-tracer.js';
import { formatIssueList, toValidationIssues, type ValidationIssue } from './validation-issue.js';

export { toValidationIssues, type ValidationIssue };

/**
 * A value is no valid event `eventName`. Thrown by `Event.make`, `fromJson`, `makeBound` and
 * `decode`, and what publishing such an event fails with (`app.start`, `app.reply`, a handle's
 * `publish`, `plane.publish`): it is not published at all. `issues` says what is wrong where, in
 * the payload; an issue about the rest of an event is at `meta` or `name`.
 */
export class InvalidEventError extends Error {
  readonly _tag = 'InvalidEventError' as const;

  constructor(
    readonly eventName: string,
    readonly issues: ReadonlyArray<ValidationIssue>,
    /**
     * Thrown by `fromJson`: what does not fit came from outside, and is no mistake of your code.
     */
    readonly fromJson = false,
  ) {
    super(`Invalid ${JSON.stringify(eventName)} event:\n${formatIssueList(issues)}`);
    this.name = 'InvalidEventError';
  }
}

/** `produce(params)` was given params that do not match the agent's `params()` schema. */
export class AgentParamsError extends Error {
  readonly _tag = 'AgentParamsError' as const;
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(issues: ReadonlyArray<ValidationIssue>) {
    super(`Invalid agent params:\n${formatIssueList(issues)}`);
    this.name = 'AgentParamsError';
    this.issues = issues;
  }
}

/**
 * @internal What code of a schema threw, such as a getter, when reading with the schema threw
 * `error`: Effect wraps it in one of its own.
 */
export function thrownInSchema(error: unknown): unknown {
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  return Cause.isCause(cause) ? thrownInSchema(Cause.squash(cause)) : error;
}

/** True when `error` is that of a full call stack. */
function isStackOverflow(error: unknown): boolean {
  const thrown = thrownInSchema(error);
  return thrown instanceof RangeError && /call stack/i.test(thrown.message);
}

/**
 * @internal What `read` makes of a payload; an issue for one that is nested deeper than the call
 * stack takes. A few kB of brackets are enough for that, and anybody can send them.
 */
export function readNested<A, E>(
  read: () => Result.Result<A, E>,
): Result.Result<A, E | ReadonlyArray<ValidationIssue>> {
  try {
    return read();
  } catch (error) {
    if (!isStackOverflow(error)) throw error;
    return Result.fail([{ path: '', message: 'The value is nested too deep' }]);
  }
}

/**
 * @internal Checks that `value` is of the schema's type, as server code hands it over (an event's
 * payload from `Event.make`), and copies it as that does: changing `value` afterwards changes nothing
 * but what the schema leaves open (`S.Unknown`). Fields the schema does not know are dropped. The
 * JSON form is not decoded: that is what `Event.fromJson` is for.
 */
export function acceptValue(
  schema: S.Constraint,
  value: unknown,
): Result.Result<unknown, ReadonlyArray<ValidationIssue>> {
  return readNested(() => {
    const { validate } = jsonCodecOf(schema);
    // As it is, if it can be: a union may hold a member that fits only without some of its fields.
    const exact = validate(value, { onExcessProperty: 'error' });
    if (Result.isSuccess(exact)) return Result.succeed(exact.success);
    return Result.mapError(validate(value, { errors: 'all' }), toValidationIssues);
  });
}

/**
 * @internal Decodes `json`, an event's payload as it came over a wire (see `decodeWire`), with
 * `schema`. A failure holds every issue.
 */
export function acceptJson(
  schema: S.Constraint,
  json: unknown,
): Result.Result<unknown, ReadonlyArray<ValidationIssue>> {
  return readNested(() =>
    Result.mapError(decodeWire(schema, json, { errors: 'all' }), toValidationIssues),
  );
}

/**
 * Checks `value` against `schema`. A value that already is exactly of the schema's type passes
 * as is, by reference; anything else is decoded from the schema's JSON form, so transformations
 * apply and excess properties are dropped. A value of the schema's type that only carries excess
 * properties is accepted without them. A failure holds the issues of the decode attempt.
 */
export function decodeOrAccept<Schema extends S.Constraint>(
  schema: Schema,
  value: unknown,
): Result.Result<Schema['Type'], ReadonlyArray<ValidationIssue>> {
  const codec = jsonCodecOf(schema);
  if (codec.isExact(value)) return Result.succeed(value);
  const decoded = codec.decode(value, { errors: 'all' });
  if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);
  return Result.mapError(codec.validate(value), () => toValidationIssues(decoded.failure));
}

/**
 * Why an emit was refused: the event is not among the emitter's declared `emits` (`undeclared`,
 * also for reserved `m4trix:*` names), its payload does not match the event's schema
 * (`invalid-payload`), or none of the channels the agent publishes to accepts it (`channel`, see
 * `channel.events([...])`).
 */
export type EmitViolation = 'undeclared' | 'invalid-payload' | 'channel';

type EmitValidationErrorOptions = {
  eventName: string;
  agentId?: string;
  toolName?: string;
  reason: EmitViolation;
  issues?: ReadonlyArray<ValidationIssue>;
  /** What the emitter may emit (`undeclared`) or where it publishes (`channel`). */
  allowed?: ReadonlyArray<string>;
  /**
   * For an `invalid-payload` that matches its schema but cannot be stored: what JSON cannot hold
   * (e.g. `a Date`, never a value) and where.
   */
  notJson?: { readonly what: string; readonly path: string };
};

/**
 * An agent (or a tool bound to it) emitted an event it may not: thrown by `emit`, and `ask`
 * rejects with it. The event is not published. Inside a network the invocation
 * fails with it even when the agent catches it, so the network's `onAgentError` policy applies
 * (run failure kind `invalid-emit`). The message names the event and the offending paths but
 * never quotes payload values; `issues` carries the full schema messages.
 */
export class EmitValidationError extends Error {
  readonly _tag = 'EmitValidationError' as const;
  readonly eventName: string;
  /** The emitting agent; `undefined` for a tool bound outside an agent. */
  readonly agentId: string | undefined;
  /** Set when a tool emitted the event. */
  readonly toolName: string | undefined;
  readonly reason: EmitViolation;
  /** Schema issues for `invalid-payload`; empty otherwise. */
  readonly issues: ReadonlyArray<ValidationIssue>;
  readonly #options: EmitValidationErrorOptions;

  constructor(options: EmitValidationErrorOptions) {
    super(emitErrorMessage(options));
    this.name = 'EmitValidationError';
    this.eventName = options.eventName;
    this.agentId = options.agentId;
    this.toolName = options.toolName;
    this.reason = options.reason;
    this.issues = options.issues ?? [];
    this.#options = options;
  }

  /** @internal This error, attributed to `source` where it does not name an emitter yet. */
  withSource(source: EmitSource): EmitValidationError {
    const agentId = this.agentId ?? source.agentId;
    const toolName = this.toolName ?? source.toolName;
    if (agentId === this.agentId && toolName === this.toolName) return this;
    return new EmitValidationError({ ...this.#options, agentId, toolName });
  }
}

/** True for an `EmitValidationError`, also one from another copy of this module. */
export function isEmitValidationError(error: unknown): error is EmitValidationError {
  return (
    error instanceof EmitValidationError ||
    (error instanceof Error && (error as { _tag?: unknown })._tag === 'EmitValidationError')
  );
}

function emitErrorMessage(options: EmitValidationErrorOptions): string {
  const { eventName, agentId, toolName, reason } = options;
  const agent = agentId === undefined ? undefined : `agent "${agentId}"`;
  const who = toolName
    ? `Tool "${toolName}"${agent ? ` (${agent})` : ''}`
    : agent
      ? `Agent "${agentId}"`
      : 'Emitter';
  const list = (names: ReadonlyArray<string> | undefined): string =>
    names && names.length > 0 ? names.map((n) => `"${n}"`).join(', ') : 'none';
  switch (reason) {
    case 'undeclared':
      return `${who} emitted "${eventName}", which is not among its declared emits (${list(options.allowed)})`;
    case 'invalid-payload': {
      const { notJson } = options;
      if (notJson) {
        return (
          `${who} emitted "${eventName}" with a payload that is not JSON-compatible: ` +
          `${notJson.what} at ${notJson.path === '' ? '(root)' : notJson.path} (events are ` +
          'stored as JSON, encoded with their schema)'
        );
      }
      // Paths only: the message of a schema's own filter may quote the value, which must not reach
      // clients.
      const paths = [
        ...new Set((options.issues ?? []).map((i) => (i.path === '' ? '(root)' : i.path))),
      ];
      return `${who} emitted "${eventName}" with a payload that does not match its schema (at ${paths.join(', ')})`;
    }
    case 'channel':
      return `${who} emitted "${eventName}", which none of the channels it publishes to accepts (${list(options.allowed)})`;
  }
}

/* ─── Emit guards ─── */

type EventDef = AgentNetworkEventDef<string, S.Constraint>;

/** Who emits: an agent, a tool, or a tool bound to an agent. */
export type EmitSource = { readonly agentId?: string; readonly toolName?: string };

/** @internal What an emit guard checks against and whom it tells about violations. */
export type EmitGuardOptions = {
  /** The events the emitter declared (`emits([...])`). */
  readonly emits: ReadonlyArray<EventDef>;
  readonly source: EmitSource;
  /** Told about every violation, before it is thrown. */
  readonly onInvalidEmit?: (error: EmitValidationError) => void;
};

/**
 * @internal The event as it is published: `event` checked against the declared `emits`, its
 * payload with the event's schema (fields it does not know are dropped). Throws
 * `EmitValidationError`.
 */
export function validateEmit(
  emits: ReadonlyArray<EventDef>,
  event: unknown,
  source: EmitSource,
): { name: string; payload: unknown } {
  const candidate = (typeof event === 'object' && event !== null ? event : {}) as {
    name?: unknown;
    payload?: unknown;
  };
  const eventName = String(candidate.name);
  const def = emits.find((e) => e.name === candidate.name);
  // Declared or not, the runtime's events are its own word (`ChildRunEnded`).
  if (!def || isReservedEventName(eventName)) {
    throw new EmitValidationError({
      eventName,
      ...source,
      reason: 'undeclared',
      allowed: [...new Set(emits.map((e) => e.name))],
    });
  }
  const payload = acceptValue(def.payload, candidate.payload);
  if (Result.isFailure(payload)) {
    throw new EmitValidationError({
      eventName,
      ...source,
      reason: 'invalid-payload',
      issues: payload.failure,
    });
  }
  return { name: def.name, payload: payload.success };
}

/** `error`, which is attributed to the source and reported when it is an `EmitValidationError`. */
function reported(error: unknown, options: EmitGuardOptions): unknown {
  if (!isEmitValidationError(error)) return error;
  const attributed = error.withSource(options.source);
  options.onInvalidEmit?.(attributed);
  return attributed;
}

/** @internal `emit`, publishing only valid events and throwing on the rest; `tool` calls it, if any. */
export function guardEmit<E>(
  emit: (event: E, tool?: TracedToolCall) => void,
  options: EmitGuardOptions,
  tool?: TracedToolCall,
): (event: E) => void {
  const isTold = tool !== undefined && linkOf(emit) !== undefined;
  return (event) => {
    try {
      const valid = validateEmit(options.emits, event, options.source) as E;
      if (isTold) emit(valid, tool);
      else emit(valid);
    } catch (error) {
      throw reported(error, options);
    }
  };
}

/**
 * @internal `ask` as the runtime passes it to agents and tools, before it is checked and typed
 * (see `guardAsk`).
 */
export type RawAsk = (
  ...args: [...Parameters<AskHandler<{ name: string; payload: unknown }>>, tool?: TracedToolCall]
) => Promise<unknown>;

/**
 * @internal `promise`, whose rejection goes unnoticed when nobody waits for it: the end of one run
 * must not end the process, and all others with it.
 */
export function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

type ValidEvent = ReturnType<typeof validateEmit>;

/** What `send` makes of `event`, once that is checked: rejects with `EmitValidationError` if not. */
const sendingValid = <T>(
  event: unknown,
  options: EmitGuardOptions,
  send: (event: ValidEvent) => Promise<T>,
): Promise<T> =>
  handled(
    (async () => {
      try {
        return await send(validateEmit(options.emits, event, options.source));
      } catch (error) {
        throw reported(error, options);
      }
    })(),
  );

/**
 * @internal The `ask` of an agent or of a `tool`: rejects with `EmitValidationError` for invalid
 * requests.
 */
export function guardAsk<TRequest>(
  ask: RawAsk,
  options: EmitGuardOptions,
  tool?: TracedToolCall,
): AskFn<TRequest> {
  const isTold = tool !== undefined && linkOf(ask) !== undefined;
  return ((request: TRequest, reply: AwaitedEvents, askOptions?: AskOptions) =>
    sendingValid(request, options, (event) =>
      isTold ? ask(event, reply, askOptions, tool) : ask(event, reply, askOptions),
    )) as AskFn<TRequest>;
}

/** @internal The tool call that a run is begun in. */
export type CallingTool = {
  readonly call: TracedToolCall;
  /** The agents that the tool brings: they get what it begins runs with. */
  readonly agents: ReadonlyArray<AnyAgent> | undefined;
};

/**
 * @internal `run` as the runtime passes it to agents and tools. The run ends (`parent-ended`) with
 * `within`, the invocation or tool call it is begun in.
 */
export type RawRun = (
  ...args: [...Parameters<RunHandler<ValidEvent>>, within?: CallScope, tool?: CallingTool]
) => Promise<unknown>;

/** @internal `start` as the runtime passes it to agents and tools. */
export type RawStart = (
  ...args: [...Parameters<StartHandler<ValidEvent>>, tool?: CallingTool]
) => ReturnType<StartHandler<ValidEvent>>;

/** @internal The `run` of an agent or `tool`, for as long as the call it is given to takes. */
export const guardRun = <TEvent>(
  run: RawRun,
  options: EmitGuardOptions,
  within: CallScope,
  tool?: CallingTool,
): RunFn<TEvent> =>
  ((event: TEvent, runOptions: ChildRunUntilOptions) =>
    sendingValid(event, options, (valid) => run(valid, runOptions, within, tool))) as RunFn<TEvent>;

/** @internal The `start` of an agent or `tool`. */
export const guardStart =
  <TEvent>(start: RawStart, options: EmitGuardOptions, tool?: CallingTool): StartFn<TEvent> =>
  (event: TEvent, runOptions?: ChildRunOptions) =>
    sendingValid(event, options, (valid) => start(valid, runOptions, tool));
