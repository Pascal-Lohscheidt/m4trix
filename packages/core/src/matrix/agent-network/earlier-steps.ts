import { isSameJson } from './same-json.js';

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
    readonly left: Array<EarlierStep<T>>;
    readonly all: Array<EarlierStep<T>>;
    hasNew: boolean;
  };
  const lines = new Map<string, Line>();
  for (const step of steps) {
    const line = lines.get(keyOf(step)) ?? { name: step.name, left: [], all: [], hasNew: false };
    lines.set(keyOf(step), line);
    line.left.push(step);
    line.all.push(step);
  }

  const nearest = ({ left, all }: Line, now: Step): number =>
    isSideBySide(all.map(({ it }) => it)) ? -1 : nearestIn(left, now);
  return {
    find: (now) => {
      const line = lines.get(keyOf(now));
      if (!line || line.left.length === 0) return undefined;
      const { left } = line;
      let index = left.findIndex(({ payload }) => isSameJson(payload, now.payload));
      if (index < 0) index = left.findIndex(({ payload }) => payload === undefined);
      const isOther = index < 0;
      if (isOther) index = nearest(line, now);
      const [step] = index < 0 ? [] : left.splice(index, 1);
      if (!step) line.hasNew = true;
      return step && { it: step.it, isOther };
    },
    doubtful: () =>
      [...lines.values()].flatMap(({ name, left, hasNew }) =>
        hasNew && left.length > 0 ? [name] : [],
      ),
  };
}

const keyOf = ({ name, toolCallId }: Step): string => JSON.stringify([name, toolCallId]);

/** Which of `steps` has most in common with `now`: the first one of those, -1 when none has anything. */
function nearestIn(steps: readonly Step[], now: Step): number {
  const shared = steps.map(({ payload }) => sharedFields(payload, now.payload));
  const most = Math.max(...shared);
  return most > 0 ? shared.indexOf(most) : -1;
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
  /** The stored ones, and what counts as one that has another payload. */
  type Stored = { readonly step: Step; isFound: boolean; held?: Held | undefined };
  const lines = new Map<string, Stored[]>();
  for (const step of steps) {
    const line = lines.get(keyOf(step)) ?? [];
    lines.set(keyOf(step), line);
    line.push({ step, isFound: false });
  }
  /** Has `held` take the place of one that is free, if there is any. */
  const hold = (line: readonly Stored[], held: Held): void => {
    const free = line.filter(({ isFound, held }) => !isFound && !held);
    const steps = free.map(({ step }) => step);
    const place = free[Math.max(0, nearestIn(steps, held.now))];
    if (place) place.held = held;
    else held.publish();
  };
  const emit = (now: Step, publish: () => void): void => {
    const line = lines.get(keyOf(now)) ?? [];
    const isSame = ({ step, isFound }: Stored): boolean =>
      !isFound && isSameJson(step.payload, now.payload);
    const same = line.find((it) => isSame(it) && !it.held) ?? line.find(isSame);
    // When this is the stored one, the other one that was taken for it is not.
    const moved = same ? same.held : { now, publish };
    if (same) {
      same.isFound = true;
      same.held = undefined;
    }
    if (moved) hold(line, moved);
  };
  const others = (): string[] =>
    [...lines.values()].flat().flatMap(({ held }) => (held ? [held.now.name] : []));
  return { emit, others };
}
