import { letGoOfTimer } from '../duration.js';

/** Tries what has failed again after a while, all of it at once. */
export type Later = {
  readonly run: (again: () => void) => void;
  /** Something has worked: the next wait is a short one. */
  readonly reset: () => void;
  /** Nothing that still waits, or comes after this, is run. */
  readonly stop: () => void;
};

/** Waits `firstMs`, and twice as long after each time that this was not enough, up to `mostMs`. */
export function createLater({
  firstMs,
  mostMs,
}: {
  readonly firstMs: number;
  readonly mostMs: number;
}): Later {
  let waiting: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waitMs = firstMs;
  let isStopped = false;
  return {
    run: (again) => {
      if (isStopped) return;
      waiting.push(again);
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const due = waiting;
        waiting = [];
        for (const again of due) again();
      }, waitMs);
      waitMs = Math.min(waitMs * 2, mostMs);
      letGoOfTimer(timer);
    },
    reset: () => {
      waitMs = firstMs;
    },
    stop: () => {
      isStopped = true;
      clearTimeout(timer);
    },
  };
}
