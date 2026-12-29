import { Effect, Schedule } from 'effect';
import type * as Duration from 'effect/Duration';
import type { NetworkLogger } from '../logger.js';
import type { OnceNote } from '../once.js';
import { type RunUsage, snapshotUsage } from '../usage.js';
import type { Envelope, RunMeta } from './envelope.js';
import { isNotable, untilNoted } from './handover.js';
import { NetworkStoreError, serializeError } from './run-lifecycle.js';
import type { RunRecord } from './run-records.js';
import type { Spent } from './spent.js';
import { isFencedError, type RunLedger } from './stores/run-ledger.js';
import type { ToldNote } from './told.js';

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
  /** What it reported with `reportUsage`, its tools included, also in earlier processes (see `Spent`). */
  readonly usage?: RunUsage;
  /** It failed, and the run went on: with an `m4trix:agent.error`, which comes after this. */
  readonly error?: { readonly name: string; readonly message: string };
  /** The correlation of the `ask` that was told of the failure. */
  readonly ask?: string;
  /** The ids of the events that it took from its inbox meanwhile: it is done with those as well. */
  readonly took?: readonly string[];
  /** The correlations of what it asked and got no answer to: it does not wait for one any more. */
  readonly gaveUp?: readonly string[];
};

/** An agent and an event that it handles. */
export type Handling = { readonly agentId: string; readonly trigger: Envelope };

/** The id of a note says what it is about: whoever reads all of a run finds its way by them. */
const HANDLED = 'handled';
const handledId = ({ agentId, trigger }: Handling): string =>
  JSON.stringify([HANDLED, agentId, trigger.meta.eventId]);

/**
 * That an agent with `.afterCrash('fail')` is about to handle an event: whoever finds this and no
 * `HandledNote` fails the run. It is written before its logic begins.
 *
 * - The process dies right before it: the agent has done nothing, and gets the event again.
 * - Right after it: the run fails, although the agent has done nothing.
 */
const BEGUN = 'begun';
const begunId = ({ agentId, trigger }: Handling): string =>
  JSON.stringify([BEGUN, agentId, trigger.meta.eventId]);

/**
 * What came of a step of `ctx.once`. It is written as soon as its function has returned, before the
 * agent gets the result.
 *
 * - The process dies right before it: the function runs again, with the same `idempotencyKey`.
 * - Right after it: nothing is lost.
 */
const ONCE = 'once';
const onceId = ({ agentId, trigger }: Handling, id: string): string =>
  JSON.stringify([ONCE, agentId, trigger.meta.eventId, id]);

/**
 * What the logic of an agent was told, and the log does not say (see `ToldNote`): the `n`-th of its
 * notes. It is written before the next thing that the agent does is stored, or begins.
 *
 * - The process dies right before it: the logic is told what is there then, and may do other things.
 * - Right after it: it is told the same again.
 */
const TOLD = 'told';
const toldId = ({ agentId, trigger }: Handling, n: number): string =>
  JSON.stringify([TOLD, agentId, trigger.meta.eventId, n]);

/** Names an invocation by its agent and the id of the event that it handles. */
export const invocationKey = (agentId: string, eventId: string): string =>
  JSON.stringify([agentId, eventId]);

/**
 * How far the call of a tool has come that was at work when its run was handed over, as nothing is said
 * in a run any more then (see `kept-calls.ts`): the `n`-th note of the call, and the last one counts.
 */
const CALLED = 'called';
const calledId = ({ agentId, trigger }: Handling, toolCallId: string, n: number): string =>
  JSON.stringify([CALLED, agentId, trigger.meta.eventId, toolCallId, n]);

export type CalledNote =
  /** The tool has done nothing, although the run says that the call has begun. */
  | { readonly state: 'waits' }
  /** Written after that, before the tool does something all the same. */
  | { readonly state: 'begun' }
  | { readonly state: 'over'; readonly result: unknown };

/**
 * What agents had reported with `reportUsage` when their run was handed over, as far as no other note
 * says that: one note of each process, as the last thing that it does in the run.
 *
 * - The process dies before it: what these agents had reported is not counted. The same goes for a
 *   process that dies at any other time.
 * - Right after it: nothing is lost.
 */
export const SPENT = 'spent';
const spentId = (epoch: number): string => JSON.stringify([SPENT, epoch]);
type SpentNote = { readonly by: readonly Spent[] };

