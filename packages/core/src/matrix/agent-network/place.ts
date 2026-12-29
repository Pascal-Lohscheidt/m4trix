import { Effect } from 'effect';
import type { PausableTimer } from '../pausable-timer.js';
import { sharedMap } from '../shared-map.js';
import { type Waiter, watchForStuck } from './stuck-wait.js';

/**
 * The places of an agent with `concurrency(n)`, across all runs. One that gets free belongs to the
 * next in the queue from that very moment on: so none is lost, or given twice, to somebody whose run
 * ends just then.
 */
export type Places = {
  /**
   * Gives `seeker` a place: at once when one is free, else when it is its turn. Who comes `back`
   * from a wait goes before those that have not begun yet, or its work would lie there half done.
   */
  readonly seek: (seeker: Seeker, isBack: boolean) => void;
  /** Frees the place of `seeker`, or takes it out of the queue. */
  readonly leave: (seeker: Seeker) => void;
};

type Seeker = {
  /** Called when it gets its place. */
  readonly onPlace: () => void;
  /** Who it is, to be told when it waits for itself. */
  readonly waiter?: Waiter | undefined;
};

export function createPlaces(limit: number): Places {
  const holders = new Set<Seeker>();
  // Each in the order they came.
  const back = new Set<Seeker>();
  const fresh = new Set<Seeker>();
  /** Ends the watch over each that waits. */
  const watches = new Map<Seeker, () => void>();
  const unwatch = (seeker: Seeker): void => {
    watches.get(seeker)?.();
    watches.delete(seeker);
  };
  let isGiving = false;
  const give = (): void => {
    // Who gets a place may leave it at once: the loop below goes on from there.
    if (isGiving) return;
    isGiving = true;
    while (holders.size < limit) {
      const queue = back.size > 0 ? back : fresh;
      const [next] = queue;
      if (!next) break;
      queue.delete(next);
      unwatch(next);
      holders.add(next);
      next.onPlace();
    }
    isGiving = false;
  };
  return {
    seek: (seeker, isBack) => {
      const queue = isBack ? back : fresh;
      queue.add(seeker);
      give();
      if (!seeker.waiter || !queue.has(seeker)) return;
      const waiters = () => [...holders].map(({ waiter }) => waiter);
      watches.set(seeker, watchForStuck(seeker.waiter, waiters));
    },
    leave: (seeker) => {
      unwatch(seeker);
      back.delete(seeker);
      fresh.delete(seeker);
      if (holders.delete(seeker)) give();
    },
  };
}

/** Resolves once somebody may go on; `undefined` when that is now. */
type Turn = Promise<void> | undefined;

/** What goes on in an invocation: the logic of its agent, or a call of a tool. */
type Worker = {
  /**
   * Begins to wait for a run: the invocation may lose its place. What it returns ends the wait, and
   * gives the turn to go on.
   */
  readonly wait: () => () => Turn;
};

/** A call of a tool, for as long as it goes on. */
export type PlacedCall = Worker & {
  /** The turn of the call to begin, or to begin once more. */
  readonly turn: () => Turn;
  /** Ends its waits: it no longer waits for what the runs come to. */
  readonly stopWaiting: () => void;
  /** Lets `timer` stand still while the call neither waits for a run nor has a place to work in. */
  readonly keepTime: (timer: PausableTimer) => void;
  /** Ends the call, in its turn. */
  readonly end: () => Turn;
};

/**
 * The place an invocation has among the `concurrency(n)` of its agent. While all it does is wait for
 * runs that it began, another invocation may have the place: else an agent that begins runs in which
 * it is at work itself would wait for itself. It is not free before the calls of tools are over that
 * the logic did not wait for.
 */
export type Place = Worker & {
  /** Begins a call of a tool. */
  readonly beginCall: () => PlacedCall;
  /**
   * Begins a call of a tool that does nothing but call other tools, which begin calls of their own:
   * at work is only who does the work.
   */
  readonly beginOuterCall: () => PlacedCall;
  /** Says that the run is over: nobody waits for a turn any more. */
  readonly stop: () => void;
};

