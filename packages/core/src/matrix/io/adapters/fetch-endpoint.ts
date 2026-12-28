import type * as Duration from 'effect/Duration';
import type { NetworkLogger } from '../../logger.js';
import { refusalAnswer } from '../expose-errors.js';
import type { ExposedAPI, ExposedStream, ExposeRequest } from '../types.js';
import { CANCELLED_BODY, cancelCapable, cancelRequestedRun } from './cancel-request.js';
import { conversationsOf, followedBy } from './conversation-request.js';
import { type ExposedAPISource, handleOf } from './handle-source.js';
import { heartbeatMillis, pipeSSE, SSE_HEADERS } from './sse-writer.js';
import { answerWithoutStream, type StreamSource } from './start-request.js';

/** A route as every web-standard server takes one. */
export type FetchHandler = (request: Request) => Promise<Response>;

/** Options of `FetchEndpoint.from()`. */
export type FetchEndpointOptions = {
  /**
   * The run's conversation id for a request. Without it, or for a request that has none
   * (`undefined`, `null`), the run gets a conversation of its own. Do not make an id up: a request
   * that is sent again (`Idempotency-Key`) would be one about another conversation.
   */
  requestToContextId?: (request: Request) => string | null | undefined;
  /** The run id for a request. Without it, or for a request that has none, the run gets a new one. */
  requestToRunId?: (request: Request) => string | null | undefined;
  /**
   * Interval of the heartbeat comment (`: ping`) that keeps idle streams open through proxies and
   * load balancers. Default `'8 seconds'`; `Infinity` disables it.
   */
  heartbeat?: Duration.Input;
  /** Where stream failures are logged. Defaults to the network's logger (`logger` at setup). */
  logger?: NetworkLogger;
  /**
   * For a host that may stop a function once it has answered (serverless): it is given a promise for
   * what goes on after that, and has to keep the function alive until that is resolved. That is the
   * run, when its client has left or was answered with a 202, until it is over and its end is stored
   * and traced. The promise never rejects. A server that goes on by itself needs none.
   *
   * ```ts
   * waitUntil: (work) => after(() => work), // `after` of `next/server`
   * waitUntil, // of `@vercel/functions` or `cloudflare:workers`
   * ```
   */
  waitUntil?: (work: Promise<unknown>) => void;
};

/** @internal The response for a request `expose()` refused; rethrows any other error. */
export function refusal(e: unknown): Response {
  const answer = refusalAnswer(e);
  if (!answer) throw e;
  const { status, text, isJson } = answer;
  return new Response(text, {
    status,
    ...(isJson && { headers: { 'Content-Type': 'application/json' } }),
  });
}

/**
 * Settles like `writing`, or rejects once `signal` aborts: a body that nobody reads any more may take
 * nothing, and not say so.
 */
const unlessAborted = (writing: Promise<void>, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const giveUp = (): void => reject(signal.reason);
    if (signal.aborted) giveUp();
    signal.addEventListener('abort', giveUp, { once: true });
    writing.then(resolve, reject).finally(() => signal.removeEventListener('abort', giveUp));
  });

/**
 * Makes a route of an exposed network that streams its events as SSE: a function from a `Request`
 * to a `Response`, for Next.js (App Router), Hono, Bun, Deno, Cloudflare Workers and every other
 * server that takes one. Use it for both GET and POST; POST with a JSON body is recommended for
 * the start event's payload (GET takes it as `?payload=`).
 *
 * Every durable event carries an SSE `id:`; a reconnect with `Last-Event-ID` (or
 * `?lastEventId=`) resumes the run instead of starting one (see `registerSSEStream`).
 *
 * @example
 * const api = network.expose(registerSSEStream({ channel: 'client', auth, triggerEvents: [Ask] }));
 * const handler = FetchEndpoint.from(api, {
 *   requestToContextId: (req) => req.headers.get('x-conversation-id'),
 * }).handler();
 * export const GET = handler;
 * export const POST = handler;
 *
 * // A "Stop" button: `DELETE /api/chat?runId=...`.
 * export const DELETE = FetchEndpoint.from(api).cancelHandler();
 *
 * // An app that is started for the first request.
 * const lazy = FetchEndpoint.from(async () => (await network.start()).expose(registerSSEStream()));
 */
