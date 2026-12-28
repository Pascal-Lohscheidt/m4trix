import { Effect } from 'effect';
import type { Envelope, RunMeta } from './envelope.js';
import { storeKeyOf } from './history.js';
import { ConversationBusyError, RunIdInUseError } from './run-errors.js';
import type { RunInTree } from './run-records.js';
import type { RunningRun, RunRegistry } from './run-registry.js';
import type { AgentNetworkStoreKey, StoredEvent } from './stores/agent-network-store.js';
import type { ProcessRunLedger } from './stores/process-run-ledger.js';
import type { OpenRunResult, RunRef, RunSlot } from './stores/run-ledger.js';
import type { BusyPolicy } from './when-busy.js';

/** How many runs may wait in one conversation. */
export const MAX_WAITING = 100;

/** How long the ledger believes in this process without a sign of life. One in memory never asks. */
const LEASE_MS = 30_000;

/** A run that is to begin, and what its place has to know of it. */
export type PlaceRequest = {
  readonly meta: RunMeta;
  readonly principalId: string | undefined;
  /** The event it starts with. */
  readonly event: Envelope;
  readonly policy: BusyPolicy;
  /** Its conversation was made for it, so nobody else is there. */
  readonly isAlone: boolean;
  /** Its id was chosen by who starts it, so another run may have it. */
  readonly isIdGiven: boolean;
  /** The run it is begun in. */
  readonly parent: RunInTree | undefined;
  /** Whether it has ended, begun or not. */
  readonly isOver: () => boolean;
  /** Resolves once it has. */
  readonly ended: () => Promise<unknown>;
  /** Told when it has to wait, and then whenever its position (from 1) changes. */
  readonly onWaiting: (position: number) => void;
};

/**
 * The place of a run in its conversation: it is asked for before the run begins, and given back when
 * its end is stored.
 */
export type RunPlace = {
  readonly slot: RunSlot;
  readonly policy: BusyPolicy;
  /** How the ledger knows the run, while it has the place. */
  readonly ref: () => RunRef | undefined;
  /** Whether it ever had the place; `undefined` while the ledger has not answered. */
  readonly hasBegun: () => boolean | undefined;
  /** It had to wait, and still does. */
  readonly isWaiting: () => boolean;
  /** When it was told first that it has to wait, in epoch milliseconds. */
  readonly waitingSince: () => number | undefined;
  /**
   * Resolves with `true` once the run has its place, after waiting for it if need be; with `false`
   * when the run was over before. `ask` calls `open`, however often it takes to get an answer.
   * Rejects with `ConversationBusyError` or `RunIdInUseError` when it gets none, and with what `ask`
   * rejects with.
   */
  readonly take: (ask: () => Promise<OpenRunResult>) => Promise<boolean>;
  /** Asks the ledger once, which stores `start` when it opens the run, unless told not to. */
  readonly open: (
    start: StoredEvent,
    options?: { readonly isStored: boolean },
  ) => Promise<OpenRunResult>;
  /**
   * Gives the place back, and has the ledger store `end`, the run-end event, with that. Rejects when
   * the ledger does. Whoever is next in line has its turn once `passOn` is called.
   */
  readonly close: (end: StoredEvent) => Promise<void>;
  readonly passOn: () => void;
  /**
   * Gives the place back without an event, whether the run has it or waits for it: when its end could
   * not be stored, or nobody is left to end it.
   */
  readonly abandon: () => Promise<void>;
};

/**
 * Who is in which conversation of a network, and who waits there, on all of its planes. Every run
 * has a place, whoever begins it.
 *
 * Which runs are open is the ledger's to know. This keeps those that wait, one line for each
 * conversation, in the order they came: only the first in line asks the ledger for the place, and it
 * asks again when a run of the conversation is over. So what comes next is decided in one place
 * (`goOnWith`).
 */
export type RunPlaces = {
  /** A place for a run that is to begin. From here on it has its turn, before all that come later. */
  readonly claim: (request: PlaceRequest) => RunPlace;
  /** The events with which the runs would begin that wait in the conversation, in their order. */
  readonly waitingIn: (key: AgentNetworkStoreKey) => readonly Envelope[];
  /** For tests: how many runs are open, and how many are in line. */
  readonly inspect: () => Promise<{ readonly open: number; readonly inLine: number }>;
};

