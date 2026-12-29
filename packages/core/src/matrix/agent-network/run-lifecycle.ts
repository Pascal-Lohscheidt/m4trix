import type { NetworkTraceStatus } from '../tracing/network-tracer.js';
import type { RunUsage } from '../usage.js';
import { isEmitValidationError } from '../validation.js';
import type { EventMeta } from './agent-network-event.js';
import { RESERVED_EVENT_PREFIX } from './reserved-events.js';

export { isReservedEventName, RESERVED_EVENT_PREFIX } from './reserved-events.js';

/* ─── Reserved Event Names ─── */

/**
 * Names of the events the runtime publishes about a run. `completed`, `failed` and
 * `cancelled` end a run: each is published once, after which the run's stream closes and
 * further emits for the run are dropped. (What its agents still say once the run is cancelled comes
 * before that: see `AgentRunControls.signal`.) `agentError` reports an agent failure the run survives:
 * the policy is `onAgentError: 'continue'`, or the agent failed while it handled an `ask`.
 * `childStarted` and `childEnded` say that a run began in this one (`ctx.run`, `ctx.start`) and that
 * it is over. `recovered` says that another process carries the run on, as the one that had it is gone
 * (see `NetworkStartOptions.recovery`): agents that were at work begin again, so what they had streamed
 * and not stored comes once more. `queued` says that the run has not begun yet, as its conversation is busy (see
 * `WhenBusy`): the only one that is never stored. Its `meta.causationId` is the `eventId` of the event
 * that waits: with `whenBusy: 'steer'` that may come in another run, and this one never begins.
 */
export const RunLifecycleEvent = {
  queued: 'm4trix:run.queued',
  completed: 'm4trix:run.completed',
  failed: 'm4trix:run.failed',
  cancelled: 'm4trix:run.cancelled',
  agentError: 'm4trix:agent.error',
  childStarted: 'm4trix:child.started',
  childEnded: 'm4trix:child.ended',
  recovered: 'm4trix:run.recovered',
} as const;

export type RunLifecycleEventName = (typeof RunLifecycleEvent)[keyof typeof RunLifecycleEvent];

/**
 * An event with a reserved `m4trix:` name was published from outside the network (`plane.publish`,
 * `publishToChannels`, `publishAndAwait`, a proxy's `publish` / `publishInbound`): those names
 * belong to the runtime's own events (run lifecycle, fold checkpoints), so nothing was published.
 * Otherwise a client-chosen name could, e.g., forge a fold checkpoint that every later read
 * restores.
 */
export class ReservedEventNameError extends Error {
  /** Discriminant for `catch` / Effect error handling. */
  readonly _tag = 'ReservedEventNameError' as const;

  constructor(
    /** The refused event name. */
    readonly eventName: string,
  ) {
    super(
      `${JSON.stringify(eventName)} is reserved: names starting with "${RESERVED_EVENT_PREFIX}" ` +
        'belong to events the runtime publishes itself, so they cannot be published from outside ' +
        'the network.',
    );
    this.name = 'ReservedEventNameError';
  }
}

/* ─── Safety Net Defaults ─── */

/**
 * Default `idleTimeout` of a run that waits for an event to end it (`endsOn`, `until`): it fails
 * after 60 seconds in which nothing was left to do.
 */
export const DEFAULT_RUN_IDLE_TIMEOUT = '60 seconds';

/** Default `maxDuration` of a run: fail it after 10 minutes. */
export const DEFAULT_RUN_MAX_DURATION = '10 minutes';

/**
 * Default `reconnectWindow` of an exposed run: a run whose stream dropped keeps going 30 seconds
 * for a reconnect to resume it, then is cancelled.
 */
export const DEFAULT_RECONNECT_WINDOW = '30 seconds';

/**
 * Default `maxDepth` of a run: an event may be at most 100 hops away from its run's start. A tool
 * loop over two agents takes two hops per tool call, so that is 50 tool calls.
 */
export const DEFAULT_RUN_MAX_DEPTH = 100;

/** Default `maxEvents` of a run: at most 1000 durable events. */
export const DEFAULT_RUN_MAX_EVENTS = 1_000;

/** Default `maxRuns` of a run: at most 1000 runs begun in it, and in those. */
export const DEFAULT_RUN_MAX_RUNS = 1_000;

/* ─── Run Limits ─── */

