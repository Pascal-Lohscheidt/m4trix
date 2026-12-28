import { Deferred, Effect, Exit } from 'effect';

/**
 * The streams that send a plane's events to clients right now, so that a stopping app can wait
 * until they sent the last ones.
 */
export type RunStreams = {
  /** Counts one more; call what it returns, once, when the stream is over. */
  readonly open: () => () => void;
  /** Succeeds once none is open. */
  readonly awaitNone: Effect.Effect<void>;
  /**
   * Says that the plane's runs are over, so nothing more will be published: for the streams that
   * read a channel, which no run's end ends.
   */
  readonly finish: () => void;
  /** Succeeds once `finish` was called. */
  readonly finished: Effect.Effect<void>;
};

export function createRunStreams(): RunStreams {
  let open = 0;
  const waiting = new Set<Deferred.Deferred<void>>();
  const finished = Deferred.makeUnsafe<void>();
  return {
    open: () => {
      open++;
      return () => {
        if (--open > 0) return;
        for (const none of waiting) Deferred.doneUnsafe(none, Exit.void);
        waiting.clear();
      };
    },
    awaitNone: Effect.suspend(() => {
      if (open === 0) return Effect.void;
      const none = Deferred.makeUnsafe<void>();
      waiting.add(none);
      return Deferred.await(none);
    }),
    finish: () => {
      Deferred.doneUnsafe(finished, Exit.void);
    },
    finished: Deferred.await(finished),
  };
}
