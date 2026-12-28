import { isChildContext } from './child-context.js';

/** Stores have the ids of runs and conversations in an index, and what fits into one is limited. */
export const LONGEST_ID = 255;

/** What a database does not take in a text, nor a URL: a NUL character, half of a surrogate pair. */
const NO_TEXT = /[\0\p{Surrogate}]/u;
const NOT_TEXT = 'must be well-formed Unicode without NUL characters';

/** Whether a store can hold `id` as text, and an SSE id can say it. */
export const isText = (id: string): boolean => !NO_TEXT.test(id);

/** The ids that a run is given by who starts it. It gets new ones for those that are left out. */
export type GivenIds = {
  readonly runId?: string;
  readonly contextId?: string;
  /** Names the start, not the run. */
  readonly idempotencyKey?: string;
};

/**
 * Why `id` is none, unless it is one. That of the conversation of a child run was made here: it may
 * be longer.
 */
function problemOf(id: unknown): string | undefined {
  if (typeof id !== 'string' || id === '' || (id.length > LONGEST_ID && !isChildContext(id))) {
    return `must be a string of 1 to ${LONGEST_ID} characters`;
  }
  return isText(id) ? undefined : NOT_TEXT;
}

/** Which of `ids` are none, and why. */
export const idProblems = (
  ids: GivenIds,
): ReadonlyArray<{ readonly name: keyof GivenIds; readonly message: string }> =>
  (['runId', 'contextId', 'idempotencyKey'] as const).flatMap((name) => {
    const message = ids[name] === undefined ? undefined : problemOf(ids[name]);
    return message === undefined ? [] : [{ name, message }];
  });

/** Throws when `id`, which `what` says, is none that a store can have in an index. */
export function assertId(id: unknown, what: string): void {
  const problem = problemOf(id);
  if (problem) throw new Error(`${what} ${problem}`);
}

/** Throws when one of `ids` is none. `where`: who starts the run, for the message. */
export function assertGivenIds(ids: GivenIds, where: string): void {
  const [problem] = idProblems(ids);
  if (problem) throw new Error(`${where}: ${problem.name} ${problem.message}`);
}

/**
 * Throws when `contextId` is none, for a conversation that is only read. It may be longer than one
 * that is given to a run: the store may have it from before there was a limit.
 */
export function assertContextId(contextId: unknown, where: string): void {
  const isString = typeof contextId === 'string' && contextId !== '';
  if (isString && isText(contextId)) return;
  throw new Error(`${where}: contextId ${isString ? NOT_TEXT : 'must be a non-empty string'}`);
}