/**
 * Per-run limits. Exceeding one fails the run with `m4trix:run.failed` (kind `limit-exceeded`).
 * `Infinity` disables a limit. Set them at network setup, override them for a started app
 * (`network.start()`), for one run (`app.start()`) or per exposed run (`registerSSEStream`).
 */
export type RunLimitOptions = {
  /**
   * Max causation depth of an event (see `EventMeta.depth`): catches agents triggering each
   * other in a loop. The event that would go deeper is not delivered. A tool loop over two agents
   * (call, result, call, ...) takes two hops per tool call. Default 100.
   */
  maxDepth?: number;
  /**
   * Max durable events published in a run, the start event included. Transient events and the
   * runtime's `m4trix:*` events do not count. The event over the cap is not delivered.
   * Default 1000.
   */
  maxEvents?: number;
  /**
   * Max runs begun in a run with `ctx.run` and `ctx.start`, in those runs too, and so on: all
   * together, over or not. One too many is not begun. The run whose limit it is fails, and those
   * below it end with it. Default 1000.
   */
  maxRuns?: number;
  /**
   * Max `totalTokens` reported with `reportUsage()` in a run and the runs begun in it. Off
   * (`Infinity`) by default. The call that goes over it is paid for: when it brought the answer the
   * run ends with, the run is completed. Otherwise it fails, and nothing more begins in it.
   */
  maxTokens?: number;
  /** Max `costUsd` reported likewise; reports without one do not count. Off (`Infinity`) by default. */
  maxCostUsd?: number;
};

/** Limits with every value set. */
export type ResolvedRunLimits = Required<RunLimitOptions>;

/** Which limit a run exceeded. */
export type RunLimitName = 'depth' | 'events' | 'runs' | 'tokens' | 'cost';

export const DEFAULT_RUN_LIMITS: ResolvedRunLimits = {
  maxDepth: DEFAULT_RUN_MAX_DEPTH,
  maxEvents: DEFAULT_RUN_MAX_EVENTS,
  maxRuns: DEFAULT_RUN_MAX_RUNS,
  maxTokens: Number.POSITIVE_INFINITY,
  maxCostUsd: Number.POSITIVE_INFINITY,
};

const integerLimits: ReadonlySet<keyof RunLimitOptions> = new Set([
  'maxDepth',
  'maxEvents',
  'maxRuns',
]);

/**
 * @internal The limits set in `options` (others left out), after checking each is a non-negative number
 * (an integer for `maxDepth`, `maxEvents` and `maxRuns`) or `Infinity`. Throws on invalid values.
 */
export function pickRunLimits(
  options: RunLimitOptions | undefined,
  where: string,
): RunLimitOptions {
  const picked: RunLimitOptions = {};
  for (const key of Object.keys(DEFAULT_RUN_LIMITS) as Array<keyof RunLimitOptions>) {
    const value = options?.[key];
    if (value === undefined) continue;
    const valid =
      typeof value === 'number' &&
      value >= 0 &&
      (value === Number.POSITIVE_INFINITY || !integerLimits.has(key) || Number.isInteger(value));
    if (!valid) {
      const expected = integerLimits.has(key)
        ? 'a non-negative integer or Infinity'
        : 'a non-negative number or Infinity';
      throw new Error(`${where}: ${key} must be ${expected}, got ${String(value)}`);
    }
    picked[key] = value;
  }
  return picked;
}

/** @internal `layers` merged left to right over the defaults; later layers win. */
export function resolveRunLimits(...layers: Array<RunLimitOptions | undefined>): ResolvedRunLimits {
  return Object.assign({}, DEFAULT_RUN_LIMITS, ...layers.map((layer) => layer ?? {}));
}

const limitOption: Record<RunLimitName, keyof RunLimitOptions> = {
  depth: 'maxDepth',
  events: 'maxEvents',
  runs: 'maxRuns',
  tokens: 'maxTokens',
  cost: 'maxCostUsd',
};

/** A run went past one of its limits (`maxDepth`, `maxEvents`, `maxRuns`, `maxTokens`, `maxCostUsd`). */
export class RunLimitExceededError extends Error {
  readonly _tag = 'RunLimitExceededError';

  constructor(
    readonly limit: RunLimitName,
    readonly max: number,
  ) {
    super(`Run exceeded its ${limitOption[limit]} limit of ${max}`);
    this.name = 'RunLimitExceededError';
  }
}

/* ─── Payloads ─── */

