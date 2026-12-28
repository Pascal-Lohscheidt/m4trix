import { LONGEST_TIMER, letGoOfTimer } from './duration.js';

/** A timer that can stand still in between. */
export type PausableTimer = {
  /** Lets it go on, or stand still. */
  readonly run: (isRunning: boolean) => void;
  /** From now on it keeps no process alive, but still goes on. */
  readonly letGo: () => void;
  /** Ends it for good. */
  readonly stop: () => void;
};

/** Calls `onOver` once it has run for `millis`. It stands still until `run(true)`. */
export function createPausableTimer(millis: number, onOver: () => void): PausableTimer {
  let left = millis;
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isOver = false;
  let isLetGo = false;
  const pause = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    left = Math.max(0, left - (performance.now() - since));
  };
  const goOn = (): void => {
    const wait = Math.min(left, LONGEST_TIMER);
    since = performance.now();
    timer = setTimeout(() => {
      left -= wait;
      if (left > 0) {
        goOn();
        return;
      }
      isOver = true;
      onOver();
    }, wait);
    if (isLetGo) letGoOfTimer(timer);
  };
  return {
    run: (isRunning) => {
      if (!isRunning) pause();
      else if (timer === undefined && !isOver) goOn();
    },
    letGo: () => {
      isLetGo = true;
      if (timer !== undefined) letGoOfTimer(timer);
    },
    stop: () => {
      pause();
      isOver = true;
    },
  };
}
