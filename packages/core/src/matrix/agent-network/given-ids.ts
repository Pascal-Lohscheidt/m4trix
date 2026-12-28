import { isChildContext } from './child-context.js';

/** Stores have the ids of runs and conversations in an index, and what fits into one is limited. */
const LONGEST_ID = 255;

/** The ids that a run is given by who starts it. It gets new ones for those that are left out. */
export type GivenIds = { readonly runId?: string; readonly contextId?: string };

/** The id of a child run's conversation was made here: it may be longer. */
const isId = (id: unknown): boolean =>
  typeof id === 'string' && id !== '' && (id.length <= LONGEST_ID || isChildContext(id));

/** Which of `ids` are none, and why. */
export const idProblems = (
  ids: GivenIds,
): ReadonlyArray<{ readonly name: keyof GivenIds; readonly message: string }> =>
  (['runId', 'contextId'] as const)
    .filter((name) => ids[name] !== undefined && !isId(ids[name]))
    .map((name) => ({ name, message: `must be a string of 1 to ${LONGEST_ID} characters` }));

/** Throws when one of `ids` is none. `where`: who starts the run, for the message. */
export function assertGivenIds(ids: GivenIds, where: string): void {
  const [problem] = idProblems(ids);
  if (problem) throw new Error(`${where}: ${problem.name} ${problem.message}`);
}