/**
 * Why a run failed. Timeouts and exceeded limits are failures with their own kind rather than a
 * separate event. `invalid-emit`: an agent (or one of its tools) emitted an event it does not
 * declare, with a payload its schema rejects, or to channels that do not accept it
 * (`EmitValidationError`). `run-unavailable`: only on a resumed SSE stream (never stored), for a
 * run of which nobody knows how it goes on (see `RunUnavailableError`).
 * `stream-error`: only on an SSE stream (never stored) the server failed to keep writing; the
 * run itself may have gone on (see `streamFailedEnvelope`). `abandoned`: the process that had the
 * run is gone (see `RunAbandonedError`).
 */
export type RunErrorKind =
  | 'agent-error'
  | 'idle-timeout'
  | 'max-duration'
  | 'limit-exceeded'
  | 'store-error'
  | 'invalid-emit'
  | 'run-unavailable'
  | 'stream-error'
  | 'abandoned';

/**
 * Description of an error: never carries a stack trace or the original error object. A client gets
 * another `message` for one the runtime did not write (see `errorMessage` of `registerSSEStream`).
 * For `kind: 'limit-exceeded'` it names the exceeded `limit` and its configured `max`; for
 * `kind: 'invalid-emit'` the refused `event` (never its payload).
 */
export type SerializedRunError =
  | {
      name: string;
      message: string;
      kind: Exclude<RunErrorKind, 'limit-exceeded' | 'invalid-emit'>;
    }
  | {
      name: string;
      message: string;
      kind: 'invalid-emit';
      /** Name of the event that was refused. */
      event: string;
    }
  | {
      name: string;
      message: string;
      kind: 'limit-exceeded';
      limit: RunLimitName;
      max: number;
    };

/** Present on every run-end payload once some agent or tool reported usage in the run. */
export type RunEndUsage = {
  /**
   * What the run's agents and tools reported with `reportUsage()`, and those of the runs begun in it
   * (`ctx.run`, `ctx.start`), but for detached ones. To add up several runs, take those without a
   * `meta.parentRunId`.
   */
  usage?: RunUsage;
};

/**
 * `terminal-event`: the event came that ends the run (`endsOn`, `until`). `agent`: an agent called
 * `complete()`. `settled`: nothing was left to do in it, and it had no event to wait for.
 */
export type RunCompletedPayload = (
  | { reason: 'terminal-event'; event: string }
  | { reason: 'agent'; agentId: string }
  | { reason: 'settled' }
) &
  RunEndUsage;

export type RunFailedPayload = {
  error: SerializedRunError;
  /**
   * The agent that failed, called `fail()`, or went over a usage budget or `maxRuns`; absent
   * otherwise.
   */
  agentId?: string;
} & RunEndUsage;

export type RunCancelledPayload = {
  /**
   * `client-abort`: the request's signal aborted, or the one passed to `app.start`.
   * `stream-closed`: the consumer stopped reading. `requested`: someone asked to stop the run
   * (`app.cancel()`, the exposed handle's `cancel()`, an adapter's `cancelHandler()`).
   * `shutdown`: the app was stopped (`app.stop()`) while the run was going on, and no other process
   * could carry it on. `parent-ended`: the run it was begun in ended first, or the call of `ctx.run`
   * it answers was over. `interrupted`: another run was started in its conversation, with
   * `whenBusy: 'interrupt'`. `deleted`: its conversation was deleted while it went on. The store has
   * nothing of that run any more, its end included.
   */
  reason:
    | 'client-abort'
    | 'stream-closed'
    | 'requested'
    | 'shutdown'
    | 'parent-ended'
    | 'interrupted'
    | 'deleted';
} & RunEndUsage;

/**
 * The run waits: another one is going on in its conversation. The event it starts with is not
 * stored yet. Comes again whenever the `position` changes; then the run begins with its start event,
 * is cancelled, or, with `whenBusy: 'steer'`, another run has its event.
 */
export type RunQueuedPayload = {
  /** 1 for the run that is next. */
  position: number;
};

/** Another process carries the run on (see `RunLifecycleEvent`). */
export type RunRecoveredPayload = {
  /** Which process has it now: 2 for the first one after that it began in. */
  attempt: number;
};

export type AgentErrorPayload = {
  agentId: string;
  /** Name of the event the agent was handling. */
  trigger: string;
  error: { name: string; message: string };
};

