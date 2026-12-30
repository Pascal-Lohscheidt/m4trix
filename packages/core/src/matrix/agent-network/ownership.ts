import { letGoOfTimer } from '../duration.js';
import type { NetworkLogger } from '../logger.js';
import { startIdOf, takerIdOf, withdrawnIn } from './run-data.js';
import {
  type CloseRun,
  isFencedError,
  type OpenRun,
  type OpenRunResult,
  type RunLedger,
  type RunMessage,
  type RunRecord,
  type RunRef,
} from './stores/run-ledger.js';

/** A run to open; whose it is, the ledger is told here. */
export type NewRun = Omit<OpenRun, 'owner' | 'leaseMs' | 'network'>;

/** A run as this process began it: `data` says what it starts with. */
export type OwnedRun = RunRef & Pick<RunRecord, 'data' | 'rootRunId'>;

/**
 * With an `epoch` it is only the run as this process had it then: one that it had lost may be its own
 * again.
 */
type RunId = Pick<OwnedRun, 'key' | 'runId' | 'data'> & Partial<Pick<OwnedRun, 'epoch'>>;

/**
 * Gets what other processes have sent to a run of this one: each message once, in their order. Until
 * `done` is called it is not dealt with, and somebody else gets it when this process loses the run.
 * With `withEnd` that holds until the ledger has the end of the run.
 */
export type OnMessage = (
  message: Pick<RunMessage, 'id' | 'body'>,
  done: (options?: { readonly withEnd: boolean }) => void,
) => void;

/**
 * Those runs in the ledger that are of one started app, or of all requests that a network serves
 * without one: they belong together, and to nobody else, for as long as this process is there.
 *
 * With a durable ledger it says so again and again while it has a run (the heartbeat), and finds out
 * what it has lost when it was silent for too long.
 */
export type Ownership = {
  /** What the ledger knows them by. */
  readonly owner: () => string;
  /** `onLost` is called when another process has the run: this one was silent for too long. */
  readonly open: (run: NewRun, onLost: () => void, onMessage?: OnMessage) => Promise<OpenRunResult>;
  /** Resolves with the messages that nobody has dealt with, and nobody else gets any more. */
  readonly close: (
    run: Omit<OwnedRun, 'rootRunId'>,
    end?: CloseRun,
  ) => Promise<readonly RunMessage[]>;
  /** Knows nothing of the run any more, whatever the ledger has of it, unless it is to be settled. */
  readonly forget: (run: RunId) => void;
  /**
   * Has `end` close a run that is over: now, and again and again if that fails, until it works or
   * the run is somebody else's. Resolves after the first time, whatever came of it.
   */
  readonly settle: (run: RunId, end: () => Promise<unknown>) => Promise<void>;
  /**
   * Whether no other process can have the run: `true` when the ledger has answered a sign of life
   * that is younger than the lease. If not, it asks: `false` when somebody else has the run, or it is
   * over here.
   */
  readonly isHeld: (run: RunId) => true | Promise<boolean>;
  /** Whether a run is over here, and the ledger could not be told yet (see `settle`). */
  readonly isOver: (run: RunId) => boolean;
  /** Tries to tell it at once: `true` when that is done now. */
  readonly settleNow: (run: RunId) => Promise<boolean>;
  /** Resolves once nothing is left to do for the run, which may be never when the store is down. */
  readonly settled: (run: RunId) => Promise<void>;
  /** Takes over runs whose process is gone. They are to be settled. */
  readonly claim: (limit: number) => Promise<readonly RunRecord[]>;
  /** What others have sent to these runs, which this process has claimed. */
  readonly sentTo: (runs: readonly RunRecord[]) => Promise<readonly RunMessage[]>;
  /** Whether the ledger has the run as one of this process, open or closed. */
  readonly has: (record: RunRecord) => boolean;
  /**
   * Has the run as one of its own from now on, as if it had opened it: one that it has claimed, to
   * carry it on. Called again, it only changes who is told of its loss, and gets its messages. When
   * this process still goes on with it from before others had it, that is told first.
   */
  readonly hold: (run: OwnedRun, onLost: () => void, onMessage?: OnMessage) => void;
  /**
   * Whether an open run is of this process and nobody here knows of it: it was told of a run that it
   * asked for too late, or never.
   */
  readonly isStray: (record: RunRecord) => boolean;
  readonly strays: () => Promise<readonly RunRecord[]>;
  /**
   * Leaves the tree of runs that `run` is a part of to other processes, which may begin with it at
   * once: nothing of it may be at work here any more. Tries a last time what is still to do for it.
   * Resolves with `false` when the ledger cannot do that for one tree, or has failed: `stop` does it.
   */
  readonly leave: (run: OwnedRun) => Promise<boolean>;
  /** Tries a last time what is still to do, and leaves the rest to other processes. */
  readonly stop: () => Promise<void>;
  /** For tests: how many runs the ledger has of it. */
  readonly count: () => Promise<number>;
};

