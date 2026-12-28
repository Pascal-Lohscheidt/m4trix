import { Deferred, Effect, Exit } from 'effect';

/**
 * The streams that send a plane's events to clients right now: a stopping app waits until they sent
 * the last ones, and a run goes on without one only for a while.
 */
export type RunStreams = {
  /** Counts one more, of the run `runId` or of a channel; call what it returns, once, when it is over. */
  readonly open: (runId?: string) => () => void;
  /** Succeeds once none is open. */
  readonly awaitNone: Effect.Effect<void>;
  /**
   * Succeeds once the run `runId` had no stream for `millis`. For who began the run: only one can
   * wait for it.
   */
  readonly awaitAbandoned: (runId: string, millis: number) => Effect.Effect<void>;
  /**
   * Says that the plane's runs are over, so nothing more will be published: for the streams that
   * read a channel, which no run's end ends.
   */
  readonly finish: () => void;
  /** Succeeds once `finish` was called. */
  readonly finished: Effect.Effect<void>;
};

/** The longest a timer can wait, more than three weeks. Whatever is longer never ends. */
const LONGEST_TIMEOUT = 2 ** 31 - 1;

export function createRunStreams(): RunStreams {
  let open = 0;
  const waiting = new Set<Deferred.Deferred<void>>();
  const finished = Deferred.makeUnsafe<void>();
  /** How many streams each run has that has one. */
  const ofRun = new Map<string, number>();
  /** Who waits until a run has none, told whenever their number changes. */
  const watching = new Map<string, () => void>();
  const count = (runId: string, delta: number): void => {
    const streams = (ofRun.get(runId) ?? 0) + delta;
    if (streams > 0) ofRun.set(runId, streams);
    else ofRun.delete(runId);
    watching.get(runId)?.();
  };
  return {
    open: (runId) => {
      open++;
      if (runId !== undefined) count(runId, 1);
      return () => {
        if (runId !== undefined) count(runId, -1);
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
    awaitAbandoned: (runId, millis) =>
      Effect.callback((resume) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = (): void => {
          clearTimeout(timer);
          watching.delete(runId);
        };
        const watch = (): void => {
          clearTimeout(timer);
          if (ofRun.has(runId)) return;
          const whenOver = (): void => {
            if (millis > LONGEST_TIMEOUT) {
              watch();
              return;
            }
            stop();
            resume(Effect.void);
          };
          timer = setTimeout(whenOver, Math.min(millis, LONGEST_TIMEOUT));
        };
        watching.set(runId, watch);
        watch();
        return Effect.sync(stop);
      }),
    finish: () => {
      Deferred.doneUnsafe(finished, Exit.void);
    },
    finished: Deferred.await(finished),
  };
}