/** A run began in this one, with `ctx.run` or `ctx.start`. */
export type ChildStartedPayload = {
  /** The new run. */
  runId: string;
  /** Its conversation. Clients only get it together with its events (`children: true`). */
  contextId: string;
  /** Name of the event it was begun with. */
  event: string;
  /** Name of the agent that began it, itself or with one of its tools. */
  agentId: string;
  /** It is a run of its own, that goes on when this one is over (see `StartFn`). */
  detached?: true;
  /** Of a detached run: the call that began it, when one of the agent's tools did. */
  toolCallId?: string;
};

/**
 * A run begun in this one is over. Of a detached one it says so to the conversation it was begun in,
 * in whichever run goes on there.
 */
export type ChildEndedPayload = ChildStartedPayload & {
  status: 'completed' | 'failed' | 'cancelled';
  /** Why it failed. */
  error?: SerializedRunError;
  /** The event it was to run `until`. Absent when it ended without one, or was given none. */
  result?: ChildRunResult;
} & RunEndUsage;

/**
 * The event a run was to run `until`, as the run it was begun in tells it. Stores, streams,
 * histories and traces are told which event it was (`name`, `meta.eventId`), not what is in it: that
 * stays with the events of the run it was published in, on the channels it was published to. Only
 * an agent that listens to `ChildRunEnded` is handed the event itself, with all of its `meta` and
 * the `payload` in its JSON form: `BuildDone.decode(result).payload`.
 */
export type ChildRunResult = {
  name: string;
  meta: Partial<EventMeta> & { eventId: string };
  /** For agents that listen to `ChildRunEnded`; absent everywhere else. */
  payload?: unknown;
};

/* ─── Envelopes ─── */

export type RunCompletedEnvelope = {
  name: typeof RunLifecycleEvent.completed;
  meta: EventMeta;
  payload: RunCompletedPayload;
};

export type RunFailedEnvelope = {
  name: typeof RunLifecycleEvent.failed;
  meta: EventMeta;
  payload: RunFailedPayload;
};

export type RunCancelledEnvelope = {
  name: typeof RunLifecycleEvent.cancelled;
  meta: EventMeta;
  payload: RunCancelledPayload;
};

export type RunQueuedEnvelope = {
  name: typeof RunLifecycleEvent.queued;
  meta: EventMeta;
  payload: RunQueuedPayload;
};

export type AgentErrorEnvelope = {
  name: typeof RunLifecycleEvent.agentError;
  meta: EventMeta;
  payload: AgentErrorPayload;
};

export type RunRecoveredEnvelope = {
  name: typeof RunLifecycleEvent.recovered;
  meta: EventMeta;
  payload: RunRecoveredPayload;
};

export type ChildStartedEnvelope = {
  name: typeof RunLifecycleEvent.childStarted;
  meta: EventMeta;
  payload: ChildStartedPayload;
};

export type ChildEndedEnvelope = {
  name: typeof RunLifecycleEvent.childEnded;
  meta: EventMeta;
  payload: ChildEndedPayload;
};

/** The envelope that ends a run: exactly one per run. */
export type RunEndEnvelope = RunCompletedEnvelope | RunFailedEnvelope | RunCancelledEnvelope;

/** Any event the runtime publishes about a run. */
export type RunLifecycleEnvelope =
  | RunEndEnvelope
  | RunQueuedEnvelope
  | AgentErrorEnvelope
  | RunRecoveredEnvelope
  | ChildStartedEnvelope
  | ChildEndedEnvelope;

const runEndNames: ReadonlySet<string> = new Set([
  RunLifecycleEvent.completed,
  RunLifecycleEvent.failed,
  RunLifecycleEvent.cancelled,
]);

const lifecycleNames: ReadonlySet<string> = new Set(Object.values(RunLifecycleEvent));

/** True for `m4trix:run.completed`, `m4trix:run.failed` and `m4trix:run.cancelled`. */
export function isRunEndEnvelope(envelope: { name: string }): envelope is RunEndEnvelope {
  return runEndNames.has(envelope.name);
}

/** True for every event the runtime publishes about a run (`RunLifecycleEvent`). */
export function isRunLifecycleEnvelope(envelope: {
  name: string;
}): envelope is RunLifecycleEnvelope {
  return lifecycleNames.has(envelope.name);
}

/* ─── Outcomes ─── */

/** How a run ended. `failed` keeps the original error for tracers; only the payload reaches clients. */
export type RunOutcome =
  | { status: 'completed'; payload: RunCompletedPayload }
  | { status: 'failed'; payload: RunFailedPayload; error: unknown }
  | { status: 'cancelled'; payload: RunCancelledPayload };

/** @internal */
export type FailedOutcome = Extract<RunOutcome, { status: 'failed' }>;

