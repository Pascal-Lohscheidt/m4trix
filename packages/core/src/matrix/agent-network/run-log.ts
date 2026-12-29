import { Effect } from 'effect';
import type { EventMeta } from './agent-network-event.js';
import type { Envelope, RunMeta } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import type { Following } from './follow-run.js';
import { isTransientEvent, runStreams, type TrackedRun } from './plane-internals.js';
import { isRunEndEnvelope, type RunOutcome, runEndEnvelope } from './run-lifecycle.js';
import type { Conversation } from './run-registry.js';
import type { RunElsewhere } from './runs-elsewhere.js';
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
  readonly read: ReadLog;
  /** What reads it from the event with that id on, which is not in it yet. */
  readonly from: (eventId: string) => ReadLog;
  /** The ids of the durable events in it. */
  readonly ids: () => string[];
  /**
   * From now on it is about the run `runId`. With `source` that adds the events from now on, and it
   * looks for them only while a reader waits for one.
   */
  readonly goOnWith: (runId: string, source?: LogSource) => void;
  /** No more events are added to it: whoever has read it goes on with `rest`. */
  readonly goOnIn: (rest: ReadLog) => void;
  /** No more events will come. */
  readonly end: () => void;
};

type ReadLog = (
  accepts?: (envelope: Envelope) => boolean,
  options?: ReadOptions,
) => AsyncIterable<Envelope>;

/** What adds events to a log, but only between `resume()` and `pause()`. */
type LogSource = Pick<Following, 'resume' | 'pause'>;

type ReadOptions = {
  readonly children: boolean;
  /** Called when somebody begins to read; what it returns, when they are through (at least once). */
  readonly onReader?: () => () => void;
};

type Entry = { readonly position: number; readonly envelope: Envelope };

/** Events of one kind. Only `held` of them are kept, `dropped` counts those that had to go. */
type Lane = { readonly entries: Entry[]; readonly held: number; dropped: number };

