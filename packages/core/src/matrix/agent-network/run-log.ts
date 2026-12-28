import { Effect } from 'effect';
import type { EventMeta } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { isTransientEvent, type RunListener, type TrackedRun } from './plane-internals.js';
import { isRunEndEnvelope, type RunOutcome, runEndEnvelope } from './run-lifecycle.js';

/** How many transient events (token deltas, progress) a log holds; durable ones are all kept. */
export const TRANSIENT_EVENTS_HELD = 1_000;

/** The events of one run, for as long as somebody holds its handle or streams it. */
export type RunLog = {
  /**
   * Adds an event of the run, or of one begun in it. The run's own run-end event is the last one,
   * later ones are left out.
   */
  readonly add: (envelope: Envelope) => void;
  /**
   * Reads the log from its first event on, then what is added, up to the run-end event: the run's
   * own events, with `children` those of the runs begun in it too. Every reader has a position of
   * its own: none holds back the run or another reader. `return()` ends a reader at once, also
   * while it waits.
   */
  readonly read: (
    accepts?: (envelope: Envelope) => boolean,
    options?: ReadOptions,
  ) => AsyncIterable<Envelope>;
};

type ReadOptions = {
  readonly children: boolean;
  /** Called when somebody begins to read; what it returns, when they are through (at least once). */
  readonly onReader?: () => () => void;
};

type Entry = { readonly position: number; readonly envelope: Envelope };

/** Events of one kind. Only `held` of them are kept, `dropped` counts those that had to go. */
type Lane = { readonly entries: Entry[]; readonly held: number; dropped: number };

/** Lanes, so that dropping old transient events moves no reader of durable ones. */
const lanes = (): { readonly durable: Lane; readonly transient: Lane } => ({
  durable: { entries: [], held: Number.POSITIVE_INFINITY, dropped: 0 },
  transient: { entries: [], held: TRANSIENT_EVENTS_HELD, dropped: 0 },
});

/** Creates the log of the run `runId`. */
export function createRunLog(runId: string, isTransient: (name: string) => boolean): RunLog {
  const own = lanes();
  const others = lanes();
  /** An event's place among all of them. */
  let position = 0;
  let ended = false;
  /** Readers that wait for the next event. */
  const waiting = new Set<() => void>();

  const add = (envelope: Envelope): void => {
    if (ended) return;
    const isOwn = envelope.meta.runId === runId;
    const { durable, transient } = isOwn ? own : others;
    const lane = isTransient(envelope.name) ? transient : durable;
    lane.entries.push({ position: position++, envelope });
    if (lane.entries.length > lane.held) {
      lane.entries.shift();
      lane.dropped++;
    }
    ended = isOwn && isRunEndEnvelope(envelope);
    const woken = [...waiting];
    waiting.clear();
    for (const wake of woken) wake();
  };

  // No generator: `return()` of one waits until its `next()` has come to an end.
  const read = (
    accepts: (envelope: Envelope) => boolean,
    { children, onReader }: ReadOptions,
  ): AsyncIterator<Envelope, undefined> => {
    const onThrough = onReader?.();
    const readers = [own, ...(children ? [others] : [])]
      .flatMap(({ durable, transient }) => [durable, transient])
      .map((lane) => ({ lane, next: 0 }));
    /** The next event it accepts, if the log has one yet. */
    const take = (): Envelope | undefined => {
      for (;;) {
        let first: { entry: Entry; reader: (typeof readers)[number] } | undefined;
        for (const reader of readers) {
          reader.next = Math.max(reader.next, reader.lane.dropped);
          const entry = reader.lane.entries[reader.next - reader.lane.dropped];
          if (entry && (!first || entry.position < first.entry.position)) first = { entry, reader };
        }
        if (!first) return undefined;
        first.reader.next++;
        if (accepts(first.entry.envelope)) return first.entry.envelope;
      }
    };

    /** Calls of `next()` that have no answer yet. */
    const calls: Array<(result: IteratorResult<Envelope, undefined>) => void> = [];
    let isGivenUp = false;
    const answer = (): void => {
      while (calls.length > 0) {
        const envelope = isGivenUp ? undefined : take();
        if (!envelope && !isGivenUp && !ended) {
          waiting.add(answer);
          return;
        }
        calls.shift()?.(
          envelope ? { done: false, value: envelope } : { done: true, value: undefined },
        );
        if (!envelope) onThrough?.();
      }
    };
    return {
      next: () =>
        new Promise((resolve) => {
          calls.push(resolve);
          answer();
        }),
      return: async () => {
        isGivenUp = true;
        waiting.delete(answer);
        answer();
        onThrough?.();
        return { done: true, value: undefined };
      },
    };
  };

  return {
    add,
    read: (accepts = () => true, options = { children: false }) => ({
      [Symbol.asyncIterator]: () => read(accepts, options),
    }),
  };
}

/**
 * Records `run`, which goes on on `plane`, from now on, up to its run-end event: of its own events and,
 * with `children`, those of the runs begun in it, the ones `accepts` lets in (all without it).
 * `meta` is what its run-end event says of it when the store did not keep that in time. Call `stop`
 * when nobody reads the log any more.
 */
export function recordRun(
  plane: EventPlane,
  run: TrackedRun,
  meta: EventMeta,
  {
    children,
    accepts,
  }: {
    readonly children: boolean;
    readonly accepts?: (...event: Parameters<RunListener>) => boolean;
  },
): { readonly log: RunLog; readonly stop: () => void } {
  const { runId } = meta;
  const log = createRunLog(runId, (name) => isTransientEvent(plane, name));
  const stopListening = run.listen(
    (envelope, channels) => {
      const isItsEnd = envelope.meta.runId === runId && isRunEndEnvelope(envelope);
      if (isItsEnd || !accepts || accepts(envelope, channels)) log.add(envelope);
    },
    { children },
  );
  // Its run-end event is there by then, unless the store took too long to keep it.
  const ending = Effect.runFork(
    Effect.map(run.awaitConcluded, () =>
      log.add(runEndEnvelope(meta, run.outcome() as RunOutcome)),
    ),
  );
  return {
    log,
    stop: () => {
      stopListening();
      ending.interruptUnsafe();
    },
  };
}
