import { Effect, Schedule } from 'effect';
import type * as Duration from 'effect/Duration';
import type { NetworkLogger } from '../logger.js';
import { type RunUsage, snapshotUsage } from '../usage.js';
import type { Envelope, RunMeta } from './envelope.js';
import { serializeError } from './run-lifecycle.js';
import type { RunRecord } from './run-records.js';
import { isFencedError, type RunLedger } from './stores/run-ledger.js';

/**
 * What the ledger keeps of a run besides its events, for the process that carries it on when this one
 * is gone. The version of the app may be another one there: so change what a note says only by
 * adding to it.
 */

/**
 * That an agent is done with an event, so that nobody gives it that again. It is written after all
 * that the agent emitted is stored.
 *
 * - The process dies right before it: the agent handles the event again. What it emitted then is in
 *   the log already, and counts.
 * - Right after it: nothing is lost.
 */
export type HandledNote = {
  /** What it reported with `reportUsage`, its tools included. */
  readonly usage?: RunUsage;
  /** It failed, and the run went on: with an `m4trix:agent.error`, which comes after this. */
  readonly error?: { readonly name: string; readonly message: string };
  /** The ids of the events that it took from its inbox meanwhile: it is done with those as well. */
  readonly took?: readonly string[];
};

/** An agent and an event that it handles. */
export type Handling = { readonly agentId: string; readonly trigger: Envelope };

/** The id of a note says what it is about: whoever reads all of a run finds its way by them. */
const handledId = ({ agentId, trigger }: Handling): string =>
  JSON.stringify(['handled', agentId, trigger.meta.eventId]);

/** What is known of an invocation once it is over. */
export type Handled = {
  readonly usage?: RunUsage | undefined;
  readonly took: readonly string[];
  /** What it threw. */
  readonly failure?: { readonly error: unknown };
};

const handledNote = ({ usage, took, failure }: Handled): HandledNote => ({
  ...(failure && { error: serializeError(failure.error) }),
  ...(usage && { usage: snapshotUsage(usage) }),
  ...(took.length > 0 && { took }),
});

export type RunNotes = {
  /** Whether anybody could ever read a note of the run. If not, none is written. */
  readonly areKept: (run: RunRecord) => boolean;
  /**
   * Notes that the agent is done. Succeeds once that is stored, or cannot be, which is logged: at
   * worst the agent does it again.
   */
  readonly handled: (run: RunRecord, handling: Handling, result: Handled) => Effect.Effect<void>;
  /**
   * The same without waiting for it, and only when something else happens in the run: when that is
   * over, nobody asks any more.
   */
  readonly handledSoon: (run: RunRecord, handling: Handling, result: Handled) => void;
};

export function createRunNotes(options: {
  readonly ledger: RunLedger | undefined;
  /** How often a note is tried, waiting `firstWait` and then twice as long each time. */
  readonly attempts: number;
  readonly firstWait: Duration.Duration;
  /** To be called when the ledger says that this process does not have the run any more. */
  readonly leaveRun: (meta: RunMeta, run: RunRecord) => Effect.Effect<void>;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
}): RunNotes {
  const { ledger, attempts, firstWait, leaveRun, logger } = options;
  /** Runs of which a note was lost: once is enough to know that the store does not take them. */
  const warned = new WeakSet<RunRecord>();

  /** Has the ledger keep `value` under `id`, and succeeds with what it has there. */
  const write = (run: RunRecord, id: string, value: unknown): Effect.Effect<unknown, unknown> =>
    Effect.suspend(() => {
      const ref = run.place?.ref();
      // It is over meanwhile.
      if (!ledger || !ref || run.outcome) return Effect.succeed(value);
      return Effect.tryPromise({
        try: () => ledger.note(ref, id, value),
        catch: (error) => error,
      }).pipe(
        Effect.retry({
          schedule: Schedule.exponential(firstWait),
          times: attempts - 1,
          while: (error) => !run.outcome && !isFencedError(error),
        }),
      );
    });

  const handled: RunNotes['handled'] = (run, handling, result) =>
    write(run, handledId(handling), handledNote(result)).pipe(
      Effect.catch((error) =>
        Effect.suspend(() => {
          if (run.outcome) return Effect.void;
          const { agentId, trigger } = handling;
          const { runId, contextId } = trigger.meta;
          if (isFencedError(error)) return leaveRun({ runId, contextId }, run);
          if (warned.has(run)) return Effect.void;
          warned.add(run);
          logger.error(
            `[m4trix] could not note that agent "${agentId}" has handled "${trigger.name}" in run ` +
              `${runId}. If this process dies before the run is over, the agent handles it again:`,
            error,
          );
          return Effect.void;
        }),
      ),
      Effect.asVoid,
    );

  return {
    areKept: (run) => ledger?.durable === true && run.place?.ref() !== undefined,
    handled,
    handledSoon: (run, handling, result) => {
      const note = (): void => {
        Effect.runFork(handled(run, handling, result));
      };
      // By then it is known what else goes on in the run.
      queueMicrotask(() => {
        if (run.pending === 0 && run.endsWhenQuiet) run.putOff.push(note);
        else note();
      });
    },
  };
}
