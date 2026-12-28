/**
 * What becomes of an agent that was at work when its process crashed, in the process that carries
 * the run on (see `AgentBuilder.afterCrash`).
 */
export type AfterCrash = 'rerun' | 'continue' | 'fail';

const MODES: ReadonlyArray<string> = ['rerun', 'continue', 'fail'] satisfies AfterCrash[];

/** @internal Throws for anything else. */
export function assertAfterCrash(mode: unknown): asserts mode is AfterCrash {
  if (typeof mode === 'string' && MODES.includes(mode)) return;
  throw new Error(
    `AgentBuilder.afterCrash: takes 'rerun', 'continue' or 'fail', got ${JSON.stringify(mode)}`,
  );
}
