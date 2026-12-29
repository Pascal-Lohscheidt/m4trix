import { isReport } from './child-ended.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import { partsOf, SPENT } from './run-notes.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import type { RunRecord } from './stores/run-ledger.js';

/**
 * How often processes in a row have crashed while they were at work on a tree of runs, and nothing came
 * of it. It may be what they crash of then. The ledger only counts how often they had it, along with
 * all others.
 *
 * So each process that takes the tree over leaves notes at its first run, the one that all others
 * were begun in:
 *
 * - `read`, before it reads what the store has of it;
 * - `carried`, before its agents begin, with how far it had come until then;
 * - `lasted`, when it was at work for a while, and the next one that may be the reason begins.
 *
 * Not when the process before it was stopped and has given the tree back, and all of this is noted
 * already: a run that is handed over with each deploy would have more notes each time.
 */

type Note = { readonly id: string; readonly value: unknown };

/** How far a tree has come. It is as far as before when both numbers are the same. */
export type Progress = {
  /** Events of its agents and notes, those of the runs that are open. */
  readonly stored: number;
  /** Runs that were begun in it and are over. */
  readonly ended: number;
};

const READ = 'read';
const CARRIED = 'carried';
const LASTED = 'lasted';
const idOf = (kind: string, { epoch }: Pick<RunRecord, 'epoch'>): string =>
  JSON.stringify([kind, epoch]);

type ReadNote = Pick<RunRecord, 'crashes'>;
export const readNote = (run: RunRecord): Note => ({
  id: idOf(READ, run),
  value: { crashes: run.crashes } satisfies ReadNote,
});
export const carriedNote = (run: RunRecord, had: Progress): Note => ({
  id: idOf(CARRIED, run),
  value: had,
});
export const lastedNote = (run: RunRecord): Note => ({ id: idOf(LASTED, run), value: {} });

/** Whether the note says nothing of what was done: agents that only ask a model get no further. */
const isNoProgress = (id: string): boolean =>
  [READ, CARRIED, LASTED, SPENT].includes(partsOf(id)[0] as string);

/** What its agents have stored in one run: neither what it began with, nor what came from outside. */
export const storedIn = (
  log: readonly StoredEvent[],
  notes: readonly Note[],
  startId: string,
): number =>
  log.filter((event) => {
    const { name, meta } = event;
    if (meta.eventId === startId || isReport(event)) return false;
    return meta.agentId !== undefined || SAID_OF_THEM.has(name);
  }).length + notes.filter(({ id }) => !isNoProgress(id)).length;

const SAID_OF_THEM: ReadonlySet<string> = new Set([
  RunLifecycleEvent.agentError,
  RunLifecycleEvent.childStarted,
  RunLifecycleEvent.childEnded,
]);

export type Past = {
  /**
   * How many processes in a row have crashed with it while its agents were at work, and it got no
   * further. Those that came no further than to read it are left out.
   */
  readonly inVain: number;
  /** How many in a row have crashed while they read it, since the last one that was done with that. */
  readonly unread: number;
  /** How often it was at work for a while when the next one began. */
  readonly lasted: number;
};

/** One process that had the tree. */
type Holder = {
  readonly epoch: number;
  readonly crashes: number;
  readonly had: Progress | undefined;
  readonly hasLasted: boolean;
};

/**
 * What the notes of its first run say. `now`: how far the tree has come; without it only what is known
 * without reading more.
 */
export function pastOf(run: RunRecord, notes: readonly Note[], now?: Progress): Past {
  const holders = holdersIn(run, notes);
  let [inVain, unread] = [0, 0];
  for (const [i, { epoch, crashes, had, hasLasted }] of holders.entries()) {
    const next = holders[i + 1] ?? run;
    if (!had) {
      // Somebody else may have had it in between, and only claimed it. Unless all of them have crashed,
      // nobody knows whether this one did.
      if (next.crashes - crashes === next.epoch - epoch) unread++;
      continue;
    }
    // It, or one after it that got it from there, and had nothing to add to its notes.
    const hasCrashed = next.crashes > crashes;
    unread = 0;
    const later = holders.slice(i + 1).find((it) => it.had)?.had ?? now;
    if (!later) continue;
    if (later.stored !== had.stored || later.ended !== had.ended) inVain = 0;
    else if (hasCrashed && !hasLasted) inVain++;
  }
  return { inVain, unread, lasted: holders.filter(({ hasLasted }) => hasLasted).length };
}

/** Whether the process before this one has given the run back, and did not crash with it. */
export const isGivenBack = (run: RunRecord, notes: readonly Note[]): boolean =>
  holdersIn(run, notes).slice(-1)[0]?.crashes === run.crashes;

/** Whether no process has crashed with it since it had come as far as it is `now`, and that is noted. */
export function isNoted(run: RunRecord, notes: readonly Note[], now: Progress): boolean {
  const holders = holdersIn(run, notes);
  const first = holders.findIndex(
    ({ had }) => had?.stored === now.stored && had.ended === now.ended,
  );
  return first >= 0 && holders.slice(first).every(({ crashes }) => crashes === run.crashes);
}

/** Those before the one that has it now, in their order. */
function holdersIn(run: RunRecord, notes: readonly Note[]): Holder[] {
  const byId = new Map(notes.map(({ id, value }) => [id, value]));
  // Whoever began it, had nothing of it.
  const holders: Holder[] = [
    { epoch: 1, crashes: 0, had: { stored: 0, ended: 0 }, hasLasted: false },
  ];
  for (let epoch = 2; epoch < run.epoch; epoch++) {
    const read = byId.get(idOf(READ, { epoch })) as ReadNote | undefined;
    if (!read) continue;
    holders.push({
      epoch,
      crashes: read.crashes,
      had: byId.get(idOf(CARRIED, { epoch })) as Progress | undefined,
      hasLasted: byId.has(idOf(LASTED, { epoch })),
    });
  }
  return holders;
}
