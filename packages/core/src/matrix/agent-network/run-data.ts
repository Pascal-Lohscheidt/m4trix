import * as Duration from 'effect/Duration';
import type { DetachedOrigin } from './detached-runs.js';
import type { Envelope } from './envelope.js';
import {
  isRunEndEnvelope,
  type ResolvedRunLimits,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { RunTimeouts } from './run-options.js';

/**
 * What the record of a run says of it, in the ledger of the store: `data` from its start on, `result`
 * once it is over. Another process reads it, which may be of another version of the app, or of this
 * package: so change what is here only by adding to it, or with a new `version`.
 */

/** A number, or `null` for no limit: JSON has no `Infinity`. */
type Limit = number | null;

/** All that is needed to carry the run on elsewhere and that its events do not say. */
export type RunData = {
  readonly version: 1;
  /** The event it starts with. No other run has its id. */
  readonly start: { readonly eventId: string; readonly name: string };
  /** Whose run it is; absent for an anonymous one. */
  readonly principalId?: string;
  /** Names of the events that complete it, besides the network's own (`endsOn`). */
  readonly until?: readonly string[];
  readonly limits: { readonly [Name in keyof ResolvedRunLimits]: Limit };
  /** In milliseconds. Those that are not there have the default. */
  readonly timeouts: { readonly [Name in keyof RunTimeouts]: Limit };
  /** For a run begun in another one: by which agent, and for which call of its tools. */
  readonly begunBy?: {
    readonly agentId: string;
    /** The event that the agent was handling. */
    readonly causationId?: string;
    readonly tool?: { readonly name: string; readonly toolCallId: string };
  };
  /** For a detached run: where it was begun. Whoever ends it reports that there. */
  readonly origin?: DetachedOrigin;
  /**
   * The run that has taken the start event (`whenBusy: 'steer'`). There is no other run then: the
   * record is only there for who sends the event again, and is closed at once.
   */
  readonly takenBy?: string;
};

/** The id of the event that a run starts with, from the `data` of its record. */
export const startIdOf = (data: unknown): string | undefined =>
  (data as Partial<RunData> | undefined)?.start?.eventId;

/** The run that has that event, when it is not the run of the record itself. */
export const takerIdOf = (data: unknown): string | undefined =>
  (data as Partial<RunData> | undefined)?.takenBy;

type RunFacts = {
  readonly event: Envelope;
  readonly principalId: string | undefined;
  readonly until: Iterable<string> | undefined;
  readonly limits: ResolvedRunLimits;
  readonly timeouts: RunTimeouts;
  readonly begunBy:
    | {
        readonly agentId: string;
        readonly tool?: { readonly name: string; readonly toolCallId: string } | undefined;
      }
    | undefined;
  readonly origin?: DetachedOrigin | undefined;
};

const limitOf = (value: number): Limit => (Number.isFinite(value) ? value : null);

export function runDataOf(run: RunFacts): RunData {
  const { event, principalId, until, limits, timeouts, begunBy, origin } = run;
  const { eventId, causationId } = event.meta;
  const { idleTimeout, maxDuration } = timeouts;
  return {
    version: 1,
    start: { eventId: eventId as string, name: event.name },
    ...(principalId !== undefined && { principalId }),
    ...(until && { until: [...until] }),
    limits: {
      maxDepth: limitOf(limits.maxDepth),
      maxEvents: limitOf(limits.maxEvents),
      maxRuns: limitOf(limits.maxRuns),
      maxTokens: limitOf(limits.maxTokens),
      maxCostUsd: limitOf(limits.maxCostUsd),
    },
    timeouts: {
      ...(idleTimeout !== undefined && { idleTimeout: limitOf(Duration.toMillis(idleTimeout)) }),
      ...(maxDuration !== undefined && { maxDuration: limitOf(Duration.toMillis(maxDuration)) }),
    },
    ...(begunBy && {
      begunBy: {
        agentId: begunBy.agentId,
        ...(causationId !== undefined && { causationId }),
        ...(begunBy.tool && {
          tool: { name: begunBy.tool.name, toolCallId: begunBy.tool.toolCallId },
        }),
      },
    }),
    ...(origin && { origin }),
  };
}

/** How the run ended: what its run-end event says. */
export type RunResult = {
  readonly status: RunOutcome['status'];
  readonly payload: unknown;
};

const STATUS: Readonly<Record<string, RunOutcome['status']>> = {
  [RunLifecycleEvent.completed]: 'completed',
  [RunLifecycleEvent.failed]: 'failed',
  [RunLifecycleEvent.cancelled]: 'cancelled',
};

/** The result of the run that `event` ends; `undefined` for any other event. */
export const resultOf = (event: {
  readonly name: string;
  readonly payload: unknown;
}): RunResult | undefined =>
  isRunEndEnvelope(event)
    ? { status: STATUS[event.name] as RunOutcome['status'], payload: event.payload }
    : undefined;

/**
 * The outcome of a run that ended in another process. Of the error it failed with, only the name and
 * the message are known here.
 */
export function outcomeOf(result: RunResult): RunOutcome {
  if (result.status !== 'failed') return result as RunOutcome;
  const { status, payload } = result as Omit<Extract<RunOutcome, { status: 'failed' }>, 'error'>;
  const error = new Error(payload.error.message);
  error.name = payload.error.name;
  return { status, payload, error };
}
