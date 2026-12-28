import type { RunErrorKind } from './agent-network/run-lifecycle.js';

/**
 * Where a network reports what your code is not told otherwise: wiring smells, refused publishes,
 * store and tracer failures, stream errors, and failures of runs that nobody waits for. Only `warn`
 * is required; `error` falls back to `warn`, and `debug` / `info` are dropped when missing.
 * `console`, pino, winston and most leveled loggers fit as they are.
 */
export type NetworkLogger = {
  debug?(message: string, data?: unknown): void;
  info?(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  /**
   * `data` is the error. With `about`, it is that of an agent or a run that no code of yours gets: a
   * run failed that a request or a `publish` began, or whose outcome nobody has asked for, or an
   * agent did and the run goes on or had completed before.
   */
  error?(message: string, data?: unknown, about?: LoggedFailure): void;
};

/** Where a failure happened that a `NetworkLogger` gets, for the fields of a log entry. */
export type LoggedFailure = {
  readonly runId: string;
  readonly contextId: string;
  /** The agent that failed; absent when it was none, e.g. for a timeout. */
  readonly agentId?: string;
  /** Why the run failed, or would have. */
  readonly kind: RunErrorKind;
};

const toConsole =
  (write: (...args: unknown[]) => void) =>
  (message: string, ...data: unknown[]): void =>
    write(message, ...data.filter((value) => value !== undefined));

/** The default logger: `console.debug` / `info` / `warn` / `error`. */
export const consoleNetworkLogger: Required<NetworkLogger> = {
  debug: toConsole((...args) => console.debug(...args)),
  info: toConsole((...args) => console.info(...args)),
  warn: toConsole((...args) => console.warn(...args)),
  error: toConsole((...args) => console.error(...args)),
};

/**
 * @internal `logger` with every level, `error` falling back to `warn`. A logger that throws is
 * ignored for that call: logging never fails the network.
 */
export function resolveLogger(
  logger: NetworkLogger = consoleNetworkLogger,
): Required<NetworkLogger> {
  const call =
    (pick: (l: NetworkLogger) => NetworkLogger['error']) =>
    (message: string, ...data: [data?: unknown, about?: LoggedFailure]): void => {
      try {
        pick(logger)?.call(logger, message, ...data);
      } catch {
        // A failing logger must not fail what it reports on.
      }
    };
  return {
    debug: call((l) => l.debug),
    info: call((l) => l.info),
    warn: call((l) => l.warn),
    error: call((l) => l.error ?? l.warn),
  };
}
