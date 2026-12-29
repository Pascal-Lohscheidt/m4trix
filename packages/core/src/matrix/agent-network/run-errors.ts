import { isTagged } from '../tagged.js';
import type { RunMeta } from './envelope.js';
import type {
  FailedOutcome,
  RunCancelledPayload,
  RunCompletedPayload,
  RunOutcome,
} from './run-lifecycle.js';

/**
 * The network was stopped (`app.stop()`). It starts no new runs. A run that was going on may go on
 * in another process: then `goesOnElsewhere` is `true`, and it must not be started again.
 */
export class NetworkStoppedError extends Error {
  readonly _tag = 'NetworkStoppedError' as const;
  /** What `FetchEndpoint` and `ExpressEndpoint` answer a request with that would start a run. */
  readonly status = 503 as const;
  /** Whether it is about a run that another process carries on. `false`: nothing was started. */
  readonly goesOnElsewhere: boolean;

  /** `runId`: that of a run which goes on elsewhere. */
  constructor(runId?: string) {
    super(
      runId === undefined
        ? 'The network was stopped and starts no new runs'
        : `The network was stopped, and run ${runId} was handed over: it goes on in another process`,
    );
    this.name = 'NetworkStoppedError';
    this.goesOnElsewhere = runId !== undefined;
  }

  /** The response body: `{ error: 'network_stopped' }`. */
  toJSON(): { readonly error: 'network_stopped' } {
    return { error: 'network_stopped' };
  }
}

/** A run was to start with the `runId` of another one: every run has one of its own, also later. */
export class RunIdInUseError extends Error {
  readonly _tag = 'RunIdInUseError' as const;
  /** What `FetchEndpoint` and `ExpressEndpoint` answer a request with that would start the run. */
  readonly status = 409 as const;

  constructor(readonly runId: string) {
    super(`The run id ${JSON.stringify(runId)} is in use: every run needs its own`);
    this.name = 'RunIdInUseError';
  }

  /** The response body: `{ error: 'run_id_in_use' }`. */
  toJSON(): { readonly error: 'run_id_in_use' } {
    return { error: 'run_id_in_use' };
  }
}

/** The run of an earlier start with the same key, or of the same one in another process. */
export type EarlierRun = RunMeta & {
  /** The `eventId` of the event of that start. */
  readonly startId: string;
  /** The run did not begin with the event: it went on already, and has taken it (see `Steerer`). */
  readonly isTaker?: boolean;
  /** There is no such run: it was cancelled for this reason while it waited in several processes. */
  readonly withdrawn?: RunCancelledPayload['reason'] | undefined;
};

/**
 * The run was not begun, as there is one with its `idempotencyKey`, or another process has
 * begun with its event. No caller sees this.
 */
export class DuplicateRunError extends Error {
  readonly _tag = 'DuplicateRunError' as const;

  constructor(readonly earlier: EarlierRun) {
    super(
      `The run ${JSON.stringify(earlier.runId)} was begun by the same start, or an earlier one`,
    );
    this.name = 'DuplicateRunError';
  }
}

/**
 * What happened in a conversation was to be told there, and that was deleted meanwhile. It
 * must not come back by this.
 */
export class ConversationDeletedError extends Error {
  readonly _tag = 'ConversationDeletedError' as const;

  constructor(readonly contextId: string) {
    super(`The conversation ${JSON.stringify(contextId)} was deleted`);
    this.name = 'ConversationDeletedError';
  }
}

/**
 * A run was to start in a conversation in which another one is going on, and `whenBusy` says that it
 * must not (`'reject'`), or too many wait there already. Or it would have waited for ever: for a run
 * that itself waits for one it was begun in. The message says which. Nothing was started.
 */
export class ConversationBusyError extends Error {
  readonly _tag = 'ConversationBusyError' as const;
  /** What `FetchEndpoint` and `ExpressEndpoint` answer a request with that would start the run. */
  readonly status = 409 as const;

  constructor(
    /** The conversation. */
    readonly contextId: string,
    /** The run that is going on in it. */
    readonly runId: string,
    why = 'whenBusy is "reject"',
  ) {
    super(
      `The conversation ${JSON.stringify(contextId)} is busy with the run ` +
        `${JSON.stringify(runId)}: ${why}`,
    );
    this.name = 'ConversationBusyError';
  }

  /** The response body: `{ error: 'conversation_busy', runId }`. */
  toJSON(): { readonly error: 'conversation_busy'; readonly runId: string } {
    return { error: 'conversation_busy', runId: this.runId };
  }
}

/**
 * A run was to start with an event that no agent of the network listens to on its main channel, so
 * nothing would happen in it. It was not started.
 */
export class NoListenerError extends Error {
  readonly _tag = 'NoListenerError' as const;