type OwnershipOptions = {
  readonly ledger: RunLedger;
  /** The network, for the ledger. */
  readonly network: () => string;
  /** How long the ledger believes in this process without a sign of life. */
  readonly leaseMs: number;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
};

/** What this process has to do with a run. */
type Entry = {
  /** How the ledger knows it, once it has said so. */
  ref: OwnedRun | undefined;
  /** When it was asked for it, in epoch milliseconds: that was a sign of life for this run. */
  openedAt: number;
  onLost: () => void;
  /** Without it, what was sent to the run waits: one that was taken over does not go on yet. */
  onMessage: OnMessage | undefined;
  /**
   * The ids of all messages it got, and of those that the ledger is still to forget: with the next
   * sign of life, or with the end of the run.
   */
  readonly got: Set<string>;
  readonly done: Set<string>;
  readonly doneWithEnd: Set<string>;
  /** It is being closed: that the ledger has it no more says nothing then. */
  isClosing: boolean;
  /** What closes it, for one that is over here already. */
  end: (() => Promise<unknown>) | undefined;
  ending: Promise<boolean> | undefined;
  hasFailed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Those who wait until nothing is left to do. */
  readonly onGone: Array<() => void>;
};

/** How often this process looks at what it has with others, in milliseconds. */
export const beatOf = (leaseMs: number): number => Math.min(2_000, leaseMs / 5);

/**
 * Another run may be started with the same id when the first one never came into the ledger. And what
 * says what has become of its event is no run (see `isOfRun`): it is closed by itself.
 */
const idOf = ({ key, runId, data }: RunId): string =>
  JSON.stringify([key.namespace, runId, startIdOf(data), takerIdOf(data), withdrawnIn(data)]);

