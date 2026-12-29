import { isFoldCheckpointEvent } from '../context/fold-checkpoint.js';
import type { EventMeta } from './agent-network-event.js';
import type { ChannelName } from './channel.js';
import { type LogRead, tick } from './conversation-reads.js';
import type { Envelope } from './envelope.js';
import type { EventPlane } from './event-plane.js';
import { inspectRun, internalsOf, isTransientEvent } from './plane-internals.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import type { RunningRun } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';

/**
 * How many events that were told are held for a reader that has not taken them yet, over all the logs
 * it follows. Of older ones the durable are read from the store, and the transient are gone.
 */
export const EVENTS_HELD = 1_000;

/** An event as it was told, and the plane it was published on. */
type ToldEvent = {
  readonly envelope: Envelope;
  /** Unknown for the word that a run waits, when its reader came after that. */
  readonly channels: readonly ChannelName[] | undefined;
  readonly plane: EventPlane;
  readonly isTransient: boolean;
  /** When it was told (see `tick`). */
  readonly number: number;
};

/** What a reader was told, of all the logs it follows, and has not taken yet. */
export type Held = {
  /** How many events are held. */
  count: number;
  readonly logs: Set<{
    /** When the oldest one it holds was told. */
    readonly oldest: () => number | undefined;
    readonly dropOldest: () => void;
  }>;
};
export const nothingHeld = (): Held => ({ count: 0, logs: new Set() });

/** Lets go of the oldest event of all logs once there are too many. */
function dropOne({ count, logs }: Held): void {
  if (count <= EVENTS_HELD) return;
  let first: { readonly number: number; readonly drop: () => void } | undefined;
  for (const { oldest, dropOldest } of logs) {
    const number = oldest();
    if (number === undefined || (first && first.number < number)) continue;
    first = { number, drop: dropOldest };
  }
  first?.drop();
}

/** An event of a followed log. */
export type FollowedEvent = {
  readonly name: string;
  readonly meta: EventMeta;
  readonly channels: readonly string[] | undefined;
  /** When it was told; 0 for one that was not. */
  readonly number: number;
} & (
  | {
      /** As the store has it. */
      readonly stored: StoredEvent;
      /** As agents got it, unless it was stored before it was followed. */
      readonly told: ToldEvent | undefined;
    }
  /** A transient one, one that could not be stored, or one that did not have to be read. */
  | { readonly stored: undefined; readonly told: ToldEvent }
);

/**
 * One log that is followed: that of a conversation, or that of one run which has another conversation
 * than the one it was begun in. What the store has is given once, in its order. That is why it comes
 * from there: runs may overlap, and are told of their events in another order than the store has
 * them. What is told of a run says when to read, and has the transient events, which come where they
 * were told: after the durable events of their run before them, and before those after them.
 */
export type FollowedLog = {
  /** Listens to a run whose events are in the log, until what it returns is called. */
  readonly hear: (running: RunningRun) => () => void;
  /**
   * Its next event, if it has one yet: the same one until `take`. Reads on when it has to, then
   * `onChange` is called.
   */
  readonly peek: () => FollowedEvent | undefined;
  readonly take: () => void;
  /** All that was stored when it was last read, and all that was told since, was taken. */
  readonly isDrained: () => boolean;
  /** Not everything of before is read yet. */
  readonly isBehind: () => boolean;
  /** Whatever `fromNow` said: what the store has when the log is first read is given, too. */
  readonly fromBeginning: () => void;
  /**
   * The store may have more than was told: it is read again before anything else is given, unless it
   * was read since `asOf` (see `tick`), which is now by default.
   */
  readonly reread: (asOf?: number) => void;
  /** It holds nothing that only it has. */
  readonly holdsNothing: () => boolean;
  readonly close: () => void;
};

/** What is known of a run that is listened to. */
type HeardRun = {
  readonly writing: () => string | undefined;
  /** The event the store had before it was told: when it is, it is not a new one. */
  early: string | undefined;
  /** It was told that the run waits for its conversation, with this event. */
  waitsWith: string | undefined;
  /** That event was given: another process may know that before this one does. */
  isTaken: boolean;
};

