import type { RunRecord } from './run-records.js';

/** Who waits for one of the places of an agent: an invocation in `run`. */
export type Waiter = {
  readonly run: RunRecord;
  /** Called once if it may wait for ever (see `watchForStuck`). */
  readonly onStuck: () => void;
};

/** How long an invocation waits for a place before it is asked whether it will ever get it. */
export const LONG_WAIT = 10_000;

/**
 * Looks after `waiter`, which waits for one of the places that `holders` have: when all of these are
 * in runs above its own, they may be waiting for it (`ask`), and then none of them ever goes on. It
 * is only told so, as they may as well be at work for that long. The function returned ends it.
 */
export function watchForStuck(
  { run, onStuck }: Waiter,
  holders: () => Iterable<Waiter | undefined>,
): () => void {
  const timer = setInterval(() => {
    const above = new Set<RunRecord>();
    for (let next = run.parent; next; next = next.run.parent) above.add(next.run);
    if (![...holders()].every((holder) => holder && above.has(holder.run))) return;
    clearInterval(timer);
    onStuck();
  }, LONG_WAIT);
  return () => clearInterval(timer);
}
