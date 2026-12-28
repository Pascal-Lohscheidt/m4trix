import { Deferred, Effect, Exit } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { createPausableTimer } from '../pausable-timer.js';
import {
  beginCallWith,
  createPlaces,
  outerRunOf,
  type Place,
  type Places,
  placeCallsOf,
  withPlace,
} from './place.js';
import { randomFrom } from './random.spec-helper.js';

/** An invocation driven from outside: it does what it is told, in its place. */
function invocation(places: Places, runEnded: Effect.Effect<void> = Effect.never) {
  let place: Place | undefined;
  const over = Deferred.makeUnsafe<void>();
  const abort = new AbortController();
  const exit = Effect.runPromiseExit(
    withPlace(places, runEnded, (given) => {
      place = given;
      return Deferred.await(over);
    }),
    { signal: abort.signal },
  );
  return {
    isAtWork: () => place !== undefined,
    place: () => place as Place,
    finish: async () => {
      Deferred.doneUnsafe(over, Exit.void);
      await exit;
    },
    abort: async () => {
      abort.abort();
      await exit;
    },
  };
}
const begun = async (places: Places, runEnded?: Effect.Effect<void>) => {
  const it = invocation(places, runEnded);
  await vi.waitFor(() => expect(it.isAtWork()).toBe(true));
  return it;
};

/** How many places are free right now, at most `all`. */
const freeOf = (places: Places, all: number): number => {
  let free = 0;
  const seekers = Array.from({ length: all }, () => ({ onPlace: () => void free++ }));
  // Those in the queue are asked nothing: what is free is given at once.
  for (const seeker of seekers) places.seek(seeker, true);
  const found = free;
  for (const seeker of seekers.reverse()) places.leave(seeker);
  return found;
};

const later = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** True once `turn` has come, `false` when it takes longer than a few turns of the loop. */
const hasCome = async (turn: Promise<void> | undefined): Promise<boolean> => {
  let isDone = turn === undefined;
  void turn?.then(() => {
    isDone = true;
  });
  await later();
  return isDone;
};

describe('withPlace', () => {
  test('a place is taken before the invocation begins, and free again after it', async () => {
    const places = createPlaces(1);
    const first = await begun(places);
    const second = invocation(places);
    await later();
    expect(second.isAtWork()).toBe(false);

    await first.finish();
    await vi.waitFor(() => expect(second.isAtWork()).toBe(true));
    await second.abort();
    expect(freeOf(places, 1)).toBe(1);
  });

  test('aborted while it waits for one, or as it gets it, an invocation leaves none behind', async () => {
    const places = createPlaces(1);
    const first = await begun(places);
    const [second, third, fourth] = [invocation(places), invocation(places), invocation(places)];
    await second.abort();
    // The place is the third's from here on, which does not know yet.
    const finished = first.finish();
    await third.abort();
    await finished;

    expect([second.isAtWork(), third.isAtWork()]).toEqual([false, false]);
    await vi.waitFor(() => expect(fourth.isAtWork()).toBe(true));
    await fourth.finish();
    expect(freeOf(places, 1)).toBe(1);
  });

  test('ten thousand that have nothing to do after all come through one place', async () => {
    const places = createPlaces(1);
    const first = await begun(places);
    let done = 0;
    const all = Array.from({ length: 10_000 }, () =>
      Effect.runPromise(withPlace(places, Effect.never, () => Effect.sync(() => void done++))),
    );
    await first.finish();
    await Promise.all(all);
    expect(done).toBe(10_000);
    expect(freeOf(places, 1)).toBe(1);
  });
});

test('who leaves the place in the moment of getting it passes it on, once', () => {
  const places = createPlaces(1);
  const got: number[] = [];
  const holder = { onPlace: () => {} };
  places.seek(holder, false);
  for (const n of [1, 2, 3]) {
    const seeker = {
      onPlace: () => {
        got.push(n);
        places.leave(seeker);
      },
    };
    places.seek(seeker, false);
  }
  places.leave(holder);

  expect(got).toEqual([1, 2, 3]);
  expect(freeOf(places, 2)).toBe(1);
});