export function followLog(input: {
  /**
   * Reads what the store has after the last event it gave. `last` is the last durable one taken.
   * Is called again when it is done.
   */
  readonly readOn: (last: string | undefined) => Promise<LogRead>;
  /** Its events are of one run, so they are told in the order of the store: no need to read them. */
  readonly isOfOneRun: boolean;
  /** Leaves out what the store has when the log is first read, but for what is told since. */
  readonly fromNow: boolean;
  /** Leaves out all up to the event with that id. */
  readonly after?: string | undefined;
  readonly held: Held;
  /** Called for each event told, before anything is made of it. */
  readonly onTold: (envelope: Envelope) => void;
  readonly onChange: () => void;
  readonly onFailure: (error: unknown) => void;
}): FollowedLog {
  const { readOn, isOfOneRun, held, onTold, onChange, onFailure } = input;
  /** Those told and not taken, oldest first. */
  const waiting: ToldEvent[] = [];
  const heard = new Map<string, HeardRun>();
  /** Read, and not taken yet. */
  let page: readonly StoredEvent[] = [];
  let index = 0;
  let isReading = false;
  let isNew = input.fromNow;
  let last = input.after;
  /** All that was stored until then was read; -1: there is more to read. */
  let readUntil = -1;
  /** Until then there may be events that only the store has. */
  let missingUntil = 0;
  /**
   * Events that the store did not take, given as they were told: the newest of them. It may turn out
   * that it has them, also much later, as a write that failed may arrive.
   */
  const given = new Set<string | undefined>();
  let ready: FollowedEvent | undefined;

  const inHeld = {
    oldest: () => waiting[0]?.number,
    dropOldest: () => {
      const [dropped] = letGo(0);
      if (dropped && !dropped.isTransient) missingUntil = Math.max(missingUntil, dropped.number);
    },
  };
  held.logs.add(inHeld);
  /** Takes the event at `place` out of `waiting`. */
  const letGo = (place: number): ToldEvent[] => {
    const gone = waiting.splice(place, 1);
    held.count -= gone.length;
    return gone;
  };

  const isBehind = (): boolean => index < page.length || readUntil < missingUntil;

  const hear: FollowedLog['hear'] = (running) => {
    const { plane, run, meta } = running;
    const known: HeardRun = {
      writing: run.writing,
      early: undefined,
      waitsWith: undefined,
      isTaken: false,
    };
    heard.set(meta.runId, known);
    const hold = (envelope: Envelope, channels?: readonly ChannelName[]): void => {
      if (envelope.name === RunLifecycleEvent.queued) {
        if (known.isTaken) return;
        known.waitsWith = envelope.meta.causationId;
      }
      const number = tick();
      const isTransient = isTransientEvent(plane, envelope.name);
      waiting.push({ envelope, channels, plane, isTransient, number });
      held.count++;
      dropOne(held);
    };
    // Nothing of a run that waits is stored: who comes now is told where it stands.
    const queuedAs = inspectRun(plane, meta.runId)?.queuedAs;
    if (queuedAs) hold(queuedAs);
    const stopListening = run.listen((envelope, channels) => {
      if (envelope === queuedAs) return;
      // The end of a run that nobody in the conversation has heard of.
      if (run.neverBegan() && known.waitsWith === undefined) return;
      onTold(envelope);
      const { eventId } = envelope.meta;
      if (eventId !== undefined && eventId === known.early) {
        known.early = undefined;
        return;
      }
      hold(envelope, channels);
      onChange();
    });
    return () => {
      stopListening();
      heard.delete(meta.runId);
    };
  };

  const read = (): void => {
    if (isReading) return;
    isReading = true;
    const go = ({ events, isAll, asOf }: LogRead): void => {
      isReading = false;
      page = events;
      index = 0;
      readUntil = isAll ? asOf : -1;
      if (isNew) {
        isNew = false;
        const first = events.findIndex(
          ({ meta: { runId, eventId } }) => placeOf(eventId) >= 0 || isBeingWritten(runId, eventId),
        );
        index = first < 0 ? events.length : first;
        last = events[index - 1]?.meta.eventId;
      }
      onChange();
    };
    readOn(last).then(go).catch(onFailure);
  };

  const isBeingWritten = (runId: string, eventId: string | undefined): boolean =>
    eventId !== undefined && heard.get(runId)?.writing() === eventId;

  /** Where the durable event is in `waiting`. */
  const placeOf = (eventId: string | undefined): number =>
    waiting.findIndex(({ envelope }) => envelope.meta.eventId === eventId);

  /** `told` as it is given; it leaves `waiting`. */
  const giveTold = (place: number): FollowedEvent => {
    const [told] = letGo(place) as [ToldEvent];
    const { envelope, channels, number } = told;
    const { name, meta } = envelope;
    return { name, meta, channels, stored: undefined, told, number };
  };

  /** The next event of `page`, or a transient one that was told before it. */
  const giveStored = (stored: StoredEvent): FollowedEvent | undefined => {
    const { name, meta, channels } = stored;
    const { runId, eventId } = meta;
    if (isFoldCheckpointEvent(stored)) {
      index++;
      last = eventId;
      return undefined;
    }
    const place = placeOf(eventId);
    const run = heard.get(runId);
    const isEarly = place < 0 && isBeingWritten(runId, eventId);
    const end = isEarly ? waiting.length : place;
    /** That it waits, which nobody has to know after this, however late it was told. */
    const saysItWaits = ({ envelope: { name, meta } }: ToldEvent): boolean =>
      name === RunLifecycleEvent.queued && meta.causationId === eventId;
    const before = waiting.findIndex(
      (told, at) =>
        saysItWaits(told) || (at < end && told.isTransient && told.envelope.meta.runId === runId),
    );
    if (before >= 0) return giveTold(before);
    index++;
    last = eventId;
    if (isEarly && run) run.early = eventId;
    for (const other of heard.values()) other.isTaken ||= other.waitsWith === eventId;
    if (given.delete(eventId)) return undefined;
    const [told] = place < 0 ? [] : letGo(place);
    const number = told?.number ?? (isEarly ? tick() : 0);
    return { name, meta, channels, stored, told, number };
  };

  const next = (): FollowedEvent | undefined => {
    for (;;) {
      const stored = page[index];
      if (stored) {
        const event = giveStored(stored);
        if (event) return event;
        continue;
      }
      if (page.length > 0) {
        page = [];
        index = 0;
      }
      if (isBehind()) {
        read();
        return undefined;
      }
      const [first] = waiting;
      if (!first) return undefined;
      if (first.isTransient) return giveTold(0);
      const { envelope, plane } = first;
      const { eventId } = envelope.meta;
      if (!internalsOf(plane).isKept(envelope)) {
        given.add(eventId);
        const [oldest] = given;
        if (given.size > EVENTS_HELD) given.delete(oldest);
        return giveTold(0);
      }
      if (isOfOneRun) {
        last = eventId;
        return giveTold(0);
      }
      if (first.number > readUntil) {
        read();
        return undefined;
      }
      // The store had it before the position (or it was deleted since): it is told late.
      letGo(0);
    }
  };

  return {
    hear,
    peek: () => {
      ready ??= next();
      return ready;
    },
    take: () => {
      ready = undefined;
    },
    isDrained: () => ready === undefined && !isBehind() && waiting.length === 0,
    isBehind,
    fromBeginning: () => {
      isNew = false;
    },
    reread: (asOf = tick()) => {
      missingUntil = Math.max(missingUntil, asOf);
    },
    holdsNothing: () => ready === undefined && waiting.length === 0,
    close: () => {
      held.logs.delete(inHeld);
      held.count -= waiting.length;
      waiting.length = 0;
    },
  };
}