/** What an earlier process has noted of a run. */
export type EarlierNotes = {
  readonly handled: ReadonlyArray<
    HandledNote & { readonly agentId: string; readonly eventId: string }
  >;
  /** What agents with `.afterCrash('fail')` have begun. */
  readonly begun: ReadonlyArray<{ readonly agentId: string; readonly eventId: string }>;
  /** What came of the steps of `ctx.once`, by their ids. */
  readonly once: ReadonlyMap<string, OnceNote>;
  /** What the logic of agents was told, by `invocationKey`. */
  readonly told: ReadonlyMap<string, readonly ToldNote[]>;
  /** What agents had reported each time that the run was handed over. */
  readonly spent: readonly Spent[];
  /** The notes of the call of a tool, in their order, whichever event the agent had handled. */
  readonly called: (agentId: string, toolCallId: string) => readonly CalledNote[];
};

/** Reads the notes of a run. Of those that another version wrote, it leaves out what it does not know. */
export function readNotes(
  notes: ReadonlyArray<{ readonly id: string; readonly value: unknown }>,
): EarlierNotes {
  const handled: Array<EarlierNotes['handled'][number]> = [];
  const begun: Array<EarlierNotes['begun'][number]> = [];
  const once = new Map<string, OnceNote>();
  const told = new Map<string, ToldNote[]>();
  const spent: Spent[] = [];
  const called = new Map<string, CalledNote[]>();
  const callKey = (...call: [agentId: string, toolCallId: string]) => JSON.stringify(call);
  for (const { id, value } of notes) {
    const [kind, agentId, eventId, step, n] = partsOf(id);
    if (kind === SPENT) spent.push(...(value as SpentNote).by);
    if (agentId === undefined || eventId === undefined) continue;
    if (kind === HANDLED) handled.push({ ...(value as HandledNote), agentId, eventId });
    if (kind === BEGUN) begun.push({ agentId, eventId });
    if (kind === ONCE && step !== undefined) once.set(step, value as OnceNote);
    if (kind === TOLD && step !== undefined) {
      const own = told.get(invocationKey(agentId, eventId)) ?? [];
      told.set(invocationKey(agentId, eventId), own);
      own[Number(step)] = value as ToldNote;
    }
    if (kind === CALLED && step !== undefined) {
      const own = called.get(callKey(agentId, step)) ?? [];
      own[Number(n)] = value as CalledNote;
      called.set(callKey(agentId, step), own);
    }
  }
  return {
    ...{ handled, begun, once, told, spent },
    called: (...call) => called.get(callKey(...call)) ?? [],
  };
}

/** What an id is made of; nothing for one that no version of this file has made. */
export const partsOf = (id: string): readonly string[] => {
  try {
    const parts: unknown = JSON.parse(id);
    return Array.isArray(parts) ? parts : [];
  } catch {
    return [];
  }
};

/** What is known of an invocation once it is over. */
export type Handled = {
  readonly usage?: RunUsage | undefined;
  readonly took: readonly string[];
  readonly gaveUp: readonly string[];
  /** What it threw, and the `ask` that is told of it. */
  readonly failure?: { readonly error: unknown; readonly ask: string | undefined };
};

