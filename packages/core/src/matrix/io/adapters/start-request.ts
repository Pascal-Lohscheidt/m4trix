import { acceptsOnlyJson, methodOf, positionOf } from '../request-payload.js';
import type { AcceptedRun, ExposedAPI, ExposeRequest, StreamFactory } from '../types.js';

/** @internal What a route that streams answers its requests with. */
export type StreamSource = {
  readonly createStream: StreamFactory;
  readonly startRun?: ExposedAPI['startRun'];
  readonly authorize?: ExposedAPI['authorize'];
};

/** What a request gets in place of a stream. */
type WithoutStream =
  /** The headers of one, and no more. */
  | { readonly status: 200 }
  /** The run it has begun. */
  | { readonly status: 202; readonly run: AcceptedRun }
  /** It has begun none. */
  | { readonly status: 204 };

/**
 * @internal What to answer a request with that is to get no stream; `undefined` for one that is.
 *
 * A HEAD gets the headers, once `auth` has let it in, and begins nothing: servers give it to the
 * route for GET and drop the body, so its stream would have no reader, and nobody who ends it.
 *
 * One that accepts only JSON begins its run. But one that goes on with a run gets its stream.
 */
export async function answerWithoutStream(
  source: StreamSource,
  req: ExposeRequest,
): Promise<WithoutStream | undefined> {
  if (methodOf(req) === 'HEAD') {
    await source.authorize?.(req);
    return { status: 200 };
  }
  if (!source.startRun || positionOf(req) !== undefined || !acceptsOnlyJson(req)) return undefined;
  const run = await source.startRun(req);
  return run ? { status: 202, run } : { status: 204 };
}
