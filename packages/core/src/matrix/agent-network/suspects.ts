import { letGoOfTimer } from '../duration.js';
import type { Tree } from './tree-attempts.js';

/** For how long a suspect is at work before the next one begins. */
export const ALONE_MS = 60_000;

/**
 * Trees of runs that may be what processes crash of. One after the other begins: so a crash says which
 * one it was, and those that were there by chance come to their end. That may take long, so somebody
 * looks after those that wait: they may have been cancelled, or deleted.
 */
export type Suspects = {
  /**
   * Calls `begin` when it is the turn of the tree, and resolves with what comes of that, or with
   * `undefined` when it is not wanted any more before that. `lasted`: how often it was at work for a
   * while already when the next one began. Those come last: when it is one of them after all, nothing
   * else is at work by then.
   */
  readonly inTurn: <T>(
    tree: Tree,
    lasted: number,
    begin: () => Promise<T>,
  ) => Promise<T | undefined>;
  /** Whether there is nothing else that this process has to carry on first. */
  readonly mayBegin: (may: boolean) => void;
  /** None begins any more. Those that wait are left to other processes. */
  readonly stop: () => void;
};

type Waiting = {
  readonly tree: Tree;
  readonly lasted: number;
  readonly begin: () => Promise<void>;
  readonly leave: () => void;
};

export function createSuspects(own: {
  /** Whether the tree is at work here, and has come no further since it was begun. */
  readonly isStuck: (tree: Tree) => Promise<boolean>;
  /** Called with one that is, when the next one begins all the same. */
  readonly onLasted: (tree: Tree) => Promise<void>;
  /**
   * Those of `trees`, all that wait, which are not to begin any more. What was to be done about them
   * is done.
   */
  readonly findUnwanted: (trees: readonly Tree[]) => Promise<ReadonlySet<Tree>>;
  /** How often to look, while others wait, in milliseconds. */
  readonly everyMs: number;
}): Suspects {
  const { isStuck, onLasted, findUnwanted, everyMs } = own;
  const waiting: Waiting[] = [];
  let current: { readonly tree: Tree; readonly begunAt: number } | undefined;
  let mayBegin = false;
  let isStopped = false;
  let isBusy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** For the next look after those that wait. */
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  let looking: Promise<void> | undefined;

  const lookAfter = async (): Promise<void> => {
    const unwanted = await findUnwanted(waiting.map(({ tree }) => tree));
    for (const one of [...waiting].filter(({ tree }) => unwanted.has(tree))) {
      waiting.splice(waiting.indexOf(one), 1);
      one.leave();
    }
  };
  /** Looks again and again, as long as somebody waits. */
  const lookLater = (): void => {
    if (isStopped || looking || lookTimer !== undefined || waiting.length === 0) return;
    lookTimer = setTimeout(() => {
      lookTimer = undefined;
      looking = lookAfter().finally(() => {
        looking = undefined;
        lookLater();
      });
    }, everyMs);
    letGoOfTimer(lookTimer);
  };
  const lookNoMore = (): void => {
    clearTimeout(lookTimer);
    lookTimer = undefined;
  };

  /** Resolves with `false` when the one that began last is still to be alone. */
  const isNext = async (): Promise<boolean> => {
    if (!current) return true;
    const { tree, begunAt } = current;
    if (await isStuck(tree)) {
      if (Date.now() - begunAt < ALONE_MS) return false;
      await onLasted(tree);
    }
    current = undefined;
    return true;
  };

  const goOn = async (): Promise<void> => {
    if (isBusy) return;
    isBusy = true;
    clearTimeout(timer);
    while (!isStopped && mayBegin && waiting.length > 0) {
      if (!(await isNext())) {
        timer = setTimeout(goOn, everyMs);
        letGoOfTimer(timer);
        break;
      }
      // Whoever is to begin now may be about to leave.
      await looking;
      if (isStopped || !mayBegin) break;
      const least = Math.min(...waiting.map(({ lasted }) => lasted));
      const next = waiting.findIndex(({ lasted }) => lasted === least);
      const [first] = waiting.splice(next, 1);
      if (waiting.length === 0) lookNoMore();
      await first?.begin();
    }
    isBusy = false;
  };

  return {
    inTurn: (tree, lasted, begin) =>
      new Promise((resolve, reject) => {
        waiting.push({
          tree,
          lasted,
          begin: async () => {
            const begun = begin();
            begun.then(resolve, reject);
            const hasBegun = await begun.then(
              () => true,
              () => false,
            );
            if (hasBegun) current = { tree, begunAt: Date.now() };
          },
          leave: () => resolve(undefined),
        });
        lookLater();
        void goOn();
      }),
    mayBegin: (may) => {
      mayBegin = may;
      void goOn();
    },
    stop: () => {
      isStopped = true;
      clearTimeout(timer);
      lookNoMore();
    },
  };
}
