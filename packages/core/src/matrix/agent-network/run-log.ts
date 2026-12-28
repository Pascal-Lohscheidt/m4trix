import { Effect } from 'effect';
import type { EventMeta } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { isTransientEvent, runStreams, type TrackedRun } from './plane-internals.js';
import { isRunEndEnvelope, type RunOutcome, runEndEnvelope } from './run-lifecycle.js';
import type { Looking, RunElsewhere } from './runs-elsewhere.js';
import type { StoredEvent } from './stores/agent-network-store.js';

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
  /** The ids of the durable events in it. */
  readonly ids: () => string[];
  /**
   * From now on it is about the run `runId`. With `source` that adds the events from now on, and it
   * looks for them only while a reader waits for one.
   */
  readonly goOnWith: (runId: string, source?: Looking) => void;
  /** No more events will come. */
  readonly end: () => void;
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
  let source: Looking | undefined;
  const lookIfAwaited = (): void => {
    if (waiting.size > 0 && !ended) source?.resume();
    else source?.pause();
  };
  const wakeAll = (): void => {
    const woken = [...waiting];
    waiting.clear();
    for (const wake of woken) wake();
    lookIfAwaited();
  };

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
    wakeAll();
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
          lookIfAwaited();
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
        lookIfAwaited();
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
    ids: () =>
      [own, others].flatMap(({ durable }) =>
        durable.entries.flatMap(({ envelope }) => envelope.meta.eventId ?? []),
      ),
    goOnWith: (nextId, next) => {
      runId = nextId;
      source = next;
      lookIfAwaited();
    },
    end: () => {
      ended = true;
      wakeAll();
    },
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
 * that one, from the event on. When this process loses the run, it goes on with what another one
 * adds to the store, as `fromStore` makes it of that, while somebody reads it.
 */
export function recordRun(
  plane: EventPlane,
  run: TrackedRun,
  meta: EventMeta,
  options: {
    readonly children: boolean;
    readonly accepts?: (event: Envelope, channels: readonly string[] | undefined) => boolean;
    readonly fromStore: (event: StoredEvent) => Envelope | undefined;
  },
): {
  readonly log: RunLog;
  /** The run it is about now. */
  readonly recorded: () => RecordedRun;
  readonly stop: () => void;
} {
  const { children, accepts, fromStore } = options;
  const log = createRunLog(meta.runId, (name) => isTransientEvent(plane, name));
  let recorded: RecordedRun = { plane, run, meta };
  /** The event since which it is about that run, unless it is so from the first one on. */
  let since: string | undefined;
  const stops = new Set<() => void>();

  const add = (envelope: Envelope, channels: readonly string[] | undefined): void => {
    const isItsEnd = envelope.meta.runId === recorded.meta.runId && isRunEndEnvelope(envelope);
    if (isItsEnd || !accepts || accepts(envelope, channels)) log.add(envelope);
  };
  /** Adds the events of a run, from the first one `isOn` is true for. */
  const listenTo = ({ run }: RecordedRun, isOn: (envelope: Envelope) => boolean) => {
    const stopListening = run.listen(
      (envelope, channels) => {
        if (isOn(envelope)) add(envelope, channels);
      },
      { children },
    );
    stops.add(stopListening);
    return () => {
      stops.delete(stopListening);
      stopListening();
    };
  };
  /** Goes on with what `elsewhere` has of the run, for as long as the app is there. */
  const goOnElsewhere = ({ plane, meta }: RecordedRun, elsewhere: RunElsewhere): void => {
    const stopped = Effect.runFork(Effect.map(runStreams(plane).finished, log.end));
    const stopWaiting = (): void => stopped.interruptUnsafe();
    stops.add(stopWaiting);
    const seen = new Set(log.ids());
    log.goOnWith(
      meta.runId,
      elsewhere.look(async (end) => {
        for (const event of await elsewhere.read(seen, { children, since })) {
          if (event.meta.eventId !== undefined) seen.add(event.meta.eventId);
          const envelope = fromStore(event);
          if (envelope) add(envelope, event.channels);
        }
        if (!end) return;
        // The store may not have it.
        log.add(runEndEnvelope(meta, end));
        stopWaiting();
      }),
    );
  };
  /** Its run-end event is there by then, unless the store took too long to keep it. */
  const awaitItsEnd = (ending: RecordedRun): void => {
    const waiting = Effect.runFork(
      Effect.map(ending.run.awaitConcluded, () => {
        // It was no run then, when another one has its event.
        if (recorded !== ending) return;
        const elsewhere = ending.run.elsewhere();
        if (elsewhere) goOnElsewhere(ending, elsewhere);
        else log.add(runEndEnvelope(ending.meta, ending.run.outcome() as RunOutcome));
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
      since = startId;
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
      log.end();
    },
  };
}
