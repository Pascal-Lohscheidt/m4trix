import type { RunCompletedPayload, RunOutcome } from './run-lifecycle.js';

/** The network was stopped (`app.stop()`): it starts no new runs. */
export class NetworkStoppedError extends Error {
  readonly _tag = 'NetworkStoppedError' as const;
  /** What `FetchEndpoint` and `ExpressEndpoint` answer a request with that would start a run. */
  readonly status = 503 as const;

  constructor() {
    super('The network was stopped and starts no new runs');
    this.name = 'NetworkStoppedError';
  }

  /** The response body: `{ error: 'network_stopped' }`. */
  toJSON(): { readonly error: 'network_stopped' } {
    return { error: 'network_stopped' };
  }
}

/** A run was to start with the `runId` of one that goes on, or that just ended, whoever's it is. */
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

/**
 * A run was to start with an event no agent of the network listens to on its main channel: nothing
 * would happen in it until it times out. Nothing was started.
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

/** How the run ended, in the words of `RunEndedError`. */
function describeEnd(outcome: RunOutcome): string {
  switch (outcome.status) {
    case 'completed':
      return describeCompletion(outcome.payload);
    case 'failed': {
      const { agentId, error } = outcome.payload;
      const who = agentId === undefined ? '' : `agent "${agentId}": `;
      return `it failed (${error.kind}): ${who}${error.message}`;
    }
    case 'cancelled':
      return `it was cancelled (${outcome.payload.reason})`;
  }
}

/**
 * A run of `app.run(event, { until })` or `ctx.run(event, { until })` ended without one of its
 * `until` events: an agent failed or completed it, it went over a limit or a timeout, or it was
 * cancelled. The message says which, `outcome` holds the details, and `cause` the original error of
 * a failed run (what the agent threw).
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
    super(`Run ${runId} ended without ${events}: ${describeEnd(outcome)}`);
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