  constructor(readonly eventName: string) {
    super(
      `No agent listens to ${JSON.stringify(eventName)} on the main channel: a run started with ` +
        'it would do nothing (.listensTo([...]) of an agent that is subscribed to it)',
    );
    this.name = 'NoListenerError';
  }
}

/**
 * A conversation was to be followed from an event on that it does not have (any more): it was
 * deleted or it expired, also while it was followed, or the event is not one of it, or a transient
 * one, which is never stored. Whoever follows it has to load it again.
 */
export class PositionNotFoundError extends Error {
  readonly _tag = 'PositionNotFoundError' as const;
  /** What `FetchEndpoint` and `ExpressEndpoint` answer a request with that comes back with it. */
  readonly status = 404 as const;

  constructor(readonly contextId: string) {
    super(
      `The conversation ${JSON.stringify(contextId)} does not have the event to go on after: it was ` +
        'deleted or has expired, or the event is a transient one, which is never stored. Load the ' +
        'conversation again',
    );
    this.name = 'PositionNotFoundError';
  }

  /** The response body: `{ error: 'position_not_found' }`. */
  toJSON(): { readonly error: 'position_not_found' } {
    return { error: 'position_not_found' };
  }
}

/**
 * Who reads a channel (`plane.subscribe`, a proxy's `subscribeOutbound`, a stream that started no
 * run) did not keep up: so many events waited for it that it was ended. It got everything up to
 * there. Nobody else was held up.
 */
export class SlowReaderError extends Error {
  readonly _tag = 'SlowReaderError' as const;

  constructor(
    /** The channel it read. */
    readonly channel: string,
    /** How many events waited for it. */
    readonly waiting: number,
  ) {
    super(
      `A reader of channel ${JSON.stringify(channel)} was ended: it fell ${waiting} events behind`,
    );
    this.name = 'SlowReaderError';
  }
}

function describeCompletion(payload: RunCompletedPayload): string {
  switch (payload.reason) {
    case 'agent':
      return `agent "${payload.agentId}" completed it`;
    case 'terminal-event':
      return `"${payload.event}" ends every run of this network (endsOn)`;
    case 'settled':
      return 'nothing was left to do in it';
  }
}

/**
 * The failure that `outcome` goes back to: of a run begun in this one, or in that one, and so on.
 * `level` is 0 when the run failed by itself.
 */
function originOf(outcome: FailedOutcome): {
  readonly outcome: FailedOutcome;
  readonly level: number;
} {
  let origin = { outcome, level: 0 };
  const seen = new Set<Error>();
  let error = outcome.error;
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (isTagged<RunEndedError>(error, 'RunEndedError') && error.outcome.status === 'failed') {
      origin = { outcome: error.outcome, level: origin.level + 1 };
    }
    error = (error as { cause?: unknown }).cause;
  }
  return origin;
}

function describeFailure(failed: FailedOutcome): string {
  const { outcome, level } = originOf(failed);
  const { agentId, error } = outcome.payload;
  const below = level === 1 ? ' in a run begun in it' : ` in a run ${level} levels below it`;
  const who = agentId === undefined ? '' : `agent "${agentId}": `;
  return `it failed (${error.kind})${level === 0 ? '' : below}: ${who}${error.message}`;
}

/** How the run ended, in the words of `RunEndedError`. */
function describeEnd(outcome: RunOutcome): string {
  switch (outcome.status) {
    case 'completed':
      return describeCompletion(outcome.payload);
    case 'failed':
      return describeFailure(outcome);
    case 'cancelled':
      return `it was cancelled (${outcome.payload.reason})`;
  }
}

/**
 * A run of `app.run(event, { until })` or `ctx.run(event, { until })` ended without one of its
 * `until` events: an agent failed or completed it, it went over a limit or a timeout, or it was
 * cancelled. The message says which, `outcome` holds the details, and `cause` the original error of
 * a failed run (what the agent threw). When that is the `RunEndedError` of a run begun in this one,
 * the message names the failure it goes back to.
 */
export class RunEndedError extends Error {
  readonly _tag = 'RunEndedError' as const;
  /** The original error of a failed run; `undefined` otherwise. */
  declare readonly cause: unknown;

  constructor(
    readonly runId: string,
    readonly outcome: RunOutcome,
    until: Iterable<string>,
  ) {
    const events = [...until].map((name) => JSON.stringify(name)).join(' or ');
    super(`Run ended without ${events}: ${describeEnd(outcome)}`);
    this.name = 'RunEndedError';
    // Not enumerable, like that of any `Error`: `outcome` holds it already, and a run that failed
    // for one below it, and so on, would say all of it twice per level as JSON.
    Object.defineProperty(this, 'cause', {
      value: outcome.status === 'failed' ? outcome.error : undefined,
      configurable: true,
      writable: true,
    });
  }
}
