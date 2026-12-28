import { Deferred, Effect, Exit, Scope, type Semaphore } from 'effect';

/**
 * The place an invocation has among the `concurrency(n)` of its agent. While the invocation waits
 * for a run it began, another one may have the place: else an agent that begins runs in which it is
 * at work itself would wait for itself.
 */
export type Place = {
  /** Gives the place up. Call what it returns, once, when the wait is over. */
  readonly leave: () => Return;
};

/** Succeeds once the invocation may go on. */
type Return = Effect.Effect<void>;

/** Runs `use` once a place is free, and frees it (wherever it is by then) at its end. */
export function withPlace<A, E>(
  permits: Semaphore.Semaphore,
  use: (place: Place) => Effect.Effect<A, E>,
): Effect.Effect<A, E> {
  return Effect.suspend(() => {
    /** What gives the place back; `undefined` while the invocation has none. */
    let held: Scope.Closeable | undefined;
    /** Set while the invocation is in the queue for one: whoever goes on meanwhile waits for it too. */
    let coming: Deferred.Deferred<void> | undefined;
    /** The waits going on: the invocation may wait for several runs at once. */
    let waits = 0;
    let isOver = false;

    const giveBack = Effect.suspend(() => {
      const place = held;
      held = undefined;
      return place ? Scope.close(place, Exit.void) : Effect.void;
    });

    /**
     * Takes a place, unless the invocation has one. It keeps the place once nothing is waited for
     * any more: held on to in a wait, it might be the very one that is waited for. So who goes on
     * during another wait (`Promise.race`) has waited for its turn, but takes nobody's place.
     */
    const take: Effect.Effect<void> = Effect.suspend(() => {
      if (held || isOver) return Effect.void;
      if (coming) return Effect.andThen(Deferred.await(coming), take);
      const place = Scope.makeUnsafe();
      const taken = Deferred.makeUnsafe<void>();
      coming = taken;
      return permits.takeScoped(1).pipe(
        Scope.provide(place),
        Effect.onExit((exit) => {
          coming = undefined;
          const isKept = Exit.isSuccess(exit) && waits === 0 && !isOver;
          if (isKept) held = place;
          // Who waited for it too goes on in this very moment.
          Deferred.doneUnsafe(taken, Exit.void);
          return isKept ? Effect.void : Scope.close(place, Exit.void);
        }),
      );
    });

    const place: Place = {
      leave: () => {
        waits++;
        Effect.runSync(giveBack);
        return Effect.suspend(() => {
          waits--;
          return take;
        });
      },
    };
    return Effect.andThen(take, use(place)).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          isOver = true;
          return giveBack;
        }),
      ),
    );
  });
}
