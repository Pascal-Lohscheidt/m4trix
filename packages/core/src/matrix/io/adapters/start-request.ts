import { acceptsOnlyJson, positionOf } from '../request-payload.js';
import type { AcceptedRun, ExposedAPI, ExposeRequest, StreamFactory } from '../types.js';

/** @internal What a route that streams answers its requests with. */
export type StreamSource = {
  readonly createStream: StreamFactory;
  readonly startRun?: ExposedAPI['startRun'];
};

/**
 * @internal Begins the run of a request that accepts no stream, and resolves with what to answer: a
 * 202, or a 204 when it began none. `undefined` for a request that is to get its stream, as one does
 * that goes on with a run.
 */
export async function startWithoutStream(
  source: StreamSource,
  req: ExposeRequest,
): Promise<
  { readonly status: 202; readonly run: AcceptedRun } | { readonly status: 204 } | undefined
> {
  if (!source.startRun || positionOf(req) !== undefined || !acceptsOnlyJson(req)) return undefined;
  const run = await source.startRun(req);
  return run ? { status: 202, run } : { status: 204 };
}