describe('the waits of an invocation', () => {
  test('in a wait another one has the place; it goes on once it is free again', async () => {
    const places = createPlaces(1);
    const first = await begun(places);
    const second = invocation(places);
    const back = first.place().wait();
    await vi.waitFor(() => expect(second.isAtWork()).toBe(true));

    const turn = back();
    expect(await hasCome(turn)).toBe(false);
    await second.finish();
    await turn;
    expect(freeOf(places, 1)).toBe(0);
    await first.finish();
    expect(freeOf(places, 1)).toBe(1);
  });

  test('who comes back goes before those that have not begun, in order', async () => {
    const places = createPlaces(1);
    const first = await begun(places);
    const firstBack = first.place().wait();
    const second = await begun(places);
    const secondBack = second.place().wait();
    const third = await begun(places);
    const fresh = [invocation(places), invocation(places)];

    const order: string[] = [];
    void firstBack()?.then(() => order.push('first'));
    void secondBack()?.then(() => order.push('second'));
    await third.finish();
    await vi.waitFor(() => expect(order).toEqual(['first']));
    await first.finish();
    await vi.waitFor(() => expect(order).toEqual(['first', 'second']));
    expect(fresh.map((it) => it.isAtWork())).toEqual([false, false]);
    await second.finish();
    await vi.waitFor(() => expect(fresh[0]?.isAtWork()).toBe(true));
    expect(fresh[1]?.isAtWork()).toBe(false);
    for (const it of fresh) await it.finish();
  });

  test('two at once: it has no place until both are over, and goes on without', async () => {
    const places = createPlaces(3);
    const it = await begun(places);
    const [one, other] = [it.place().wait(), it.place().wait()];
    expect(freeOf(places, 3)).toBe(3);
    expect(one()).toBeUndefined();
    expect(freeOf(places, 3)).toBe(3);
    expect(other()).toBeUndefined();
    expect(freeOf(places, 3)).toBe(2);
    await it.finish();
    expect(freeOf(places, 3)).toBe(3);
  });

  test('one that begins while it is in the queue leaves the place to others', async () => {
    const places = createPlaces(1);
    const first = await begun(places);
    const one = first.place().wait();
    const second = await begun(places);
    const turn = one();
    const other = first.place().wait();
    await turn;
    await second.finish();
    expect(freeOf(places, 1)).toBe(1);

    expect(other()).toBeUndefined();
    expect(freeOf(places, 1)).toBe(0);
    await first.finish();
    expect(freeOf(places, 1)).toBe(1);
  });

  test('once its run is over it waits for none, and takes none', async () => {
    const places = createPlaces(1);
    const first = await begun(places);
    const [back, late] = [first.place().wait(), first.place().wait()];
    const second = await begun(places);
    late();
    const turn = back();
    expect(await hasCome(turn)).toBe(false);
    first.place().stop();
    first.place().stop();
    await turn;
    await second.finish();
    expect(freeOf(places, 1)).toBe(1);
    first.place().wait()();
    expect(freeOf(places, 1)).toBe(1);
    await first.finish();

    // One that has its place keeps it to its end: it may take a while to stop.
    const third = await begun(places);
    third.place().stop();
    third.place().wait();
    expect(freeOf(places, 1)).toBe(0);
    await third.finish();
    expect(freeOf(places, 1)).toBe(1);
  });
});

describe('the calls of its tools', () => {
  test('one at work keeps the place, whatever others wait for', async () => {
    const places = createPlaces(1);
    const it = await begun(places);
    const [waiting, working] = [it.place().beginCall(), it.place().beginCall()];
    const back = waiting.wait();
    expect(freeOf(places, 1)).toBe(0);
    expect(working.end()).toBeUndefined();
    expect(freeOf(places, 1)).toBe(1);
    expect(back()).toBeUndefined();
    expect(waiting.end()).toBeUndefined();
    expect(freeOf(places, 1)).toBe(0);
    await it.finish();
  });

  test('begin, begin again and end in their turn', async () => {
    const places = createPlaces(1);
    const it = await begun(places);
    const call = it.place().beginCall();
    call.wait();
    const other = await begun(places);
    // The attempt is over: it waits for nothing, but to go on.
    call.stopWaiting();
    call.stopWaiting();
    const again = call.turn();
    const ended = call.end();
    expect(await hasCome(again)).toBe(false);
    expect(await hasCome(ended)).toBe(false);
    await other.finish();
    await Promise.all([again, ended]);
    expect(call.turn()).toBeUndefined();
    // Over: the logic goes on, in the place.
    expect(freeOf(places, 1)).toBe(0);
    await it.finish();
    expect(freeOf(places, 1)).toBe(1);
  });

  test('a wait ended by stopWaiting is over: its own end changes nothing', async () => {
    const places = createPlaces(1);
    const it = await begun(places);
    const call = it.place().beginCall();
    const stale = call.wait();
    call.stopWaiting();
    call.wait();
    expect(stale()).toBeUndefined();
    expect(freeOf(places, 1)).toBe(1);
    await it.finish();
  });

  test('time passes while a call works or waits for a run, not while it waits for a place', async () => {
    const places = createPlaces(1);
    const it = await begun(places);
    const call = it.place().beginCall();
    const onOver = vi.fn();
    const timer = createPausableTimer(1_000_000, onOver);
    const run = vi.fn(timer.run);
    call.keepTime({ ...timer, run });
    expect(run).toHaveBeenLastCalledWith(true);
    const back = call.wait();
    expect(run).toHaveBeenLastCalledWith(true);
    const other = await begun(places);
    const turn = back();
    expect(run).toHaveBeenLastCalledWith(false);
    await other.finish();
    await turn;
    expect(run).toHaveBeenLastCalledWith(true);
    timer.stop();
    await it.finish();
  });

  test('one the logic did not wait for keeps the place until it is over', async () => {
    const places = createPlaces(1);
    const it = await begun(places);
    const call = it.place().beginCall();
    await it.finish();
    expect(freeOf(places, 1)).toBe(0);
    const back = call.wait();
    expect(freeOf(places, 1)).toBe(1);
    expect(back()).toBeUndefined();
    expect(freeOf(places, 1)).toBe(0);
    expect(call.end()).toBeUndefined();
    expect(freeOf(places, 1)).toBe(1);
  });

  test('or until the run is: a call that hangs keeps no place for good', async () => {
    const places = createPlaces(1);
    const runEnded = Deferred.makeUnsafe<void>();
    const it = await begun(places, Deferred.await(runEnded));
    it.place().beginCall();
    await it.finish();
    // One it begins even later is no different.
    it.place().beginCall();
    expect(freeOf(places, 1)).toBe(0);
    Deferred.doneUnsafe(runEnded, Exit.void);
    await vi.waitFor(() => expect(freeOf(places, 1)).toBe(1));
    it.place().beginCall();
    expect(freeOf(places, 1)).toBe(1);

    const late = await begun(places, Effect.void);
    await late.finish();
    late.place().beginCall();
    await vi.waitFor(() => expect(freeOf(places, 1)).toBe(1));
  });

  test('one that only calls others neither keeps the place nor ends without it', async () => {
    const places = createPlaces(1);
    const it = await begun(places);
    const run = async () => 'ran';
    expect(beginCallWith(run)).toBeUndefined();
    expect(beginCallWith(undefined)).toBeUndefined();
    expect(outerRunOf(run)).toBe(run);
    placeCallsOf(run, it.place());
    const outerRun = outerRunOf(run);
    expect(await outerRun()).toBe('ran');
    const outer = beginCallWith(outerRunOf(outerRun));
    const timer = createPausableTimer(1_000_000, () => {});
    const ran = vi.fn(timer.run);
    outer?.keepTime({ ...timer, run: ran });
    expect(ran).toHaveBeenLastCalledWith(true);
    timer.stop();

    const inner = beginCallWith(run);
    const back = inner?.wait();
    const other = await begun(places);
    void back?.();
    const ended = outer?.end();
    expect(await hasCome(ended)).toBe(false);
    await other.finish();
    await ended;
    expect(inner?.end()).toBeUndefined();
    await it.finish();
    expect(freeOf(places, 1)).toBe(1);
  });
});