export function createOwnership(options: OwnershipOptions): Ownership {
  const { ledger, network, leaseMs, logger } = options;
  const every = beatOf(leaseMs);
  // Not before the first run: some hosts have no random values while they load a module.
  let id: string | undefined;
  const owner = (): string => {
    id ??= crypto.randomUUID();
    return id;
  };
  const entries = new Map<string, Entry>();
  /** It takes no more runs. */
  let isStopped = false;
  /** It has none any more. */
  let hasLetGo = false;
  /** Whether it may have claimed some that are not among `entries` yet, or never will be. */
  let mayHaveMore = false;

  /** `undefined` also for a run that this process has lost, and claimed again since. */
  const find = (run: RunId): Entry | undefined => {
    const entry = entries.get(idOf(run));
    const isOther = entry?.ref && run.epoch !== undefined && run.epoch !== entry.ref.epoch;
    return isOther ? undefined : entry;
  };
  const entryOf = (run: RunId): Entry => {
    const known = find(run);
    if (known) return known;
    const runId = idOf(run);
    const lost = entries.get(runId);
    if (lost) drop(runId, lost);
    const entry: Entry = {
      ref: undefined,
      openedAt: Number.NEGATIVE_INFINITY,
      onLost: () => {},
      onMessage: undefined,
      got: new Set(),
      done: new Set(),
      doneWithEnd: new Set(),
      isClosing: false,
      end: undefined,
      ending: undefined,
      hasFailed: false,
      timer: undefined,
      onGone: [],
    };
    entries.set(runId, entry);
    // The run is claimed before a heartbeat could say so.
    lost?.onLost();
    return entry;
  };

  const drop = (runId: string, entry: Entry): void => {
    if (entries.get(runId) !== entry) return;
    entries.delete(runId);
    clearTimeout(entry.timer);
    const tellAll = (): void => {
      for (const tell of entry.onGone) tell();
    };
    // Who closes it may have more to do when that is done.
    if (entry.ending) entry.ending.then(tellAll);
    else tellAll();
  };
  /** Whether this process has the run in a later epoch than that. */
  const isFormer = (run: RunId): boolean =>
    (entries.get(idOf(run))?.ref?.epoch ?? 0) > (run.epoch ?? Number.POSITIVE_INFINITY);
  const forget = (run: RunId): void => {
    const entry = find(run);
    // What is still to do for it is dropped by who does it.
    if (entry && !entry.end) drop(idOf(run), entry);
  };

  /* ─── The heartbeat ─── */

  /** When the last one was sent, and whether it is unanswered. */
  let beatAt = Number.NEGATIVE_INFINITY;
  let unanswered = 0;
  let hasBeatFailed = false;
  /** When the last one was sent that has an answer, and every run was held that still is. */
  let aliveAt = Number.NEGATIVE_INFINITY;
  /** How often the lease had ended, as far as this process has done something about it. */
  let lapses = 0;

  /** Finds out which runs belong to another process by now. */
  const findLost = async (): Promise<void> => {
    const held = [...entries.values()].filter(({ ref }) => ref !== undefined);
    const left = new Set(
      (await ledger.owned(owner())).map((run) => JSON.stringify([idOf(run), run.epoch])),
    );
    for (const entry of held) {
      const ref = entry.ref as OwnedRun;
      if (entries.get(idOf(ref)) !== entry || !goesOn(entry)) continue;
      if (left.has(JSON.stringify([idOf(ref), ref.epoch]))) continue;
      forget(ref);
      entry.onLost();
    }
  };

  /** Whether the run is held here and goes on, as far as this process knows. */
  const goesOn = (entry: Entry): entry is Entry & { readonly ref: OwnedRun } =>
    entry.ref !== undefined && !entry.isClosing && !entry.end;

  /** One sign of life. Resolves with what the ledger has to say. */
  const sendBeat = async (): ReturnType<RunLedger['heartbeat']> => {
    const done = [...entries.values()]
      .filter(goesOn)
      .flatMap(({ ref, done }) => [...done].map((id) => ({ run: ref, id })));
    const answer = await ledger.heartbeat({
      owner: owner(),
      leaseMs,
      ...(done.length > 0 && { acknowledge: done }),
    });
    for (const { run, id } of done) entries.get(idOf(run))?.done.delete(id);
    return answer;
  };

  /** Gives each run what was sent to it, unless it has that already. */
  const handOver = (messages: readonly RunMessage[]): void => {
    if (messages.length === 0) return;
    const nameOf = ({ key, runId, epoch }: RunRef): string =>
      JSON.stringify([key.namespace, runId, epoch]);
    const held = new Map([...entries.values()].filter(goesOn).map((it) => [nameOf(it.ref), it]));
    for (const { run, id, body } of messages) {
      const entry = held.get(nameOf(run));
      // The one before may have ended the run.
      if (!entry?.onMessage || !goesOn(entry) || entry.got.has(id)) continue;
      entry.got.add(id);
      entry.onMessage({ id, body }, ({ withEnd } = { withEnd: false }) =>
        (withEnd ? entry.doneWithEnd : entry.done).add(id),
      );
    }
  };

  /** Tries what is still to do for runs that are over, until something fails. */
  const settleAll = async (): Promise<void> => {
    for (const [runId, entry] of [...entries].filter(([, { end }]) => end)) {
      if (await endNow(runId, entry)) continue;
      // So that it is not always the same one that the others have to wait for.
      if (entries.delete(runId)) entries.set(runId, entry);
      return;
    }
  };

  const beatInTurn = async (): Promise<void> => {
    const since = Date.now() - beatAt;
    // Every run has its timer, and one heartbeat is enough for all. A clock may be set back.
    if (since >= 0 && since < (unanswered > 0 ? leaseMs / 3 : every * 0.75)) return;
    await beat();
  };

  const beat = async (): Promise<void> => {
    const now = Date.now();
    beatAt = now;
    unanswered++;
    try {
      const answer = await sendBeat();
      if (answer.lapses > lapses) {
        await findLost();
        lapses = answer.lapses;
      }
      aliveAt = now;
      handOver(answer.messages);
      hasBeatFailed = false;
    } catch (error) {
      if (!hasBeatFailed) {
        logger.error(
          '[m4trix] the store did not take the sign of life of this process, trying again. After ' +
            `${leaseMs}ms without one, other processes take over its runs:`,
          error,
        );
      }
      hasBeatFailed = true;
      return;
    } finally {
      unanswered--;
    }
    await settleAll();
  };

  /**
   * Beats for as long as the run is there. Each run has a timer of its own, as on some hosts a timer
   * lives no longer than the request that has set it. None keeps a process from its end.
   */
  const beatFor = (run: RunId, entry: Entry): void => {
    // Somebody else may be through with the run by now, such as a late answer to `open`.
    const isGone = entries.get(idOf(run)) !== entry;
    if (!ledger.durable || hasLetGo || isGone || entry.timer !== undefined) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      beatFor(run, entry);
      beatInTurn();
    }, every);
    letGoOfTimer(entry.timer);
  };

  /* ─── Being sure of a run ─── */

  /** By the clock of the system: others stand still while the computer is asleep. */
  const isYoung = (at: number, forMs = leaseMs): boolean => {
    const age = Date.now() - at;
    return age >= 0 && age < forMs;
  };
  /** The sign of life that is on its way for those who wait for it. */
  let asking: Promise<void> | undefined;
  const isHeld: Ownership['isHeld'] = (run) => {
    const entry = find(run);
    const isThere = (): boolean =>
      entry !== undefined && find(run) === entry && !entry.isClosing && !entry.end && !hasLetGo;
    // The ledger may leave half of the lease to a run that it opens (see `RunLedger.open`).
    const isSure = (): boolean =>
      isYoung(aliveAt) || isYoung(entry?.openedAt as number, leaseMs / 2);
    if (!ledger.durable || (isThere() && isSure())) return true;
    return (async () => {
      while (isThere()) {
        // The process may stand still at any time, also while it waits for the answer.
        if (isSure()) return true;
        asking ??= beat().finally(() => {
          asking = undefined;
        });
        await asking;
        if (hasBeatFailed) await new Promise((resolve) => setTimeout(resolve, every));
      }
      return false;
    })();
  };

  /* ─── Runs that are over ─── */

  /** `true` when nothing is left to do for the run. */
  const endNow = (runId: string, entry: Entry): Promise<boolean> => {
    entry.ending ??= (async () => {
      try {
        let end: Entry['end'];
        // There may be more to do by the time that this is done.
        do {
          end = entry.end;
          await end?.();
        } while (entry.end !== end);
      } catch (error) {
        if (!isFencedError(error)) {
          if (!entry.hasFailed) {
            const { 1: name } = JSON.parse(runId);
            logger.error(`[m4trix] could not close run ${name}:`, error);
          }
          entry.hasFailed = true;
          return false;
        }
      } finally {
        entry.ending = undefined;
      }
      drop(runId, entry);
      return true;
    })();
    return entry.ending;
  };

  /** Tries a last time what is still to do for `leaving`. */
  const endAll = (leaving: ReadonlyArray<readonly [string, Entry]>): Promise<unknown> =>
    Promise.all(leaving.filter(([, { end }]) => end).map(([runId, entry]) => endNow(runId, entry)));

  /** Whether it was said that a tree could not be given up alone. */
  let isFailureTold = false;
  const leave = async (run: OwnedRun): Promise<boolean> => {
    if (!ledger.releaseRun || hasLetGo) return false;
    const { key, rootRunId } = run;
    const tree = [...entries].filter(
      ([, { ref }]) => ref?.rootRunId === rootRunId && ref.key.namespace === key.namespace,
    );
    await endAll(tree);
    const left = tree.filter(([runId, entry]) => entries.get(runId) === entry);
    if (left.length === 0) return true;
    // That the ledger has them no more is no news from here on.
    for (const [, entry] of left) entry.isClosing = true;
    try {
      await ledger.releaseRun(run);
    } catch (error) {
      // By then all of them are given up, whatever has become of this call.
      if (!isFailureTold && !hasLetGo) {
        logger.error(
          `[m4trix] could not leave run ${rootRunId} to others alone. It goes with the last one that ` +
            'this process still has:',
          error,
        );
      }
      isFailureTold = true;
      return false;
    }
    for (const [runId, entry] of left) drop(runId, entry);
    return true;
  };

  const strays = async (): Promise<readonly RunRecord[]> =>
    id === undefined ? [] : (await ledger.owned(id)).filter(isStray);
  const has = (record: RunRecord): boolean => record.owner === id;
  const isStray = (record: RunRecord): boolean => {
    if (!has(record) || isFormer(record)) return false;
    const entry = find(record);
    // One that it is about to open begins with the first epoch: it has claimed any other one.
    return !entry || (entry.ref === undefined && record.epoch > 1);
  };

  return {
    owner,

    open: async (run, onLost, onMessage) => {
      // From now on it is no stray.
      entryOf(run);
      const now = Date.now();
      const answer = await ledger.open({ ...run, owner: owner(), leaseMs, network: network() });
      // It may have been given up meanwhile, and the ledger has it all the same.
      const entry = entryOf(run);
      if (answer.status === 'opened') {
        entry.ref = answer.run;
        entry.openedAt = now;
        entry.onLost = onLost;
        entry.onMessage = onMessage;
        beatFor(run, entry);
      } else if (!entry.ref && !entry.end) {
        forget(run);
      }
      return answer;
    },

    close: async (run, end) => {
      const entry = find(run);
      if (entry) entry.isClosing = true;
      const dropIt = (): void => {
        const entry = find(run);
        if (entry) drop(idOf(run), entry);
      };
      const acknowledge = [
        ...(end?.acknowledge ?? []),
        ...(entry?.done ?? []),
        ...(entry?.doneWithEnd ?? []),
      ];
      try {
        const left = await ledger.close(
          run,
          acknowledge.length > 0 ? { ...end, acknowledge } : end,
        );
        dropIt();
        return left;
      } catch (error) {
        if (isFencedError(error)) dropIt();
        throw error;
      }
    },

    forget,

    settle: async (run, end) => {
      // It is somebody else's: this process again, but not who says that it is over.
      if (isFormer(run)) return;
      const entry = entryOf(run);
      entry.end = end;
      if (!(await endNow(idOf(run), entry))) beatFor(run, entry);
    },
    isHeld,
    isOver: (run) => find(run)?.end !== undefined,
    settleNow: async (run) => {
      const entry = find(run);
      return entry?.end ? endNow(idOf(run), entry) : false;
    },

    settled: (run) => {
      const entry = find(run);
      // Without others that have to know, nothing is tried again.
      if (!entry || !ledger.durable) return Promise.resolve();
      return new Promise((resolve) => void entry.onGone.push(resolve));
    },

    claim: async (limit) => {
      if (isStopped) return [];
      mayHaveMore = true;
      const claimed = await ledger.claim({ owner: owner(), leaseMs, network: network(), limit });
      mayHaveMore = claimed.length > 0;
      return claimed;
    },
    hold: (run, onLost, onMessage) => {
      const entry = entryOf(run);
      entry.ref = run;
      entry.onLost = onLost;
      entry.onMessage = onMessage;
      beatFor(run, entry);
    },
    sentTo: async (runs) => {
      if (runs.length === 0) return [];
      const ids = new Set(runs.map(({ runId }) => runId));
      return (await sendBeat()).messages.filter(({ run }) => ids.has(run.runId));
    },
    has,
    isStray,
    strays,
    leave,

    stop: async () => {
      isStopped = true;
      await endAll([...entries]);
      // It says that it is there until it lets go.
      hasLetGo = true;
      for (const { timer } of entries.values()) clearTimeout(timer);
      if (entries.size === 0 && !mayHaveMore) return;
      try {
        await ledger.release(owner());
      } catch (error) {
        logger.error(
          '[m4trix] could not leave the runs of this process to others. They take them over after ' +
            `${leaseMs}ms:`,
          error,
        );
      }
    },

    count: async () => (id === undefined ? 0 : (await ledger.owned(id)).length),
  };
}