/** Where a reader begins: how many events each lane has had until there, once that is known. */
type Start = { before: readonly number[] | undefined };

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
  /** Those of the run itself come first. */
  const all = [own, others].flatMap(({ durable, transient }) => [durable, transient]);
  /** An event's place among all of them. */
  let position = 0;
  let ended = false;
  /** By the event that somebody is to read from, until that is there. */
  const starts = new Map<string, Start>();
  /** What comes after all that is in it. */
  let rest: ReadLog | undefined;
  /** Readers that wait for the next event. */
  const waiting = new Set<() => void>();
  let source: LogSource | undefined;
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

  /** Whoever is to read from one of these events on begins with the next one. */
  const beginHere = (eventIds: Iterable<string>): void => {
    const before = all.map(({ entries, dropped }) => dropped + entries.length);
    for (const id of eventIds) {
      const start = starts.get(id);
      if (start) start.before = before;
      starts.delete(id);
    }
  };

  const add = (envelope: Envelope): void => {
    if (ended || rest) return;
    const { runId: ofRun, eventId } = envelope.meta;
    const isOwn = ofRun === runId;
    const isEnd = isOwn && isRunEndEnvelope(envelope);
    // An event that has not come by the end never will.
    if (isEnd) beginHere(starts.keys());
    else if (eventId !== undefined && starts.has(eventId)) beginHere([eventId]);
    const { durable, transient } = isOwn ? own : others;
    const lane = isTransient(envelope.name) ? transient : durable;
    lane.entries.push({ position: position++, envelope });
    if (lane.entries.length > lane.held) {
      lane.entries.shift();
      lane.dropped++;
    }
    ended = isEnd;
    wakeAll();
  };

  // No generator: `return()` of one waits until its `next()` has come to an end.
  const read = (
    start: Start,
    accepts: (envelope: Envelope) => boolean,
    options: ReadOptions,
  ): AsyncIterator<Envelope, undefined> => {
    const { children, onReader } = options;
    const onThrough = onReader?.();
    type Reader = { readonly lane: Lane; next: number };
    let readers: Reader[] | undefined;
    /** The next event it accepts, if the log has one yet. */
    const take = (): Envelope | undefined => {
      const { before } = start;
      if (!before) return undefined;
      readers ??= all
        .slice(0, children ? undefined : 2)
        .map((lane, index) => ({ lane, next: before[index] ?? 0 }));
      for (;;) {
        let first: { entry: Entry; reader: Reader } | undefined;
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

    type Result = IteratorResult<Envelope, undefined>;
    /** Calls of `next()` that have no answer yet. */
    const calls: Array<(result: Result | Promise<Result>) => void> = [];
    let isGivenUp = false;
    /** Reads what comes after this log. */
    let after: AsyncIterator<Envelope, undefined> | undefined;
    const answer = (): void => {
      while (calls.length > 0) {
        const envelope = isGivenUp ? undefined : take();
        if (!envelope && !isGivenUp && rest) {
          if (!after) {
            after = rest(accepts, options)[Symbol.asyncIterator]();
            // It has a reader there now.
            onThrough?.();
          }
          calls.shift()?.(after.next());
          continue;
        }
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
        await after?.return?.();
        return { done: true, value: undefined };
      },
    };
  };
  const readFrom =
    (start: Start): ReadLog =>
    (accepts = () => true, options = { children: false }) => ({
      [Symbol.asyncIterator]: () => read(start, accepts, options),
    });

  return {
    add,
    read: readFrom({ before: [] }),
    from: (eventId) => {
      const start = starts.get(eventId) ?? { before: undefined };
      starts.set(eventId, start);
      return readFrom(start);
    },
    ids: () =>
      [own, others].flatMap(({ durable }) =>
        durable.entries.flatMap(({ envelope }) => envelope.meta.eventId ?? []),
      ),
    goOnWith: (nextId, next) => {
      runId = nextId;
      source = next;
      lookIfAwaited();
    },
    goOnIn: (next) => {
      rest = next;
      wakeAll();
    },
    end: () => {
      ended = true;
      wakeAll();
    },
  };
}

/** What of a run is recorded. */
export type RecordOptions = {
  readonly children: boolean;
  readonly accepts?: (event: Envelope, channels: readonly string[] | undefined) => boolean;
  readonly fromStore: (event: StoredEvent) => Envelope | undefined;
  /** Called when it goes on in another process; what that returns, when it does not any more. */
  readonly onElsewhere?: ((run: RunMeta & Conversation) => () => void) | undefined;
  /** The ids of stored events that are left out: who records the run has them. */
  readonly seen?: ReadonlySet<string> | undefined;
};

/**
 * A run whose events are recorded: the plane it is on, or that of who records it, if that has one, and
 * what its run-end event says of it.
 */
type RecordedRun = { readonly plane: EventPlane | undefined; readonly meta: EventMeta };

export type Recording = {
  readonly log: RunLog;
  /** The run it is about now. */
  readonly recorded: () => RecordedRun;
  readonly stop: () => void;
};

/**
 * What makes the log of a run: of what happens here, and of what the store has of it. It is told where
 * the run is, and finds out itself when it comes to another process, or here.
 */
function createRecorder(
  first: RecordedRun,
  { children, accepts, fromStore, onElsewhere, seen: before }: RecordOptions,
  /** The event since which it is about that run, unless it is so from the first one on. */
  since?: string,
) {
  let recorded = first;
  const log = createRunLog(first.meta.runId, (name) =>
    // All that comes from the store is durable.
    recorded.plane ? isTransientEvent(recorded.plane, name) : false,
  );
  /** The ids of those events that the store need not give (again). */
  const seen = new Set(before);
  /** What has happened meanwhile, until the log has what was before. */
  let meanwhile: Array<() => void> | undefined;
  const stops = new Set<() => void>();
  let stopWaiting = (): void => {};

  const add = (envelope: Envelope, channels: readonly string[] | undefined): void => {
    const isItsEnd = envelope.meta.runId === recorded.meta.runId && isRunEndEnvelope(envelope);
    if (isItsEnd || !accepts || accepts(envelope, channels)) log.add(envelope);
  };
  const addStored = (event: StoredEvent): void => {
    const envelope = fromStore(event);
    if (envelope) add(envelope, event.channels);
  };
  const inTurn = (step: () => void): void => {
    if (meanwhile) meanwhile.push(step);
    else step();
  };
  /** Adds what the store has by now, before all that happens from here on. */
  const addBefore = (following: Following): void => {
    const steps: Array<() => void> = [];
    meanwhile = steps;
    stops.add(following.stop);
    void following.finish().then(() => {
      meanwhile = undefined;
      for (const step of steps) step();
    });
  };

  /** Adds the events of a run, from the first one `isOn` is true for. */
  const listenTo = (run: TrackedRun, isOn: (envelope: Envelope) => boolean) => {
    const stopListening = run.listen(
      (envelope, channels) => {
        if (!isOn(envelope)) return;
        // That it is over says nothing when it goes on as the one of another process.
        const isItsEnd = envelope.meta.runId === first.meta.runId && isRunEndEnvelope(envelope);
        if (isItsEnd && run.isDuplicate()) return;
        inTurn(() => {
          if (!seen.has(envelope.meta.eventId as string)) add(envelope, channels);
        });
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
  const awaitItsEnd = (run: TrackedRun): void => {
    const ending = recorded;
    const waiting = Effect.runFork(
      Effect.map(run.awaitConcluded, () =>
        inTurn(() => {
          // It was no run then, when another one has its event.
          if (recorded !== ending) return;
          const elsewhere = run.elsewhere();
          if (elsewhere) goOnElsewhere(elsewhere, run.isHandedOver());
          else log.add(runEndEnvelope(ending.meta, run.outcome() as RunOutcome));
        }),
      ),
    );
    stops.add(() => waiting.interruptUnsafe());
  };

  /**
   * Goes on with what `elsewhere` has of the run, for as long as the app is there. A run that the app
   * has handed over only until others can have it.
   */
  const goOnElsewhere = (elsewhere: RunElsewhere, isHandedOver = false): void => {
    const { plane } = recorded;
    const meta = { ...recorded.meta, ...elsewhere.meta };
    recorded = { plane, meta };
    // It may come here and go again.
    since ??= elsewhere.takenId;
    const leave = onElsewhere?.(meta);
    const end = (): void => {
      leave?.();
      log.end();
    };
    const streams = plane && runStreams(plane);
    const over = isHandedOver ? streams?.left(meta.runId) : streams?.finished;
    const stopped = over && Effect.runFork(Effect.map(over, end));
    const leaveIt = (): void => {
      stopped?.interruptUnsafe();
      leave?.();
    };
    for (const id of log.ids()) seen.add(id);
    const following = elsewhere.follow({
      children,
      ...(since !== undefined && { since }),
      seen,
      onEvent: addStored,
      onEnd: (end) => {
        // The store may not have it.
        log.add(runEndEnvelope(meta, end));
        stopWaiting();
      },
      onHere: ({ plane, run }) => {
        leaveIt();
        recorded = { plane, meta };
        log.goOnWith(meta.runId);
        addBefore(following);
        listenTo(run, () => true);
        awaitItsEnd(run);
      },
    });
    stopWaiting = () => {
      leaveIt();
      following.stop();
    };
    log.goOnWith(meta.runId, following);
  };

  return {
    log,
    add,
    addStored,
    addBefore,
    seen,
    recorded: () => recorded,
    listenTo,
    awaitItsEnd,
    goOnElsewhere,
    /** From now on it is about the run `next`, from the event `startId` on. */
    goOnIn: (next: RecordedRun, startId: string): void => {
      recorded = next;
      since = startId;
      log.goOnWith(next.meta.runId);
    },
    /** From now on it is about the run `next`, of which `rest` has all from there on. */
    goOnReading: (next: RecordedRun, rest: ReadLog): void => {
      recorded = next;
      log.goOnIn(rest);
    },
    stop: (): void => {
      for (const stop of stops) stop();
      stops.clear();
      stopWaiting();
      log.end();
    },
  };
}

/** The logs that are shared (see `recordRun`), by their run. */
const sharedLogs = new WeakMap<TrackedRun, RunLog>();

/**
 * Records `run`, which goes on on `plane`, from now on, up to its run-end event: of its own events and,
 * with `children`, those of the runs begun in it, the ones `accepts` lets in (all without it).
 * `meta` is what its run-end event says of it when the store did not keep that in time. Call `stop`
 * when nobody reads the log any more.
 *
 * With `before` the run began earlier: what that has of it comes first, and `queuedAs`, what was said
 * last of its turn if it still waits.
 *
 * When another run takes the event that this one was to begin with (see `Steerer`), it goes on with
 * that one, from the event on. When this process loses the run, it goes on with what another one
 * adds to the store, as `fromStore` makes it of that, while somebody reads it.
 *
 * With `isShared` those that have gone on in the same run read one log of it: one run may take
 * thousands of events, and each of them would have a copy of all that comes after it. All that are
 * shared need the same options, and nobody may stop them.
 */
export function recordRun(
  plane: EventPlane,
  run: TrackedRun,
  meta: EventMeta,
  {
    before,
    isShared = false,
    ...options
  }: RecordOptions & {
    readonly before?: {
      readonly stored: RunElsewhere | undefined;
      readonly queuedAs: Envelope | undefined;
    };
    readonly isShared?: boolean;
  },
): Recording {
  const recorder = createRecorder({ plane, meta }, options, before?.stored?.takenId);
  const { log, seen, recorded, listenTo, awaitItsEnd } = recorder;
  listenTo(run, () => true);
  // Before anything that is stored: while it waits, nothing of it is.
  if (before?.queuedAs) recorder.add(before.queuedAs, undefined);
  if (before?.stored) {
    const { children } = options;
    recorder.addBefore(
      before.stored.follow({ children, seen, onEvent: recorder.addStored, onEnd: () => {} }),
    );
  }
  awaitItsEnd(run);
  if (isShared) sharedLogs.set(run, log);
  run.steerer?.onMove(({ plane, run: taker, meta: takerMeta, principalId, parent }) => {
    const startId = run.steerer?.event.meta.eventId as string;
    const taking: RecordedRun = {
      plane,
      meta: {
        ...takerMeta,
        ...(principalId !== undefined && { principalId }),
        ...(parent && { parentRunId: parent.runId }),
      },
    };
    const rest = isShared ? sharedLogs.get(taker)?.from(startId) : undefined;
    if (rest) {
      return (isStored) => {
        if (isStored && !run.elsewhere()) recorder.goOnReading(taking, rest);
      };
    }
    let isOn = false;
    /** Not when the ledger was faster to say who has the event: it goes on with that run already. */
    const goOn = (): boolean => {
      if (!isOn && !run.elsewhere()) {
        isOn = true;
        recorder.goOnIn(taking, startId);
      }
      return isOn;
    };
    const leave = listenTo(taker, ({ meta }) => (meta.eventId === startId ? goOn() : isOn));
    return (isStored) => {
      if (!isStored || !goOn()) return leave();
      awaitItsEnd(taker);
      if (isShared) sharedLogs.set(taker, log);
    };
  });
  return {
    log,
    recorded: () => {
      const now = recorded();
      // As soon as that is known, not only once it goes on with what the store has.
      return { ...now, meta: { ...now.meta, ...run.elsewhere()?.meta } };
    },
    stop: recorder.stop,
  };
}

/** Records a run that is not in this process, from its first event on, while somebody reads that. */
export function recordElsewhere(
  plane: EventPlane | undefined,
  elsewhere: RunElsewhere,
  meta: EventMeta,
  options: RecordOptions,
): Recording {
  const { log, recorded, goOnElsewhere, stop } = createRecorder({ plane, meta }, options);
  goOnElsewhere(elsewhere);
  return { log, recorded, stop };
}