test.each([
  1, 2, 3, 4, 5, 6, 7, 8,
])('whatever they do, no place is lost or given twice (seed %i)', async (seed) => {
  const random = randomFrom(seed);
  const limit = random.oneOf([1, 2, 3]);
  const places = createPlaces(limit);
  /** Invocations that do anything but wait, as they see it themselves. */
  const atWork = new Set<object>();
  let peak = 0;
  const pause = () =>
    random.chance(0.5) ? Promise.resolve() : new Promise<void>((resolve) => setImmediate(resolve));

  const one = async () => {
    const it = {};
    const abort = new AbortController();
    let isOver = false;
    const work = async (): Promise<void> => {
      if (isOver) return;
      atWork.add(it);
      peak = Math.max(peak, atWork.size);
      await pause();
    };
    const logic = async (place: Place) => {
      for (let step = random.upTo(4); step >= 0 && !isOver; step--) {
        await work();
        atWork.delete(it);
        if (random.chance(0.4)) {
          const back = place.wait();
          await pause();
          await back();
          continue;
        }
        // Calls at once, whose attempts time out, fail and end while they wait.
        let working = 0;
        await Promise.all(
          Array.from({ length: 1 + random.upTo(2) }, async () => {
            const call = place.beginCall();
            for (let attempt = random.upTo(2); attempt >= 0; attempt--) {
              await call.turn();
              working++;
              await work();
              const waits = Array.from({ length: random.upTo(2) }, () => call.wait());
              if (--working === 0) atWork.delete(it);
              await pause();
              if (random.chance(0.5)) call.stopWaiting();
              else for (const back of waits) await back();
            }
            await call.end();
          }),
        );
      }
      await work();
    };
    const exit = Effect.runPromiseExit(
      withPlace(places, Effect.never, (place) =>
        Effect.promise((signal) => {
          signal.addEventListener('abort', () => {
            isOver = true;
            atWork.delete(it);
            place.stop();
          });
          return logic(place).finally(() => {
            isOver = true;
            atWork.delete(it);
          });
        }),
      ),
      { signal: abort.signal },
    );
    if (random.chance(0.3)) {
      for (let i = random.upTo(12); i > 0; i--) await pause();
      abort.abort();
    }
    return exit;
  };
  const exits = await Promise.all(Array.from({ length: 60 }, one));

  expect(exits.filter((exit) => Exit.isFailure(exit) && !Exit.hasInterrupts(exit))).toEqual([]);
  expect(peak).toBe(limit);
  expect(freeOf(places, limit + 1)).toBe(limit);
});
