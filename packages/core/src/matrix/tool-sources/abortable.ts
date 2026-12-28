/**
 * What `run` gives, or the reason of `signal` as soon as that aborts, whether `run` stops or not.
 * `run` gets a signal of its own, so that what it leaves listening is not kept with the run.
 */
export function abortable<T>(
  signal: AbortSignal,
  run: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const own = new AbortController();
    const onAbort = (): void => {
      reject(signal.reason);
      own.abort(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const running = (async () => run(own.signal))();
    running.then(resolve, reject).then(() => signal.removeEventListener('abort', onAbort));
  });
}
