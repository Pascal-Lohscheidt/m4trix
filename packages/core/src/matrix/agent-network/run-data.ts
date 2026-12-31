import * as Duration from 'effect/Duration';
import type { ChannelName } from './channel.js';
import type { BegunRun } from './child-runs.js';
import { type DetachedOrigin, namesOf } from './detached-runs.js';
import type { Envelope, RunMeta } from './envelope.js';
import {
  isRunEndEnvelope,
  type ResolvedRunLimits,
  type RunCancelledPayload,
  RunLifecycleEvent,
  type RunOutcome,
} from './run-lifecycle.js';
import type { RunTimeouts } from './run-options.js';
import type { KeptClaims } from './stored-principal.js';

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
  /** What `recovery.keep` wants to have of that principal besides. Absent when that is nothing. */
  readonly kept?: KeptClaims;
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
    /** `ctx.run` waits for its answer: no agent is told of its end. */
    readonly isAwaited?: true;
  };
  /**
   * For a run that agents began: the names of the channels on which an agent publishes in it that came
   * with a tool, and of those of the agents that a tool began it for.
   */
  readonly within?: {
    readonly publishesTo: readonly ChannelName[];
    readonly tasks: readonly ChannelName[];
  };
  /** For a detached run: where it was begun. Whoever ends it reports that there. */
  readonly origin?: DetachedOrigin;
  /**
   * A request began it: its process cancels it when nobody reads it any more (`reconnectWindow`). Who
   * reads it in another process has to tell that (see `ReadRequest`).
   */
  readonly needsReader?: true;
  /**
   * The run that has taken the start event (`whenBusy: 'steer'`). There is no other run then: the
   * record is only there for who sends the event again, and is closed at once.
   */
  readonly takenBy?: string;
  /**
   * The agents that its process has, or the first of many. Who carries it on and lacks one says so.
   * Absent in records of older versions.
   */
  readonly agents?: readonly string[];
  /**
   * The run was cancelled, for this reason, while it waited for its turn and another process had its
   * event, too (see `StartRequest`), or was asked to cancel it (see `withdrawnUnseen`). It never began,
   * and the record keeps everybody from doing so.
   */
  readonly withdrawn?: RunCancelledPayload['reason'];
  /** This is no run either, but says that the end of one is still to be told (see `OwedReport`). */
  readonly report?: OwedReport;
};

/**
 * A detached run that is over, whose end nobody has told yet where it was begun. The ledger has this
 * from right before it closes that run until its report is in the log there: so somebody tells it,
 * whichever process dies.
 */
export type OwedReport = {
  readonly run: RunMeta;
  readonly result: RunResult;
  /** What the record of the run says. */
  readonly data: RunData;
};

/** The id of the event that a run starts with, from the `data` of its record. */
export const startIdOf = (data: unknown): string | undefined =>
  (data as Partial<RunData> | undefined)?.start?.eventId;

/** The run that has that event, when it is not the run of the record itself. */
export const takerIdOf = (data: unknown): string | undefined =>
  (data as Partial<RunData> | undefined)?.takenBy;

/** The run whose end is still to be told, when the record is there for that. */
export const reportIn = (data: unknown): OwedReport | undefined =>
  (data as Partial<RunData> | undefined)?.report;

/**
 * The `data` of a record that says so of a run whose process only has its event in memory: whoever is
 * to cancel it knows its id, and nothing else.
 */
export const withdrawnUnseen = (
  reason: RunCancelledPayload['reason'],
): Pick<RunData, 'version' | 'withdrawn'> => ({ version: 1, withdrawn: reason });

/** Why the run was cancelled before it began, when the record says that. */
export const withdrawnIn = (data: unknown): RunCancelledPayload['reason'] | undefined =>
  (data as Partial<RunData> | undefined)?.withdrawn;

/** Whether the record is of a run. Others only say what has become of an event, or is to be told. */
export const isOfRun = ({ data }: { readonly data: unknown }): boolean =>
  takerIdOf(data) === undefined && withdrawnIn(data) === undefined && reportIn(data) === undefined;

/** Whether the process of the run wants to know who reads it, from the `data` of its record. */
export const needsReader = (data: unknown): boolean =>
  (data as Partial<RunData> | undefined)?.needsReader === true;

type RunFacts = {
  readonly event: Envelope;
  readonly principalId: string | undefined;
  readonly kept?: KeptClaims | undefined;
  readonly until: Iterable<string> | undefined;
  readonly limits: ResolvedRunLimits;
  readonly timeouts: RunTimeouts;
  readonly begun: BegunRun | undefined;
  /** The names of the agents. */
  readonly agents: readonly string[];
  readonly needsReader?: boolean;
};

/** How many characters of names a record has: every run writes them. */
const NAMES_LENGTH = 400;
const firstOf = (names: readonly string[]): readonly string[] => {
  let left = NAMES_LENGTH;
  const over = names.findIndex((name) => {
    left -= name.length;
    return left < 0;
  });
  return over < 0 ? names : names.slice(0, over);
};

const limitOf = (value: number): Limit => (Number.isFinite(value) ? value : null);
const numberOf = (limit: Limit): number => limit ?? Number.POSITIVE_INFINITY;

/** The limits and timeouts of a run, from the `data` of its record. */
export function settingsIn({ limits, timeouts }: RunData): {
  readonly limits: ResolvedRunLimits;
  readonly timeouts: RunTimeouts;
} {
  const { idleTimeout, maxDuration } = timeouts;
  return {
    limits: {
      maxDepth: numberOf(limits.maxDepth),
      maxEvents: numberOf(limits.maxEvents),
      maxRuns: numberOf(limits.maxRuns),
      maxTokens: numberOf(limits.maxTokens),
      maxCostUsd: numberOf(limits.maxCostUsd),
    },
    timeouts: {
      ...(idleTimeout !== undefined && { idleTimeout: numberOf(idleTimeout) }),
      ...(maxDuration !== undefined && { maxDuration: numberOf(maxDuration) }),
    },
  };
}

export function runDataOf(run: RunFacts): RunData {
  const { event, principalId, kept, until, limits, timeouts, begun, agents } = run;
  const { origin, trace, isAwaited, publishesTo, tasks } = begun ?? {};
  const begunBy = trace?.parent;
  const { eventId, causationId } = event.meta;
  const { idleTimeout, maxDuration } = timeouts;
  return {
    version: 1,
    start: { eventId: eventId as string, name: event.name },
    ...(principalId !== undefined && { principalId }),
    ...(kept && { kept }),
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
        ...(isAwaited && { isAwaited }),
      },
    }),
    ...((publishesTo?.length || tasks?.length) && {
      within: { publishesTo: namesOf(publishesTo), tasks: namesOf(tasks) },
    }),
    ...(origin && { origin }),
    agents: firstOf(agents),
    ...(run.needsReader && { needsReader: true }),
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
