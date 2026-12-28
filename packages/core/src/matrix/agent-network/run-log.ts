import type { Envelope } from './envelope.js';
import { isRunEndEnvelope } from './run-lifecycle.js';

/** How many transient events (token deltas, progress) a log holds; durable ones are all kept. */
export const TRANSIENT_EVENTS_HELD = 1_000;

/** The events of one run, for as long as somebody holds its handle (see `RunHandle.events`). */
export type RunLog = {
  /** Adds an event; the run-end event is the last one, later ones are left out. */
  readonly add: (envelope: Envelope) => void;
  /**
   * Reads the log from its first event on, then what is added, up to the run-end event. Every
   * reader has a position of its own: none holds back the run or another reader.
   */
  readonly read: (accepts: (envelope: Envelope) => boolean) => AsyncIterable<Envelope>;
};

type Entry = { readonly position: number; readonly envelope: Envelope };

export function createRunLog(isTransient: (name: string) => boolean): RunLog {
  // Two lists, so that dropping old transient events moves no reader of durable ones; `position`
  // is an event's place among both.
  const durable: Entry[] = [];
  const transient: Entry[] = [];
  let droppedTransient = 0;
  let position = 0;
  let ended = false;
  const waiting = new Set<() => void>();

  const add = (envelope: Envelope): void => {
    if (ended) return;
    const entry = { position: position++, envelope };
    if (isTransient(envelope.name)) {
      transient.push(entry);
      if (transient.length > TRANSIENT_EVENTS_HELD) {
        transient.shift();
        droppedTransient++;
      }
    } else {
      durable.push(entry);
    }
    ended = isRunEndEnvelope(envelope);
    for (const wake of waiting) wake();
    waiting.clear();
  };

  async function* read(accepts: (envelope: Envelope) => boolean): AsyncGenerator<Envelope> {
    let nextDurable = 0;
    let nextTransient = 0;
    for (;;) {
      nextTransient = Math.max(nextTransient, droppedTransient);
      const durableEntry = durable[nextDurable];
      const transientEntry = transient[nextTransient - droppedTransient];
      const fromTransient =
        transientEntry !== undefined &&
        (durableEntry === undefined || transientEntry.position < durableEntry.position);
      const entry = fromTransient ? transientEntry : durableEntry;
      if (entry) {
        if (fromTransient) nextTransient++;
        else nextDurable++;
        if (accepts(entry.envelope)) yield entry.envelope;
      } else if (ended) {
        return;
      } else {
        await new Promise<void>((resolve) => waiting.add(resolve));
      }
    }
  }

  return {
    add,
    read: (accepts) => ({ [Symbol.asyncIterator]: () => read(accepts) }),
  };
}