/** What a place holds on to. Not the event: ended runs are remembered with their places. */
type Place = RunPlace & {
  readonly key: AgentNetworkStoreKey;
  readonly request: Omit<PlaceRequest, 'event'>;
};

/** A run in line for its conversation. */
type Entry = {
  readonly place: Place;
  readonly event: Envelope;
  /** When it was told that it waits. Until then it may still be refused. */
  since: number | undefined;
  position: number | undefined;
  /** Has it look again whether it is its turn. */
  wake: () => void;
};

/** Those in line for one conversation. The first one may have its place already, but not know it. */
type Line = { readonly id: string; readonly entries: Entry[] };

const isFenced = (error: unknown): boolean =>
  (error as { readonly _tag?: unknown } | null)?._tag === 'RunFencedError';

const idOf = (key: AgentNetworkStoreKey): string => JSON.stringify([key.namespace, key.contextId]);

/** The places of a network, whose runs `ledger` has open and `registry` finds. */
export function createRunPlaces(ledger: ProcessRunLedger, registry: RunRegistry): RunPlaces {
  /** This process, for the ledger. */
  const owner = crypto.randomUUID();
  const lines = new Map<string, Line>();
  const entries = new WeakMap<RunPlace, Entry>();

  /* ─── Who else is there ─── */

  /** The runs going on here that are, or want to be, in the conversation of `place`. */
  const othersIn = ({ request }: Place): RunningRun[] =>
    [...registry.all()].filter(
      ({ meta, principalId, place }) =>
        meta.contextId === request.meta.contextId &&
        principalId === request.principalId &&
        meta.runId !== request.meta.runId &&
        place !== undefined &&
        place.slot !== 'none',
    );

  /** Those of them that have a place there. */
  const holdersIn = (place: Place): RunningRun[] =>
    othersIn(place).filter((other) => other.place?.ref() !== undefined);

  /** The line `entry` is in; `undefined` once it has left, or was interrupted. */
  const lineWith = (entry: Entry): Line | undefined => {
    const line = lines.get(idOf(entry.place.key));
    return line?.entries.includes(entry) ? line : undefined;
  };

  /** Those in line before `entry`. */
  const aheadOf = (entry: Entry): Entry[] => {
    const inLine = lineWith(entry)?.entries ?? [];
    return inLine.slice(0, inLine.indexOf(entry));
  };

  /**
   * True when the run would wait for ever: for one that waits, over however many steps, for a run
   * that it is begun in. A run waits for those begun in it, and one in line for all that are before
   * it.
   */
  const waitsForItself = (entry: Entry): boolean => {
    const above = new Set<string>();
    for (let run = entry.place.request.parent; run; run = run.run.parent) above.add(run.meta.runId);
    if (above.size === 0) return false;

    const running = new Map<string, RunningRun>();
    const begunIn = new Map<string, RunningRun[]>();
    for (const run of registry.all()) {
      running.set(run.meta.runId, run);
      if (!run.parent) continue;
      const { runId } = run.parent;
      begunIn.set(runId, [...(begunIn.get(runId) ?? []), run]);
    }
    const inTheWayOf = (waiting: Entry): RunningRun[] => [
      ...holdersIn(waiting.place),
      ...aheadOf(waiting).flatMap(({ place }) => running.get(place.request.meta.runId) ?? []),
    ];
    const seen = new Set<string>();
    const next = inTheWayOf(entry);
    for (let run = next.pop(); run; run = next.pop()) {
      const { runId } = run.meta;
      if (above.has(runId)) return true;
      if (seen.has(runId) || run.run.outcome()) continue;
      seen.add(runId);
      next.push(...(begunIn.get(runId) ?? []));
      const waiting = run.place && entries.get(run.place);
      if (waiting) next.push(...inTheWayOf(waiting));
    }
    return false;
  };

  /* ─── The lines ─── */

  const lineUp = (place: Place, event: Envelope): Entry => {
    const entry: Entry = { place, event, since: undefined, position: undefined, wake: () => {} };
    entries.set(place, entry);
    const id = idOf(place.key);
    const line = lines.get(id) ?? { id, entries: [] };
    lines.set(id, line);
    line.entries.push(entry);
    return entry;
  };

  /** Tells those that wait in the line where they stand, if that is news to them. */
  const tellPositions = (line: Line): void => {
    // Those that are over are about to leave it.
    const inLine = line.entries.filter(({ place }) => !place.request.isOver());
    const [first] = inLine;
    if (!first) return;
    // The first one is about to begin, unless something is in its way.
    const offset = first.since !== undefined || holdersIn(first.place).length > 0 ? 1 : 0;
    inLine.forEach((entry, index) => {
      const position = index + offset;
      if (entry.since === undefined || entry.position === position) return;
      entry.position = position;
      entry.place.request.onWaiting(position);
    });
  };

  /** What comes next in a conversation, when anything has changed there: whoever came first. */
  const goOnWith = (key: AgentNetworkStoreKey): void => {
    lines.get(idOf(key))?.entries[0]?.wake();
  };

  const leave = (entry: Entry): void => {
    entries.delete(entry.place);
    const line = lineWith(entry);
    if (!line) return;
    line.entries.splice(line.entries.indexOf(entry), 1);
    if (line.entries.length === 0) lines.delete(line.id);
    goOnWith(entry.place.key);
    tellPositions(line);
  };

  const startWaiting = (entry: Entry): void => {
    const line = lineWith(entry);
    if (!line) return;
    entry.since ??= Date.now();
    tellPositions(line);
  };

  /** Refuses a run that has to wait and must not. `runId` is the one that is in its way. */
  const assertMayWait = (entry: Entry, runId: string | undefined): void => {
    const { meta, policy } = entry.place.request;
    const ahead = aheadOf(entry);
    const refuse = (why?: string): never => {
      const first = ahead[0]?.place.request.meta.runId;
      const inTheWay = runId ?? holdersIn(entry.place)[0]?.meta.runId ?? first;
      throw new ConversationBusyError(meta.contextId, inTheWay as string, why);
    };
    if (policy === 'reject') refuse();
    if (waitsForItself(entry)) {
      refuse('that waits for a run this one is begun in, so neither would ever end');
    }
    const waiting = ahead.filter(({ since }) => since !== undefined);
    if (policy === 'queue' && waiting.length >= MAX_WAITING) {
      refuse(`${MAX_WAITING} runs wait there already`);
    }
  };

  /** Cancels those that came before `entry`: in their place, in line, or just beginning. */
  const interruptThoseBefore = (entry: Entry): void => {
    const line = lineWith(entry);
    // It is interrupted itself.
    if (!line) return;
    const at = line.entries.indexOf(entry);
    const after = new Set<RunPlace | undefined>(line.entries.slice(at).map(({ place }) => place));
    const before = othersIn(entry.place).filter(({ place }) => !after.has(place));
    line.entries.splice(0, at);
    for (const { run } of before) Effect.runFork(run.cancel('interrupted'));
  };

  /** Resolves with `true` once the run in line has its place, with `false` when it is over before. */
  const awaitTurn = async (entry: Entry, ask: () => Promise<OpenRunResult>): Promise<boolean> => {
    const { key, request } = entry.place;
    const { meta, policy, isOver } = request;
    const isFirst = (): boolean => lineWith(entry)?.entries[0] === entry;
    const isInterrupting = policy === 'interrupt';
    // Its id is looked at when it asks. When it does not, that has to be known all the same.
    if (request.isIdGiven && !isFirst() && (await ledger.get(key, meta.runId))) {
      throw new RunIdInUseError(meta.runId);
    }
    if (isInterrupting) {
      assertMayWait(entry, undefined);
      interruptThoseBefore(entry);
    }
    let isWatched = false;
    for (;;) {
      // From before it looks: whatever changes from here on wakes it.
      const changed = new Promise<void>((resolve) => {
        entry.wake = resolve;
      });
      if (isOver()) return false;
      let inTheWay: string | undefined;
      if (isFirst()) {
        const { status, run } = await ask();
        if (status === 'opened') return true;
        if (status === 'duplicate') throw new RunIdInUseError(meta.runId);
        if (isOver()) return false;
        inTheWay = run.runId;
      }
      if (entry.since === undefined) assertMayWait(entry, inTheWay);
      if (isInterrupting) interruptThoseBefore(entry);
      if (!isWatched) {
        isWatched = true;
        request.ended().then(() => entry.wake());
      }
      startWaiting(entry);
      await changed;
    }
  };

  /* ─── One place ─── */

  const slotOf = ({ policy, parent, meta }: Omit<PlaceRequest, 'event'>): RunSlot => {
    // The place of the run above covers it: to wait for that would never end.
    for (let above = parent; above; above = above.run.parent) {
      if (above.meta.contextId === meta.contextId) return 'none';
    }
    return policy === 'parallel' ? 'shared' : 'exclusive';
  };

  const claim = ({ event, ...request }: PlaceRequest): RunPlace => {
    const { meta, principalId, parent } = request;
    const { runId } = meta;
    const key = storeKeyOf({ contextId: meta.contextId, principalId });
    const slot = slotOf(request);
    let ref: RunRef | undefined;
    /** The ledger was asked, and has not answered: the run may be open all the same. */
    let isUnanswered = false;
    let isOpen = false;
    let isAbandoned = false;
    let since: number | undefined;
    /** The event it starts with, until it takes its place. */
    let notTaken: Envelope | undefined = event;

    /** Closes the run where it may be open. It never was, when the ledger does not know it. */
    const closeWith = async (end?: { readonly event: StoredEvent }): Promise<void> => {
      if (!isOpen && !isUnanswered) return;
      const opened = ref ?? { key, runId, epoch: 1 };
      try {
        await ledger.close(opened, end);
        ref = opened;
      } catch (error) {
        if (!isFenced(error)) throw error;
      }
      isOpen = false;
      isUnanswered = false;
    };

    const place: Place = {
      key,
      request: { ...request, isOver: () => isAbandoned || request.isOver() },
      slot,
      policy: request.policy,
      ref: () => (isOpen ? ref : undefined),
      hasBegun: () => ref !== undefined || (isUnanswered ? undefined : false),
      isWaiting: () => entries.get(place)?.since !== undefined,
      waitingSince: () => since ?? entries.get(place)?.since,

      take: async (ask) => {
        const start = notTaken;
        notTaken = undefined;
        let entry = entries.get(place);
        if (!entry) {
          if (place.request.isOver()) return false;
          const { status } = await ask();
          if (status === 'opened') return true;
          if (status === 'duplicate') throw new RunIdInUseError(runId);
          // Somebody else begins runs in the conversation that was made for this one.
          entry = lineUp(place, start as Envelope);
        }
        try {
          return await awaitTurn(entry, ask);
        } finally {
          since = entry.since;
          leave(entry);
        }
      },

      open: async (start, { isStored } = { isStored: true }) => {
        const parentRef = parent?.run.place?.ref();
        isUnanswered = true;
        try {
          const answer = await ledger.open({
            key,
            runId,
            start,
            isStartStored: isStored,
            owner,
            leaseMs: LEASE_MS,
            // The ledger is that of one network.
            group: 'network',
            slot,
            ...(parentRef && { parent: parentRef }),
            data: null,
          });
          isUnanswered = false;
          isOpen = answer.status === 'opened';
          if (isOpen) ref = answer.run;
          return answer;
        } catch (error) {
          // It had the place for a moment.
          goOnWith(key);
          throw error;
        }
      },

      close: (end) => closeWith({ event: end }),
      passOn: () => goOnWith(key),

      abandon: async () => {
        isAbandoned = true;
        const entry = entries.get(place);
        // One that was over before it asked for its place has nobody to leave the line for it.
        if (entry && notTaken) leave(entry);
        entry?.wake();
        await closeWith();
        goOnWith(key);
      },
    };
    if (slot === 'exclusive' && !request.isAlone) lineUp(place, event);
    return place;
  };

  return {
    claim,
    waitingIn: (key) =>
      (lines.get(idOf(key))?.entries ?? [])
        .filter(({ place }) => place.isWaiting())
        .map(({ event }) => event),
    inspect: async () => ({
      open: (await ledger.owned(owner)).length,
      inLine: [...lines.values()].reduce((sum, line) => sum + line.entries.length, 0),
    }),
  };
}