function createPlace(places: Places, runEnded: Effect.Effect<unknown>, waiter?: Waiter) {
  /** The runs waited for by the agent's logic, and by each call of a tool. */
  const own = new Set<symbol>();
  const calls = new Map<Set<symbol>, PausableTimer | undefined>();
  /** Who waits for its turn, with what it waits for besides. */
  const waiting = new Map<() => void, Set<symbol>>();
  let state: 'away' | 'queued' | 'placed' = 'away';
  let hasBegun = false;
  /** The logic has returned or failed; tools of it may still go on. */
  let isOver = false;
  let isStopped = false;

  /** Whether it does anything but wait. During a call of a tool the logic waits for that. */
  const isAtWork = (): boolean =>
    calls.size === 0
      ? !isOver && own.size === 0
      : [...calls.keys()].some((runs) => runs.size === 0);

  /**
   * Whether who waited for one of `runs` may go on. With others of them open it goes on without a
   * place (`Promise.race`): held on to in a wait, the place might be the very one that is waited for.
   */
  const isTurnOf = (runs: Set<symbol>): boolean =>
    state === 'placed' || isStopped || runs.size > 0 || !isAtWork();

  /** To be called after every change. */
  const update = (): void => {
    if (!isStopped && isAtWork() !== (state !== 'away')) {
      if (state === 'away') {
        state = 'queued';
        places.seek(seeker, hasBegun);
      } else {
        state = 'away';
        places.leave(seeker);
      }
    }
    for (const [runs, timer] of calls) {
      timer?.run(state === 'placed' || isStopped || runs.size > 0);
    }
    for (const [goOn, runs] of waiting) {
      if (!isTurnOf(runs)) continue;
      waiting.delete(goOn);
      goOn();
    }
  };
  const seeker: Seeker = {
    waiter,
    onPlace: () => {
      state = 'placed';
      hasBegun = true;
      update();
    },
  };

  const turnOf = (runs: Set<symbol>): Turn =>
    isTurnOf(runs) ? undefined : new Promise((goOn) => waiting.set(goOn, runs));

  const workerOf = (runs: Set<symbol>): Worker => ({
    wait: () => {
      const wait = Symbol();
      runs.add(wait);
      update();
      return () => {
        // Ended already by `stopWaiting`.
        if (!runs.delete(wait)) return undefined;
        update();
        return turnOf(runs);
      };
    },
  });

  const callOf = (runs: Set<symbol>): PlacedCall => ({
    ...workerOf(runs),
    turn: () => turnOf(runs),
    stopWaiting: () => {
      if (runs.size === 0) return;
      runs.clear();
      update();
    },
    keepTime: (timer) => {
      if (calls.has(runs)) calls.set(runs, timer);
      else timer.run(true);
      update();
    },
    end: () => {
      const end = (): void => {
        if (calls.delete(runs)) update();
      };
      const turn = turnOf(runs);
      if (turn) return turn.then(end);
      end();
      return undefined;
    },
  });

  const stop = (): void => {
    if (isStopped) return;
    isStopped = true;
    // The place it has is free with `end`, which the end of the run brings as well.
    if (state === 'queued' || isOver) places.leave(seeker);
    update();
  };
  let isWatched = false;
  /** A tool that goes on after the logic is not told to stop: the end of the run frees its place. */
  const watchRun = (): void => {
    if (isWatched || isStopped) return;
    isWatched = true;
    Effect.runFork(Effect.andThen(runEnded, Effect.sync(stop)));
  };

  const place: Place = {
    ...workerOf(own),
    beginCall: () => {
      const runs = new Set<symbol>();
      calls.set(runs, undefined);
      if (isOver) watchRun();
      update();
      return callOf(runs);
    },
    beginOuterCall: () => callOf(new Set()),
    stop,
  };
  return {
    place,
    /** Its turn to begin. */
    begin: (): Turn => {
      update();
      return turnOf(own);
    },
    /** The logic is over. */
    end: (): void => {
      isOver = true;
      if (calls.size > 0) watchRun();
      if (isStopped) places.leave(seeker);
      update();
    },
  };
}

/** Succeeds once the turn has come that `take` gives. */
export const awaitTurn = (take: () => Turn): Effect.Effect<void> =>
  Effect.suspend(() => {
    const turn = take();
    return turn ? Effect.promise(() => turn) : Effect.void;
  });

/**
 * Runs `use`, an invocation in a run that is over with `runEnded`, once a place is free, and frees
 * it (wherever it is by then) at its end. `waiter` says who it is, to be told when it may wait for
 * itself.
 */
export const withPlace = <A, E>(
  places: Places,
  runEnded: Effect.Effect<unknown>,
  use: (place: Place) => Effect.Effect<A, E>,
  waiter?: Waiter,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => createPlace(places, runEnded, waiter)),
    ({ place, begin }) => Effect.flatMap(awaitTurn(begin), () => use(place)),
    ({ end }) => Effect.sync(end),
  );

/** Begins the calls of the tools that are bound with this `run` of an invocation. */
type CallsOf = Pick<Place, 'beginCall' | 'beginOuterCall'>;

/**
 * The way from the `run` that tools are bound with to the place of the invocation they work for:
 * a tool knows nothing else of it.
 */
const callsByRun = sharedMap<object, CallsOf>('calls-by-run/1');

/** Makes the calls of tools bound with `run` part of what goes on in `place`. */
export const placeCallsOf = (run: object, place: CallsOf): void => {
  callsByRun.set(run, place);
};

/** Begins a call of a tool bound with `run`; `undefined` when nothing limits its agent. */
export const beginCallWith = (run: object | undefined): PlacedCall | undefined =>
  run && callsByRun.get(run)?.beginCall();

/**
 * `run` for a tool that does nothing but call others, which are bound with `run` itself (see
 * `Place.beginOuterCall`).
 */
export function outerRunOf<R extends (...args: never[]) => unknown>(run: R): R {
  const calls = callsByRun.get(run);
  if (!calls) return run;
  const outer = ((...args) => run(...args)) as R;
  callsByRun.set(outer, { ...calls, beginCall: calls.beginOuterCall });
  return outer;
}
