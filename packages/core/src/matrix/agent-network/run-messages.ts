import { Effect } from 'effect';
import type { RunCancelledPayload } from './run-lifecycle.js';
import type { RunPlaces } from './run-places.js';
import type { RunRegistry } from './run-registry.js';

/**
 * What a process sends to a run that goes on in another one (`RunLedger.send`). The process that has
 * the run gets it with its next sign of life (see `Ownership`), does what it says, and acknowledges
 * it. Each has an id of its own, so one that comes twice does nothing twice.
 *
 * Another version of the app, or of this package, may read it: so change what is here only by adding
 * to it, or with a new `version`.
 */
export type RunRequest = CancelRequest;

/**
 * End the run, or one that waits there. With `interrupted` everything in its conversation, as
 * somebody wants to begin something new there.
 */
export type CancelRequest = {
  readonly version: 1;
  readonly kind: 'cancel';
  readonly runId: string;
  readonly reason: RunCancelledPayload['reason'];
};

export const cancelRequest = (
  runId: string,
  reason: RunCancelledPayload['reason'],
): CancelRequest => ({ version: 1, kind: 'cancel', runId, reason });

/** What `body` asks for; `undefined` for what this version does not know, which it leaves alone. */
export function requestOf(body: unknown): RunRequest | undefined {
  const { version, kind } = (body ?? {}) as Partial<RunRequest>;
  return version === 1 && kind === 'cancel' ? (body as RunRequest) : undefined;
}

/** Does what other processes ask of the runs of a plane. */
export type RunReceiver = {
  /**
   * `body` was sent to a run of `principalId`. Calls `done` when it need not come again: at once for
   * what ends the run, as that is acknowledged with its end. Who asks for the end of one that is over
   * already is told so by the message that is left.
   */
  readonly receive: (body: unknown, principalId: string | undefined, done: () => void) => void;
};

export function createRunReceiver(own: {
  readonly registry: RunRegistry;
  readonly places: () => Pick<RunPlaces, 'interrupt'>;
}): RunReceiver {
  const { registry, places } = own;
  return {
    receive: (body, principalId, done) => {
      const request = requestOf(body);
      if (!request) return;
      const running = registry.find(request.runId, principalId);
      if (!running || running.run.outcome()) return;
      done();
      if (request.reason === 'interrupted') {
        places().interrupt({ ...running.meta, principalId });
      } else {
        Effect.runFork(running.run.cancel(request.reason));
      }
    },
  };
}