/**
 * Nothing was left to do in a run for `idleTimeout`, and none of the events came that end it; or it
 * ran longer than `maxDuration`.
 */
export class RunTimeoutError extends Error {
  readonly _tag = 'RunTimeoutError';

  constructor(
    readonly kind: 'idle-timeout' | 'max-duration',
    readonly timeoutMillis: number,
    /** Names of the events that would have ended a run that timed out idle. */
    readonly awaited: readonly string[] = [],
  ) {
    const events = awaited.map((name) => JSON.stringify(name)).join(' or ');
    super(
      kind === 'idle-timeout'
        ? `Nothing was left to do in the run for ${timeoutMillis}ms, and no ${events} had come to end it`
        : `Run exceeded its maximum duration of ${timeoutMillis}ms`,
    );
    this.name = 'RunTimeoutError';
  }
}

/**
 * A durable event of the run could not be written to the network store, even after retries. Its
 * message is client-safe; `cause` (the store's own error) only reaches tracers.
 */
export class NetworkStoreError extends Error {
  readonly _tag = 'NetworkStoreError';

  constructor(
    readonly eventName: string,
    readonly cause: unknown,
    /** What was to be written, when it is not the event itself. */
    what = `event "${eventName}"`,
  ) {
    super(`Could not write ${what} to the network store`);
    this.name = 'NetworkStoreError';
  }
}

/**
 * The process that had the run is gone, or was silent for longer than its `lease`: it crashed, was
 * killed, or was paused. Another process of the network has ended the run, as it could not carry it
 * on; its message says why.
 */
export class RunAbandonedError extends Error {
  readonly _tag = 'RunAbandonedError';

  constructor(reason = 'the server it was on stopped, or was silent for too long') {
    super(`The run was abandoned: ${reason}`);
    this.name = 'RunAbandonedError';
  }
}

/** @internal The outcome of a run that nobody carries on. */
export function abandonedOutcome(reason?: string): RunOutcome {
  const error = new RunAbandonedError(reason);
  return {
    status: 'failed',
    error,
    payload: { error: { ...serializeError(error), kind: 'abandoned' } },
  };
}

/**
 * @internal Another process has the run: what tracers of this one get for it. It is neither over nor
 * cancelled, so no client and no app ever sees this.
 */
export class RunLostError extends Error {
  readonly _tag = 'RunLostError';

  constructor() {
    super('The run goes on in another process, as this one was silent for longer than its lease');
    this.name = 'RunLostError';
  }
}

/**
 * A resumed SSE stream's run is not running on this server, and the store does not know how it goes
 * on: its history has no run-end event, and there is no record of the run. That is so when the store
 * has no `runs` (see `AgentNetworkStore`), and the server of the run stopped before the end or is
 * another one. Sent to that stream only (as `m4trix:run.failed`, kind `run-unavailable`, without an
 * SSE id); never stored.
 */
export class RunUnavailableError extends Error {
  readonly _tag = 'RunUnavailableError';

  constructor() {
    super('The run is not running on this server and has no run-end event in its history');
    this.name = 'RunUnavailableError';
  }
}

/** @internal The run-end event of a resumed stream whose run is unavailable here. */
export function runUnavailableEnvelope(meta: EventMeta): RunFailedEnvelope {
  return runEndEnvelope(meta, {
    status: 'failed',
    error: new RunUnavailableError(),
    payload: { error: { ...serializeError(new RunUnavailableError()), kind: 'run-unavailable' } },
  }) as RunFailedEnvelope;
}

/**
 * @internal The last event of an SSE stream the server failed to keep writing: client-safe, never
 * stored, the cause stays in the server's log.
 */
export function streamFailedEnvelope(meta: {
  runId: string;
  contextId: string;
}): RunFailedEnvelope {
  return {
    name: RunLifecycleEvent.failed,
    meta: { runId: meta.runId, contextId: meta.contextId },
    payload: {
      error: { name: 'StreamError', message: 'The event stream failed', kind: 'stream-error' },
    },
  };
}

/** Reported to tracers when a run is cancelled, so cancelled runs don't look successful. */
export class RunCancelledError extends Error {
  readonly _tag = 'RunCancelledError';

  constructor(readonly reason: RunCancelledPayload['reason']) {
    super(`Run cancelled (${reason})`);
    this.name = 'RunCancelledError';
  }
}