export const FetchEndpoint = {
  from(
    source: ExposedAPISource,
    options: FetchEndpointOptions = {},
  ): {
    /**
     * Streams a run as SSE: a new one, the one a reconnecting client resumes, or that of an earlier
     * request with the same `Idempotency-Key` (see `idempotencyKey` of `registerSSEStream`). A 204
     * when `onRequest` began none.
     *
     * A request that begins a run and accepts JSON but no event stream (`Accept: application/json`)
     * is answered as soon as the run has begun: a 202 with an `AcceptedRun`, `{ runId, contextId,
     * lastEventId }`. Its events are on the stream of the conversation (`conversationHandler()`).
     * This needs an app: on a handle of `network.expose` it is a 406.
     */
    handler(): FetchHandler;
    /**
     * Follows a conversation as SSE: what happens in it from now on, or after the `Last-Event-ID` of
     * a client that comes back, whoever starts the runs in it. It has the events that the streams of
     * its runs have, with the same ids, and goes on until the client leaves or the app stops. Use it
     * for GET, and give `from()` a `requestToContextId`: it says which conversation. It never starts
     * a run. While a client follows, the runs in the conversation have a reader (see
     * `reconnectWindow`).
     *
     * Answers a 404 `{ error: 'position_not_found' }` when the conversation does not have that event,
     * or does not have it any more (load it again), a 404 `{ error: 'conversation_not_found' }` for
     * that of a child run, a 400 without an id, and what `auth` denies like `handler()` does. Shows
     * the runs of this process as they go on; those of another one with the next event of this one.
     */
    conversationHandler(): FetchHandler;
    /**
     * Stops a run that is still going (a "Stop" button): the one `runId` names in the JSON body or
     * the query, or, with a `requestToRunId` of its own, the one that returns (e.g. from the
     * path). The run must belong to the principal the handle's `auth` returns; an `auth` without
     * principals must decide by `req.runId`, the run to stop. Answers 200 `{ cancelled: true }`,
     * 404 `{ error: 'run_not_found' }` (unknown, not started yet, over, or someone else's), 400
     * without a run id, and what `auth` denies like `handler()` does. Finds the run in whichever
     * process it goes on (see `app.cancel`).
     */
    cancelHandler(options?: {
      requestToRunId?: (request: Request) => string | undefined;
    }): FetchHandler;
  } {
    const { requestToContextId, requestToRunId, waitUntil } = options;
    const heartbeatMs = heartbeatMillis(options.heartbeat);
    const handle = handleOf(source, 'FetchEndpoint', options.logger);

    /** A route that answers with the stream which `sourceOf` a handle makes for `what` is asked. */
    const streamRoute = (
      sourceOf: (api: ExposedAPI) => StreamSource,
      what: (request: Request) => Pick<ExposeRequest, 'contextId' | 'runId'>,
    ): FetchHandler => {
      const prepared = handle.prepare(sourceOf);
      return async (request) => {
        const client = new AbortController();
        /** The client is gone: the server aborts the signal of the request, or cancels the body. */
        const leave = (): void => client.abort();
        if (request.signal?.aborted) leave();
        else request.signal?.addEventListener('abort', leave, { once: true });

        try {
          const req = { request, signal: client.signal, waitUntil, ...what(request) };
          const source = await prepared();
          const answer = await answerWithoutStream(source, req);
          if (answer?.status === 200) return new Response(null, { headers: SSE_HEADERS });
          if (answer?.status === 202) return Response.json(answer.run, { status: 202 });
          if (answer) return new Response(null, { status: 204 });
          const logger = handle.logger();
          const encoder = new TextEncoder();
          const { readable, writable } = new TransformStream<Uint8Array>();
          const writer = writable.getWriter();
          writer.closed.catch(leave);
          /** Fails once nobody reads the body any more, before `closed` does. */
          const write = async (text: string): Promise<void> => {
            try {
              await unlessAborted(writer.write(encoder.encode(text)), client.signal);
            } catch (error) {
              leave();
              throw error;
            }
          };

          // Signal that the consumer callback has been entered (auth passed, stream ready)
          let consumerStarted!: (stream: ExposedStream) => void;
          const started = new Promise<ExposedStream>((resolve) => {
            consumerStarted = resolve;
          });

          const streamDone = source.createStream(req, async (stream) => {
            consumerStarted(stream);
            if (stream.isEmpty) return;
            try {
              await pipeSSE(stream, write, {
                heartbeatMs,
                logger,
                signal: client.signal,
                meta: req,
              });
            } finally {
              // Closing fails once the client is gone: nothing left to close.
              await unlessAborted(writer.close(), client.signal).catch(() => {});
            }
          });

          // Race: consumer starts (auth passed) vs. createStream rejects (auth failed)
          const stream = await Promise.race([started, streamDone]);
          if (stream?.isEmpty) return new Response(null, { status: 204 });

          // Auth passed. Stream is being written in the background; a failure from here on
          // cannot change the response any more.
          streamDone.catch((error: unknown) => {
            logger.error('[m4trix] SSE request failed after the response started:', error);
          });

          return new Response(readable, { headers: SSE_HEADERS });
        } catch (e) {
          return refusal(e);
        }
      };
    };

    return {
      handler: () =>
        streamRoute(
          (api) => api,
          (request) => ({
            contextId: requestToContextId?.(request) ?? undefined,
            runId: requestToRunId?.(request) ?? undefined,
          }),
        ),

      conversationHandler() {
        const contextIdOf = followedBy(requestToContextId, 'FetchEndpoint');
        return streamRoute(
          (api) => conversationsOf(api, 'FetchEndpoint'),
          (request) => ({ contextId: contextIdOf(request) }),
        );
      },

      cancelHandler({ requestToRunId: runIdOf } = {}): FetchHandler {
        const cancellable = handle.prepare((api) => cancelCapable(api, 'FetchEndpoint'));
        return async (request: Request) => {
          try {
            await cancelRequestedRun(
              await cancellable(),
              { request, contextId: requestToContextId?.(request) ?? undefined },
              runIdOf && (() => runIdOf(request)),
            );
            return Response.json(CANCELLED_BODY);
          } catch (e) {
            return refusal(e);
          }
        };
      },
    };
  },
};
