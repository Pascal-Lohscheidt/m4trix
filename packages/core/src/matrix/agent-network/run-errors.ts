import type { RunOutcome } from './run-lifecycle.js';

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

/** `app.start` (or `app.run`) was given the `runId` of a run that goes on, or that just ended. */
export class RunIdInUseError extends Error {
  readonly _tag = 'RunIdInUseError' as const;

  constructor(readonly runId: string) {
    super(`The run id ${JSON.stringify(runId)} is in use: every run needs its own`);
    this.name = 'RunIdInUseError';
  }
}

/** How the run ended, in the words of `RunEndedError`. */
function describeEnd(outcome: RunOutcome): string {
  switch (outcome.status) {
    case 'completed':
      return outcome.payload.reason === 'agent'
        ? `agent "${outcome.payload.agentId}" completed it`
        : `"${outcome.payload.event}" ends every run of this network (endsOn)`;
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
 * A run of `app.run(event, { until })` ended without one of its `until` events: an agent failed or
 * completed it, it went over a limit or a timeout, or it was cancelled. The message says which,
 * `outcome` holds the details, and `cause` the original error of a failed run (what the agent
 * threw).
 */
export class RunEndedError extends Error {
  readonly _tag = 'RunEndedError' as const;
  /** The original error of a failed run; `undefined` otherwise. */
  readonly cause: unknown;

  constructor(
    readonly runId: string,
    readonly outcome: RunOutcome,
    until: Iterable<string>,
  ) {
    const events = [...until].map((name) => JSON.stringify(name)).join(' or ');
    super(`Run ${runId} ended without ${events}: ${describeEnd(outcome)}`);
    this.name = 'RunEndedError';
    this.cause = outcome.status === 'failed' ? outcome.error : undefined;
  }
}
