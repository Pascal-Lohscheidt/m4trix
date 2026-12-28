import { Duration, Effect, Schedule } from 'effect';

/**
 * A durable event's store write is tried this often, waiting `STORE_RETRY_BASE` and then twice as
 * long between tries, before its run fails with kind `store-error`.
 */
export const STORE_WRITE_ATTEMPTS = 3;
export const STORE_RETRY_BASE = Duration.millis(10);

/**
 * Asks the store as often as for a write, for something that a run cannot begin without. Rejects with
 * the last error, or with the first one that comes when nobody `isWanted` to know any more.
 */
export const askStoreAgain = <A>(ask: () => Promise<A>, isWanted: () => boolean): Promise<A> => {
  let failure: { readonly error: unknown } | undefined;
  const attempt = Effect.tryPromise({
    try: ask,
    catch: (error) => {
      failure = { error };
      return error;
    },
  });
  return Effect.runPromise(
    Effect.suspend(() => (failure && !isWanted() ? Effect.fail(failure.error) : attempt)).pipe(
      Effect.retry({
        schedule: Schedule.exponential(STORE_RETRY_BASE),
        times: STORE_WRITE_ATTEMPTS - 1,
        while: isWanted,
      }),
    ),
  );
};