/**
 * The run of an agent is over. What the agent still waits for rejects with this error: an `ask`, a
 * `run`, or a read of the conversation that was to hold what it emitted last. Tracers get it for an
 * invocation that was cut short because its run failed or was cancelled.
 */
export class AgentAbortedError extends Error {
  readonly _tag = 'AgentAbortedError';

  constructor(readonly runStatus: RunOutcome['status']) {
    super(`Agent invocation aborted: run ${runStatus}`);
    this.name = 'AgentAbortedError';
  }
}

/** Name and message only: stacks, causes and custom fields stay on the server. */
export function serializeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name || 'Error', message: error.message };
  }
  return { name: 'Error', message: typeof error === 'string' ? error : String(error) };
}

/** The error a tracer's `onRunEnd` receives for an outcome; `undefined` for completed runs. */
export function outcomeError(outcome: RunOutcome | undefined): Error | undefined {
  if (!outcome || outcome.status === 'completed') return undefined;
  if (outcome.status === 'cancelled') return new RunCancelledError(outcome.payload.reason);
  const { error } = outcome;
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * The tracer status of a run that ended with `outcome`, or of an invocation that run's end cut
 * short. A run without an outcome (never started, or still going) traces as `ok`.
 */
export function outcomeTraceStatus(outcome: RunOutcome | undefined): NetworkTraceStatus {
  switch (outcome?.status) {
    case 'failed':
      return 'error';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'ok';
  }
}

/** @internal `outcome` with the run's usage on its payload; unchanged when nothing was reported. */
export function withRunUsage(outcome: RunOutcome, usage: RunUsage | undefined): RunOutcome {
  if (!usage) return outcome;
  switch (outcome.status) {
    case 'completed':
      return { ...outcome, payload: { ...outcome.payload, usage } };
    case 'failed':
      return { ...outcome, payload: { ...outcome.payload, usage } };
    case 'cancelled':
      return { ...outcome, payload: { ...outcome.payload, usage } };
  }
}

/** @internal The outcome of a run that went past `limit`. */
export function limitExceededOutcome(
  limit: RunLimitName,
  max: number,
  agentId?: string,
): RunOutcome {
  const error = new RunLimitExceededError(limit, max);
  return {
    status: 'failed',
    error,
    payload: {
      error: { ...serializeError(error), kind: 'limit-exceeded', limit, max },
      ...(agentId !== undefined && { agentId }),
    },
  };
}

/**
 * @internal The outcome of a run failed by `agentId` with `error` (thrown, or passed to `fail()`):
 * kind `invalid-emit` for an `EmitValidationError`, `agent-error` otherwise.
 */
export function agentFailureOutcome(agentId: string, error: unknown): FailedOutcome {
  return { status: 'failed', error, payload: { agentId, error: serializeAgentError(error) } };
}

/** @internal The client-safe form of an agent failure (see `agentFailureOutcome`). */
export function serializeAgentError(error: unknown): SerializedRunError {
  if (isEmitValidationError(error)) {
    return { ...serializeError(error), kind: 'invalid-emit', event: error.eventName };
  }
  return { ...serializeError(error), kind: 'agent-error' };
}

/** @internal The outcome of a run whose event could not be stored. */
export function storeErrorOutcome(error: NetworkStoreError): RunOutcome {
  return {
    status: 'failed',
    error,
    payload: { error: { ...serializeError(error), kind: 'store-error' } },
  };
}

export function runEndEnvelope(meta: EventMeta, outcome: RunOutcome): RunEndEnvelope {
  const runMeta: EventMeta = {
    runId: meta.runId,
    contextId: meta.contextId,
    ...(meta.principalId !== undefined && { principalId: meta.principalId }),
    ...(meta.parentRunId !== undefined && { parentRunId: meta.parentRunId }),
  };
  switch (outcome.status) {
    case 'completed':
      return { name: RunLifecycleEvent.completed, meta: runMeta, payload: outcome.payload };
    case 'failed':
      return { name: RunLifecycleEvent.failed, meta: runMeta, payload: outcome.payload };
    case 'cancelled':
      return { name: RunLifecycleEvent.cancelled, meta: runMeta, payload: outcome.payload };
  }
}

/* ─── Agent Error Policy ─── */

/**
 * What a network does when an agent throws (or rejects) and no `ask` waits for its answer.
 * - `'fail'`: end the run with `m4trix:run.failed` and abort its other in-flight agents.
 * - `'continue'`: publish `m4trix:agent.error` and keep the run going.
 */
export type AgentErrorPolicy = 'fail' | 'continue';
