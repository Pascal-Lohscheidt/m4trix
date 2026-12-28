/**
 * Those who may ask a run how it ended. `app.start` and `ctx.start` do not reject for one that fails
 * later: its handle says so, to who waits for `outcome()` or reads its events up to the last one. A
 * failure that nobody asks about is like a rejection that nobody handles.
 */
export type Askers = {
  /** Somebody is told how the run ends. */
  readonly asked: () => void;
  /** Somebody may still ask, until the function this returns is called. */
  readonly hold: () => () => void;
  /** The run has failed: calls `log` when nobody has asked, as soon as nobody may ask any more. */
  readonly failed: (log: () => void) => void;
};

export function createAskers(): Askers {
  let isAsked = false;
  let holding = 0;
  let log: (() => void) | undefined;
  const settle = (): void => {
    if (isAsked || holding > 0) return;
    log?.();
    log = undefined;
  };
  return {
    asked: () => {
      isAsked = true;
    },
    hold: () => {
      let isHeld = true;
      holding++;
      return () => {
        if (!isHeld) return;
        isHeld = false;
        holding--;
        settle();
      };
    },
    failed: (write) => {
      log = write;
      settle();
    },
  };
}
