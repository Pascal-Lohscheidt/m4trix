import { type NetworkLogger, resolveLogger } from '../../logger.js';
import type { ExposedAPI } from '../types.js';

/**
 * The exposed network an endpoint answers requests with, or a function that makes it: it is called
 * for the first request (a stop request, too), and what it returns is kept. When it throws or
 * rejects, so does that request, and the next one tries again.
 */
export type ExposedAPISource = ExposedAPI | (() => ExposedAPI | Promise<ExposedAPI>);

/** @internal The handle of an endpoint, whenever that is made. */
export type EndpointHandle = {
  /**
   * The handle as `prepare` makes it ready for a route. For a handle that is done at once, so what
   * is wrong with it is thrown at setup; for a function's by each request.
   */
  readonly prepare: <A>(prepare: (api: ExposedAPI) => A) => () => Promise<A>;
  /** Where failures are logged: the endpoint's own logger, the handle's, or the console. */
  readonly logger: () => ReturnType<typeof resolveLogger>;
};

/** @internal The handle of `source` for the routes of an `adapter`. */
export function handleOf(
  source: ExposedAPISource,
  adapter: string,
  ownLogger: NetworkLogger | undefined,
): EndpointHandle {
  let logger = resolveLogger(ownLogger);
  const checked = (api: ExposedAPI): ExposedAPI => {
    if (api.protocol !== 'sse') {
      throw new Error(`${adapter}: unsupported protocol "${api.protocol}"`);
    }
    logger = resolveLogger(ownLogger ?? api.logger);
    return api;
  };
  if (typeof source !== 'function') {
    const api = checked(source);
    return {
      prepare: (prepare) => {
        const ready = prepare(api);
        return async () => ready;
      },
      logger: () => logger,
    };
  }

  let kept: Promise<ExposedAPI> | undefined;
  const make = (): Promise<ExposedAPI> => {
    if (kept) return kept;
    kept = Promise.resolve().then(source).then(checked);
    // The next request tries again.
    kept.catch(() => {
      kept = undefined;
    });
    return kept;
  };
  return {
    prepare: (prepare) => async () => prepare(await make()),
    logger: () => logger,
  };
}
