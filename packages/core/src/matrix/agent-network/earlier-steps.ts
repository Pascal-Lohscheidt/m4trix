import { isSameJson, jsonKey } from './same-json.js';

/** What an agent, or a tool that it calls, does with an event: emits it, asks it or begins a run with it. */
export type Step = {
  /** The name of the event. */
  readonly name: string;
  /** Of the call in which a tool does it. What each call does is looked for by itself. */
  readonly toolCallId: string | undefined;
  /** That of the event, as JSON; `undefined` when nobody knows it. */
  readonly payload: unknown;
};

/** A step that a process before this one has taken. */
export type EarlierStep<T> = Step & { readonly it: T };

/** An earlier step that is the one an agent takes now. */
export type FoundStep<T> = {
  readonly it: T;
  /** The event says something else than this time. */
  readonly isOther: boolean;
};

/**
 * The steps of one kind that an invocation has taken in the processes before this one, each to be
 * found once.
 *
 * The logic that takes them again may come to them in another order: what it had waited for is there
 * at once now. So the one with the same payload is found, wherever that is. Else a part of the payload
 * comes out differently each time, such as the time: then it is the one that has most in common with
 * it. When there is none of those either, the step is a new one: the answer to another question is
 * worse than a question that is asked twice.
 */
export type EarlierSteps<T> = {
  readonly find: (now: Step) => FoundStep<T> | undefined;
  /** The events of which a step was new, although one is left that nobody has found. */
  readonly doubtful: () => readonly string[];
};

export function createEarlierSteps<T>(
  steps: ReadonlyArray<EarlierStep<T>>,
  /**
   * Whether some of `line`, all the steps with one event, were under way at the same time. What two of
   * those have in common says nothing then: so only one with the same payload is found.
   */
  isSideBySide: (line: readonly T[]) => boolean = () => false,
): EarlierSteps<T> {
  type Line = {
    readonly name: string;
    readonly steps: Places<EarlierStep<T>>;
    readonly areSideBySide: () => boolean;
    hasNew: boolean;
  };
  const lines = new Map<string, Line>();
  for (const [key, line] of linesOf(steps)) {
    let areSideBySide: boolean | undefined;
    lines.set(key, {
      name: (line[0] as Step).name,
      steps: createPlaces(line),
      areSideBySide: () => {
        areSideBySide ??= isSideBySide(line.map(({ it }) => it));
        return areSideBySide;
      },
      hasNew: false,
    });
  }

  const nearest = ({ steps, areSideBySide }: Line, now: Step): Place<EarlierStep<T>> | undefined =>
    areSideBySide() ? undefined : nearestIn(steps.free(), now);
  return {
    find: (now) => {
      const line = lines.get(keyOf(now));
      if (!line?.steps.free()[0]) return undefined;
      const same =
        line.steps.with(now.payload).find(isFree) ?? line.steps.with(undefined).find(isFree);
      const place = same ?? nearest(line, now);
      if (!place) {
        line.hasNew = true;
        return undefined;
      }
      place.isTaken = true;
      return { it: place.step.it, isOther: !same };
    },
    doubtful: () =>
      [...lines.values()].flatMap(({ name, steps, hasNew }) =>
        hasNew && steps.free()[0] ? [name] : [],
      ),
  };
}

const keyOf = ({ name, toolCallId }: Step): string => JSON.stringify([name, toolCallId]);

const linesOf = <S extends Step>(steps: readonly S[]): Map<string, S[]> => {
  const lines = new Map<string, S[]>();
  for (const step of steps) {
    const line = lines.get(keyOf(step)) ?? [];
    lines.set(keyOf(step), line);
    line.push(step);
  }
  return lines;
};

/* ─── The steps with one event ─── */

type Place<S extends Step> = { readonly step: S; isTaken: boolean };
const isFree = ({ isTaken }: { readonly isTaken: boolean }): boolean => !isTaken;

/**
 * With how many of the free ones a step is compared, field by field. An agent may take thousands, and
 * nothing else goes on in the process meanwhile. It comes to them in much the same order again, so the
 * one with most in common is among the first.
 */
const COMPARED = 50;

/** Steps with one event, in their order. A place that is taken is never free again. */
type Places<S extends Step> = {
  /** Those with that payload, the taken ones as well. */
  readonly with: (payload: unknown) => ReadonlyArray<Place<S>>;
  /** The first ones that are free. */
  readonly free: () => ReadonlyArray<Place<S>>;
};

function createPlaces<S extends Step>(steps: readonly S[]): Places<S> {
  const places = steps.map((step): Place<S> => ({ step, isTaken: false }));
  const byPayload = new Map<string, Array<Place<S>>>();
  for (const place of places) {
    const key = jsonKey(place.step.payload);
    const same = byPayload.get(key) ?? [];
    byPayload.set(key, same);
    same.push(place);
  }
  /** All before it are taken. */
  let first = 0;
  return {
    with: (payload) => byPayload.get(jsonKey(payload)) ?? [],
    free: () => {
      while (places[first]?.isTaken) first++;
      const free: Array<Place<S>> = [];
      for (let i = first; i < places.length && free.length < COMPARED; i++) {
        const place = places[i] as Place<S>;
        if (!place.isTaken) free.push(place);
      }
      return free;
    },
  };
}

/** Which of `places` has most in common with `now`: the first one of those, if any has something. */
function nearestIn<S extends Step>(
  places: ReadonlyArray<Place<S>>,
  now: Step,
): Place<S> | undefined {
  const shared = places.map(({ step }) => sharedFields(step.payload, now.payload));
  const most = Math.max(...shared);
  return most > 0 ? places[shared.indexOf(most)] : undefined;
}

/** How many fields two payloads have in common. */
function sharedFields(one: unknown, other: unknown): number {
  if (!isObject(one) || !isObject(other)) return 0;
  return Object.keys(one).filter((key) => key in other && isSameJson(one[key], other[key])).length;
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

/**
 * The same for emits. Nobody waits for one: so it may turn out later which of the stored ones it was, and
 * one with another payload takes the place of any. `emit` publishes what the log does not have, by
 * `publish`.
 */
export function createEarlierEmits(steps: readonly Step[]): {
  readonly emit: (now: Step, publish: () => void) => void;
  /** The events of which one says something else this time than what is stored, which counts. */
  readonly others: () => readonly string[];
} {
  type Held = { readonly now: Step; readonly publish: () => void };
  const lines = new Map([...linesOf(steps)].map(([key, line]) => [key, createPlaces(line)]));
  /** What counts as one that has another payload, by the place that it has taken. */
  const heldIn = new Map<Place<Step>, Held>();
  const isFound = new Set<Place<Step>>();
  /** Has `held` take a place that is free, if there is any. */
  const hold = (line: Places<Step>, held: Held): void => {
    const free = line.free();
    const place = nearestIn(free, held.now) ?? free[0];
    if (!place) {
      held.publish();
      return;
    }
    place.isTaken = true;
    heldIn.set(place, held);
  };
  const emit = (now: Step, publish: () => void): void => {
    const line = lines.get(keyOf(now));
    if (!line) {
      publish();
      return;
    }
    const same = line.with(now.payload);
    const place = same.find(isFree) ?? same.find((it) => !isFound.has(it));
    if (!place) {
      hold(line, { now, publish });
      return;
    }
    place.isTaken = true;
    isFound.add(place);
    // When this is the stored one, the other one that was taken for it is not.
    const moved = heldIn.get(place);
    heldIn.delete(place);
    if (moved) hold(line, moved);
  };
  const others = (): string[] => [...heldIn.values()].map(({ now }) => now.name);
  return { emit, others };
}
