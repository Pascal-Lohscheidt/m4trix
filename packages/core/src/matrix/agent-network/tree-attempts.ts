import { letGoOfTimer } from '../duration.js';
import type { NetworkLogger } from '../logger.js';
import type { RunRecord } from './stores/run-ledger.js';

/** Open runs that this process has taken over: one, and after it those that were begun in it. */
export type Tree = readonly RunRecord[];

/** What fails is tried again after a second, and then after twice as long each time, up to that. */
export const FIRST_WAIT_MS = 1_000;
export const LONGEST_WAIT_MS = 30_000;
/** For how long, before the runs are given up. */
export const PATIENCE_MS = 5 * 60_000;
/**
 * How much of that one try can take up. A computer may have been asleep meanwhile, and that says
 * nothing about the runs.
 */
export const LONGEST_TRY_MS = 10_000;

/**
 * Tries to carry on trees of runs until that works. Each of them is on its own: one that fails, or
 * waits, holds up none of the others.
 */
export type TreeAttempts = {
  /** Resolves when nothing is left of it for which the others should wait. */
  readonly begin: (tree: Tree) => Promise<void>;
  /** Leaves those that wait to other processes. */
  readonly stop: () => void;
};

export function createTreeAttempts(own: {
  /**
   * Carries a tree on, or ends it. Resolves with `false` when that has to wait for something in this
   * process, and rejects when it has failed. Calls `isRead` once it waits only for what the app does.
   */
  readonly carryOn: (tree: Tree, isRead: () => void) => Promise<boolean>;
  /** Ends a tree with which that has failed for too long. */
  readonly giveUp: (tree: Tree, why: string) => Promise<void>;
  /** Asks the store something small, and rejects when it is the store that fails. */
  readonly askStore: (tree: Tree) => Promise<unknown>;
  /** Called with what has failed when that is so. */
  readonly onAway: (error: unknown) => void;
  /** How often to look whether what a tree waits for is there, in milliseconds. */
  readonly everyMs: number;
  readonly logger: Pick<Required<NetworkLogger>, 'error'>;
}): TreeAttempts {
  const { carryOn, giveUp, askStore, onAway, everyMs, logger } = own;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let isStopped = false;

  /** Never over once the app stops. */
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (isStopped) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
      letGoOfTimer(timer);
    });

  const isStoreAway = (tree: Tree): Promise<boolean> =>
    askStore(tree).then(
      () => false,
      () => true,
    );

  const tryOn = async (tree: Tree, isRead: () => void): Promise<void> => {
    const { runId } = tree[0] as RunRecord;
    let waitMs = FIRST_WAIT_MS;
    let triedMs = 0;
    let isAwayTold = false;
    let isTold = false;
    for (;;) {
      const begunAt = Date.now();
      try {
        if (await carryOn(tree, isRead)) return;
        isRead();
        await pause(everyMs);
      } catch (error) {
        isRead();
        const isAway = await isStoreAway(tree);
        if (isStopped) return;
        if (isAway) {
          if (!isAwayTold) onAway(error);
          isAwayTold = true;
          triedMs = 0;
          await pause(everyMs);
          continue;
        }
        if (!isTold) {
          logger.error(`[m4trix] could not carry on run ${runId} yet, trying again:`, error);
        }
        isTold = true;
        triedMs += Math.min(Math.max(0, Date.now() - begunAt), LONGEST_TRY_MS);
        if (triedMs >= PATIENCE_MS) {
          const why = error instanceof Error ? error.message : String(error);
          return giveUp(tree, `it could not be carried on for 5 minutes: ${why}`);
        }
        await pause(waitMs);
        triedMs += waitMs;
        waitMs = Math.min(waitMs * 2, LONGEST_WAIT_MS);
      }
    }
  };

  return {
    begin: (tree) =>
      new Promise((resolve) => {
        void tryOn(tree, resolve).finally(resolve);
      }),
    stop: () => {
      isStopped = true;
      for (const timer of timers) clearTimeout(timer);
    },
  };
}
