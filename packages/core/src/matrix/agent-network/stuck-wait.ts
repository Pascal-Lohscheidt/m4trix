import { countAskers, openAskBehind } from './asks.js';
import type { Envelope } from './envelope.js';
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

/** Who may be waiting for itself, as `watchForAskedBack` tells it. */
export type AskedBack = {
  /** Name of the event it asked with. */
  readonly request: string;
  /** Name of an event that came of that and waits for it. */
  readonly event: string;
};

/**
 * Looks after an agent for which `event` waits, as it handles no more events of `run` at once. When
 * that came of an `ask` of this very agent, the answer may depend on it, and then nobody ever goes
 * on. `onStuck` is told so, once per ask, when one of the events `waiting` for the agent is still
 * such a one after a long while, in which nobody in the run does anything but wait for answers of
 * agents, which are events that `isEmitted`.
 */
export function watchForAskedBack({
  run,
  agentId,
  event,
  waiting,
  isEmitted,
  onStuck,
}: {
  readonly run: RunRecord;
  readonly agentId: string;
  readonly event: Envelope;
  readonly waiting: () => ReadonlyArray<Envelope>;
  readonly isEmitted: (eventName: string) => boolean;
  readonly onStuck: (askedBack: AskedBack) => void;
}): void {
  const ask = openAskBehind(run.asks, event, agentId);
  if (!ask || ask.isWatched) return;
  ask.isWatched = true;
  const timer = setInterval(() => {
    const stuck = waiting().find((next) => openAskBehind(run.asks, next, agentId) === ask);
    if (!stuck) {
      ask.isWatched = false;
    } else if (countAskers(run.asks, isEmitted) >= run.invocations.size) {
      onStuck({ request: ask.eventName, event: stuck.name });
    } else {
      return;
    }
    clearInterval(timer);
  }, LONG_WAIT);
  // In Node.js, where a timer is an object: it keeps no process alive.
  (timer as { unref?: () => void }).unref?.();
}
