/** What was begun in a call and must not outlive it (`run` of an agent or tool). */
export type CallScope = {
  /** Aborted once the call is over. */
  readonly signal: () => AbortSignal;
  /** Says that it is over: it returned or failed. */
  readonly end: () => void;
};

/**
 * @internal The scope of one call, named `what` in the reason its signal aborts with. Most calls
 * need none, so there is a signal only once somebody asks for it. The call is also over once
 * `outer` aborts: a tool that timed out may go on for long.
 */
export function createCallScope(what: string, outer?: AbortSignal): CallScope {
  let controller: AbortController | undefined;
  let isOver = false;
  const end = (): void => {
    isOver = true;
    if (!controller) return;
    outer?.removeEventListener('abort', end);
    controller.abort(new Error(`The ${what} that began this run is over`));
  };
  return {
    signal: () => {
      if (!controller) {
        controller = new AbortController();
        if (isOver || outer?.aborted) end();
        else outer?.addEventListener('abort', end, { once: true });
      }
      return controller.signal;
    },
    end,
  };
}
