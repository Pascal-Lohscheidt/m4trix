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
  /** From now on it is about the run `runId`, in which that goes on what this one was to begin with. */
  readonly goOnWith: (runId: string) => void;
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
export function createRunLog(ofRun: string, isTransient: (name: string) => boolean): RunLog {
  let runId = ofRun;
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
    goOnWith: (next) => {
      runId = next;
    },
    read: (accepts = () => true, options = { children: false }) => ({
      [Symbol.asyncIterator]: () => read(accepts, options),
    }),
  };
}

/** A run whose events are recorded, the plane it is on, and what its run-end event says of it. */
export type RecordedRun = {
  readonly plane: EventPlane;
  readonly run: TrackedRun;
  readonly meta: EventMeta;
};

/**
 * Records `run`, which goes on on `plane`, from now on, up to its run-end event: of its own events and,
 * with `children`, those of the runs begun in it, the ones `accepts` lets in (all without it).
 * `meta` is what its run-end event says of it when the store did not keep that in time. Call `stop`
 * when nobody reads the log any more.
 *
 * When another run takes the event that this one was to begin with (see `Steerer`), it goes on with
 * that one, from the event on.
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
): {
  readonly log: RunLog;
  /** The run it is about now. */
  readonly recorded: () => RecordedRun;
  readonly stop: () => void;
} {
  const log = createRunLog(meta.runId, (name) => isTransientEvent(plane, name));
  let recorded: RecordedRun = { plane, run, meta };
  const stops = new Set<() => void>();

  /** Adds the events of a run, from the first one `isOn` is true for. */
  const listenTo = ({ run, meta }: RecordedRun, isOn: (envelope: Envelope) => boolean) => {
    const stopListening = run.listen(
      (envelope, channels) => {
        if (!isOn(envelope)) return;
        const isItsEnd = envelope.meta.runId === meta.runId && isRunEndEnvelope(envelope);
        if (isItsEnd || !accepts || accepts(envelope, channels)) log.add(envelope);
      },
      { children },
    );
    stops.add(stopListening);
    return () => {
      stops.delete(stopListening);
      stopListening();
    };
  };
  /** Its run-end event is there by then, unless the store took too long to keep it. */
  const awaitItsEnd = (ending: RecordedRun): void => {
    const waiting = Effect.runFork(
      Effect.map(ending.run.awaitConcluded, () => {
        // It was no run then, when another one has its event.
        if (recorded !== ending) return;
        log.add(runEndEnvelope(ending.meta, ending.run.outcome() as RunOutcome));
      }),
    );
    stops.add(() => waiting.interruptUnsafe());
  };

  listenTo(recorded, () => true);
  awaitItsEnd(recorded);
  run.steerer?.onMove(({ plane, run: taker, meta: takerMeta, principalId, parent }) => {
    const startId = run.steerer?.event.meta.eventId;
    let isOn = false;
    const taking: RecordedRun = {
      plane,
      run: taker,
      meta: {
        ...takerMeta,
        ...(principalId !== undefined && { principalId }),
        ...(parent && { parentRunId: parent.runId }),
      },
    };
    const goOn = (): void => {
      isOn = true;
      recorded = taking;
      log.goOnWith(taking.meta.runId);
    };
    const leave = listenTo(taking, (envelope) => {
      if (envelope.meta.eventId === startId) goOn();
      return isOn;
    });
    return (isStored) => {
      if (!isStored) return leave();
      goOn();
      awaitItsEnd(taking);
    };
  });
  return {
    log,
    recorded: () => recorded,
    stop: () => {
      for (const stop of stops) stop();
      stops.clear();
    },
  };
}
