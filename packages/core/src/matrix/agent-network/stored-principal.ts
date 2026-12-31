import { Result } from 'effect';
import { letGoOfTimer } from '../duration.js';
import type { Principal } from '../principal.js';
import { plainJsonOf } from './stored-payload.js';
import { FIRST_WAIT_MS, LONGEST_TRY_MS, LONGEST_WAIT_MS, PATIENCE_MS } from './tree-attempts.js';

/**
 * The principal of a run in the store: its `id`, and what the app wants to have kept of it. Another
 * process that gets the run makes the principal of that again.
 */

/** What is stored of a principal besides its `id`: what `recovery.keep` returned. Plain JSON. */
export type KeptClaims = { readonly [claim: string]: unknown };

/** What `recovery.principal` is told besides the `id`. */
export type StoredPrincipal = {
  /**
   * What `recovery.keep` returned when the run began. `undefined` when that was nothing, and for runs
   * that began before your app had a `keep`.
   */
  readonly kept: KeptClaims | undefined;
  /** The run that is to go on. With runs that agents began in it, it is the outermost. */
  readonly runId: string;
  readonly contextId: string;
};

/** Finds the principal with an id, for what is known only from the store. `undefined`: it is gone. */
export type PrincipalOf = (id: string, stored: StoredPrincipal) => Promise<Principal | undefined>;

/** See `RecoveryOptions.keep`. */
export type KeepClaims = (principal: Principal) => KeptClaims | undefined;

/** What `keep` wants to have stored of `principal`. Throws for what is no plain JSON object. */
export function keptOf(
  keep: KeepClaims | undefined,
  principal: Principal | undefined,
): KeptClaims | undefined {
  const kept: unknown = principal && keep?.(principal);
  if (kept === undefined) return undefined;
  const json = plainJsonOf(kept);
  if (Result.isFailure(json)) {
    const { path, what } = json.failure;
    throw new Error(
      'recovery.keep: what it returns is stored as JSON, and this is not plain JSON: ' +
        `${what}${path === '' ? '' : ` at ${path}`}`,
    );
  }
  if (typeof kept !== 'object' || kept === null || Array.isArray(kept)) {
    throw new Error(
      `recovery.keep must return an object, such as { userId }, got ${JSON.stringify(kept)}`,
    );
  }
  return json.success as KeptClaims;
}

/**
 * The answer of `ask`, which is asked again when it fails, for 5 minutes: `why` says then what the
 * matter is. `undefined` when nobody needs it any more.
 */
export async function askForPrincipal(
  ask: () => Promise<Principal | undefined>,
  own: {
    /** Whether nobody needs the answer any more, and what resolves then. */
    readonly isOver: () => boolean;
    readonly over: Promise<unknown>;
    /** Called with the first error only. */
    readonly onFailed: (error: unknown) => void;
  },
): Promise<{ readonly principal?: Principal | undefined; readonly why?: string } | undefined> {
  const { isOver, over, onFailed } = own;
  let wake = (): void => {};
  void over.then(() => wake());
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      letGoOfTimer(timer);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  let waitMs = FIRST_WAIT_MS;
  let triedMs = 0;
  for (;;) {
    const begunAt = Date.now();
    try {
      const principal = await ask();
      return isOver() ? undefined : { principal };
    } catch (error) {
      if (isOver()) return undefined;
      if (triedMs === 0) onFailed(error);
      triedMs += Math.min(Math.max(0, Date.now() - begunAt), LONGEST_TRY_MS);
      if (triedMs >= PATIENCE_MS) {
        const what = error instanceof Error ? error.message : String(error);
        return { why: `its principal could not be found for 5 minutes: ${what}` };
      }
      await pause(waitMs);
      if (isOver()) return undefined;
      triedMs += waitMs;
      waitMs = Math.min(waitMs * 2, LONGEST_WAIT_MS);
    }
  }
}