const handledNote = ({ usage, took, gaveUp, failure }: Handled): HandledNote => ({
  ...(failure && { error: serializeError(failure.error) }),
  ...(failure?.ask !== undefined && { ask: failure.ask }),
  ...(usage && { usage: snapshotUsage(usage) }),
  ...(took.length > 0 && { took }),
  ...(gaveUp.length > 0 && { gaveUp }),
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
  /** Notes that the agent is about to begin. When that cannot be stored, the run is over by then. */
  readonly begun: (run: RunRecord, handling: Handling) => Effect.Effect<void>;
  /**
   * Notes what came of the step `id` of `ctx.once`, and succeeds with what is noted for it: that of
   * another process, if one was faster. When it cannot be stored, the run is over by then.
   */
  readonly once: (
    run: RunRecord,
    handling: Handling,
    id: string,
    note: OnceNote,
  ) => Effect.Effect<OnceNote>;
  /**
   * Notes what the agent was told, as the `n`-th note of that. When it cannot be stored, the run is
   * over by then.
   */
  readonly told: (
    run: RunRecord,
    handling: Handling,
    n: number,
    note: ToldNote,
  ) => Effect.Effect<void>;
  /**
   * Notes how far the call of a tool has come, as the `n`-th note of that. When it cannot be stored,
   * the run is over here by then, and nobody knows what the tool has done, as after a crash.
   */
  readonly called: (
    run: RunRecord,
    handling: Handling,
    toolCallId: string,
    n: number,
    note: CalledNote,
  ) => Effect.Effect<void>;
  /**
   * Notes what the agents of a run that is handed over have used and nothing else says. Writes nothing
   * when that is so. When it cannot be stored, that is logged.
   */
  readonly spent: (run: RunRecord) => Effect.Effect<void>;
};

export function createRunNotes(options: {
  readonly ledger: RunLedger | undefined;
  /** How often a note is tried, waiting `firstWait` and then twice as long each time. */
  readonly attempts: number;
  readonly firstWait: Duration.Duration;
  /** To be called when the ledger says that this process does not have the run any more. */
  readonly leaveRun: (meta: RunMeta, run: RunRecord) => Effect.Effect<void>;
  /** Fails a run that must not go on without a note. */
  readonly failRun: (meta: RunMeta, error: NetworkStoreError) => Effect.Effect<unknown>;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
}): RunNotes {
  const { ledger, attempts, firstWait, leaveRun, failRun, logger } = options;
  /** Runs of which a note was lost: once is enough to know that the store does not take them. */
  const warned = new WeakSet<RunRecord>();

  /** Has the ledger keep `value` under `id`, and succeeds with what it has there. */
  const write = (run: RunRecord, id: string, value: unknown): Effect.Effect<unknown, unknown> =>
    Effect.suspend(() => {
      const ref = run.place?.ref();
      // It is over meanwhile.
      if (!ledger || !ref || !isNotable(run)) return Effect.succeed(value);
      return Effect.tryPromise({
        try: () => ledger.note(ref, id, value),
        catch: (error) => error,
      }).pipe(
        Effect.retry({
          schedule: Schedule.exponential(firstWait),
          times: attempts - 1,
          while: (error) => isNotable(run) && !isFencedError(error),
        }),
      );
    });

  const handled: RunNotes['handled'] = (run, handling, result) =>
    Effect.suspend(() => {
      const { agentId, trigger } = handling;
      const key = invocationKey(agentId, trigger.meta.eventId as string);
      const spending = run.spent.get(key);
      // The note says it.
      run.spent.delete(key);
      return write(run, handledId(handling), handledNote(result)).pipe(
        Effect.catch((error) =>
          Effect.suspend(() => {
            if (spending) run.spent.set(key, spending);
            if (run.outcome) return Effect.void;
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
    });

  /** The same for a note without which the run must not go on. `what`: for the error. */
  const writeOrFail = <A>(
    run: RunRecord,
    { trigger }: Handling,
    id: string,
    value: A,
    what: string,
  ): Effect.Effect<A> =>
    (write(run, id, value) as Effect.Effect<A, unknown>).pipe(
      Effect.catch((error) =>
        Effect.suspend((): Effect.Effect<unknown> => {
          if (run.outcome) return Effect.void;
          const { runId, contextId } = trigger.meta;
          if (isFencedError(error)) return leaveRun({ runId, contextId }, run);
          return failRun({ runId, contextId }, new NetworkStoreError(trigger.name, error, what));
        }).pipe(Effect.as(value)),
      ),
    );

  const begun: RunNotes['begun'] = (run, handling) => {
    const what = `a note that agent "${handling.agentId}" begins with "${handling.trigger.name}"`;
    return Effect.asVoid(writeOrFail(run, handling, begunId(handling), {}, what));
  };

  const once: RunNotes['once'] = (run, handling, id, note) => {
    const what = `the result of ctx.once(${JSON.stringify(note.key)}) of agent "${handling.agentId}"`;
    return writeOrFail(run, handling, onceId(handling, id), note, what);
  };

  const told: RunNotes['told'] = (run, handling, n, note) => {
    const what = `a note of what agent "${handling.agentId}" got from its inbox, or waited for`;
    return Effect.asVoid(writeOrFail(run, handling, toldId(handling, n), note, what));
  };

  const spent: RunNotes['spent'] = (run) =>
    Effect.suspend(() => {
      const by = [...run.spent.values()].flatMap((it) => it.spent() ?? []);
      const ref = run.place?.ref();
      if (by.length === 0 || !ref) return Effect.void;
      return write(run, spentId(ref.epoch), { by } satisfies SpentNote).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (isFencedError(error)) return;
            logger.error(
              `[m4trix] could not note what the agents at work in run ${ref.runId} have used. The run ` +
                'goes on in another process, and that is missing in its `usage` and its budgets there:',
              error,
            );
          }),
        ),
        Effect.asVoid,
      );
    });

  return {
    begun,
    once,
    told,
    spent,
    called: (run, handling, toolCallId, n, note) => {
      const what = `a note about a call of a tool of agent "${handling.agentId}"`;
      return Effect.asVoid(
        writeOrFail(run, handling, calledId(handling, toolCallId, n), note, what),
      );
    },
    areKept: (run) => ledger?.durable === true && run.place?.ref() !== undefined,
    handled,
    handledSoon: (run, handling, result) => {
      const note = (): void => {
        untilNoted(run, Effect.runPromise(handled(run, handling, result)));
      };
      // By then it is known what else goes on in the run.
      queueMicrotask(() => {
        if (run.pending === 0 && run.endsWhenQuiet) run.putOff.push(note);
        else note();
      });
    },
  };
}
