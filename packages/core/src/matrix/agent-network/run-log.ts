import type { Envelope } from './envelope.js';
import { isRunEndEnvelope } from './run-lifecycle.js';

/** How many transient events (token deltas, progress) a log holds; durable ones are all kept. */
export const TRANSIENT_EVENTS_HELD = 1_000;

/** The events of one run, for as long as somebody holds its handle (see `RunHandle.events`). */
export type RunLog = {
  /**
   * Adds an event of the run, or of one begun in it. The run's own run-end event is the last one,
   * later ones are left out.
   */
  readonly add: (envelope: Envelope) => void;
  /**
   * Reads the log from its first event on, then what is added, up to the run-end event: the run's
   * own events, with `children` those of the runs begun in it too. Every reader has a position of
   * its own: none holds back the run or another reader.
   */
  readonly read: (
    accepts: (envelope: Envelope) => boolean,
    options?: { readonly children: boolean },
  ) => AsyncIterable<Envelope>;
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
    for (const wake of waiting) wake();
    waiting.clear();
  };

  async function* read(
    accepts: (envelope: Envelope) => boolean,
    children: boolean,
  ): AsyncGenerator<Envelope> {
    const readers = [own, ...(children ? [others] : [])]
      .flatMap(({ durable, transient }) => [durable, transient])
      .map((lane) => ({ lane, next: 0 }));
    for (;;) {
      let first: { entry: Entry; reader: (typeof readers)[number] } | undefined;
      for (const reader of readers) {
        reader.next = Math.max(reader.next, reader.lane.dropped);
        const entry = reader.lane.entries[reader.next - reader.lane.dropped];
        if (entry && (!first || entry.position < first.entry.position)) first = { entry, reader };
      }
      if (first) {
        first.reader.next++;
        if (accepts(first.entry.envelope)) yield first.entry.envelope;
      } else if (ended) {
        return;
      } else {
        await new Promise<void>((resolve) => waiting.add(resolve));
      }
    }
  }

  return {
    add,
    read: (accepts, options) => ({
      [Symbol.asyncIterator]: () => read(accepts, options?.children ?? false),
    }),
  };
}
