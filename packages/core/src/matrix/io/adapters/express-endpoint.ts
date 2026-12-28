import type * as Duration from 'effect/Duration';
import type { NetworkLogger } from '../../logger.js';
import { refusalAnswer } from '../expose-errors.js';
import type { ExposedAPI, ExposeRequest } from '../types.js';
import { CANCELLED_BODY, cancelCapable, cancelRequestedRun } from './cancel-request.js';
import { conversationsOf, followedBy } from './conversation-request.js';
import { type ExposedAPISource, handleOf } from './handle-source.js';
import { heartbeatMillis, pipeSSE, SSE_HEADERS } from './sse-writer.js';
import { answerWithoutStream, type StreamSource } from './start-request.js';

/** Minimal Express-like request (compatible with express.Request) */
export type ExpressRequest = {
  on(event: 'close', fn: () => void): void;
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  /** Parsed query string (`req.query`): `?payload=` and `?lastEventId=` are read from it. */
  query?: Record<string, unknown>;
  originalUrl?: string;
  url?: string;
};

/** Options of `ExpressEndpoint.from()`. */
export type ExpressEndpointOptions = {
  /**
   * The run's conversation id for a request. Without it, or for a request that has none
   * (`undefined`, `null`), the run gets a conversation of its own. Do not make an id up: a request
   * that is sent again (`Idempotency-Key`) would be one about another conversation.
   */
  requestToContextId?: (req: ExpressRequest) => string | null | undefined;
  /** The run id for a request. Without it, or for a request that has none, the run gets a new one. */
  requestToRunId?: (req: ExpressRequest) => string | null | undefined;
  /**
   * Interval of the heartbeat comment (`: ping`) that keeps idle streams open through proxies and
   * load balancers. Default `'8 seconds'`; `Infinity` disables it.
   */
  heartbeat?: Duration.Input;
  /** Where stream failures are logged. Defaults to the network's logger (`logger` at setup). */
  logger?: NetworkLogger;
};

/** Minimal Express-like response (compatible with express.Response) */
export type ExpressResponse = {
  setHeader(name: string, value: string | number): void;
  flushHeaders?(): void;
  /** Returns `false` when the socket's buffer is full: the next write waits for `'drain'`. */
  write(chunk: Uint8Array): unknown;
  flush?(): void;
  end(): void;
  status(code: number): ExpressResponse;
  send(body: string): void;
  /** Set by Express once the response started. */
  headersSent?: boolean;
  /** Set by Node once the response is over or its client is gone. */
  destroyed?: boolean;
  /** `'close'` tells when the client disconnects; without `once`, the request's `'close'` does. */
  once?(event: 'drain' | 'close', fn: () => void): unknown;
};

/** Express route handler signature; `next` receives errors from before the stream started. */
export type ExpressHandler = (
  req: ExpressRequest,
  res: ExpressResponse,
  next?: (error?: unknown) => void,
) => void | Promise<void>;

/** The first value of a header or query parameter. */
const first = (value: unknown): string | undefined => {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && v !== '' ? v : undefined;
};

/** The resume position of a reconnect: `Last-Event-ID`, else `?lastEventId=`. */
function lastEventIdOf(req: ExpressRequest): string | undefined {
  const header = first(req.headers?.['last-event-id']);
  if (header) return header;
  const query = first(req.query?.lastEventId);
  if (query) return query;
  const url = req.originalUrl ?? req.url;
  if (!url) return undefined;
  try {
    return new URL(url, 'http://localhost').searchParams.get('lastEventId') || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Adapter for Express. Maps an ExposedAPI, or a function that makes one for the first request, to
 * an Express route handler that streams events as SSE.
 *
 * Every durable event carries an SSE `id:`; a reconnect with `Last-Event-ID` (or
 * `?lastEventId=`) resumes the run instead of starting one (see `registerSSEStream`). Writes wait
 * for `'drain'` when the socket is full, and the handler never rejects: errors before the stream
 * started go to `next` (a 500 without it), errors after it end the stream, that of a run with
 * `m4trix:run.failed` (kind `stream-error`).
 *
 * @example
 * const app = await network.start();
 * const api = app.expose(registerSSEStream({ channel: 'client', auth, triggerEvents: [Ask] }));
 * server.post('/chat', ExpressEndpoint.from(api).handler());
 * // A "Stop" button: `DELETE /chat?runId=...`.
 * server.delete('/chat', ExpressEndpoint.from(api).cancelHandler());
 */
export const ExpressEndpoint = {
  from(
    source: ExposedAPISource,
    options: ExpressEndpointOptions = {},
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
    handler(): ExpressHandler;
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
    conversationHandler(): ExpressHandler;
    /**
     * Stops a run that is still going (a "Stop" button): the one `runId` names in the JSON body
     * (`express.json()`) or the query, or, with a `requestToRunId` of its own, the one that returns
     * (e.g. a route parameter). The run must belong to the principal the handle's `auth` returns;
     * an `auth` without principals must decide by `req.runId`, the run to stop. Answers 200
     * `{ cancelled: true }`, 404 `{ error: 'run_not_found' }` (unknown, not started yet, over, or
     * someone else's), 400 without a run id, and what `auth` denies like `handler()` does. Finds
     * the run in whichever process it goes on (see `app.cancel`).
     */
    cancelHandler(options?: {
      requestToRunId?: (req: ExpressRequest) => string | undefined;
    }): ExpressHandler;
  } {
    const { requestToContextId, requestToRunId } = options;
    const heartbeatMs = heartbeatMillis(options.heartbeat);
    const handle = handleOf(source, 'ExpressEndpoint', options.logger);

    const sendJson = (res: ExpressResponse, status: number, body: string): void => {
      res.setHeader('Content-Type', 'application/json');
      res.status(status).send(body);
    };
    const sendStreamHeaders = (res: ExpressResponse): void => {
      for (const [name, value] of Object.entries(SSE_HEADERS)) res.setHeader(name, value);
    };
    /**
     * Answers a request that failed before its response started. The error is never rethrown: an
     * async handler's rejection would go unhandled in Express 4.
     */
    const sendError = (
      e: unknown,
      what: string,
      res: ExpressResponse,
      next?: (error?: unknown) => void,
    ): void => {
      const refusal = refusalAnswer(e);
      if (refusal?.isJson) {
        sendJson(res, refusal.status, refusal.text);
      } else if (refusal) {
        res.status(refusal.status).send(refusal.text);
      } else if (next) {
        next(e);
      } else {
        handle.logger().error(`[m4trix] ${what} failed:`, e);
        res.status(500).send('Internal Server Error');
      }
    };

    /** A route that answers with the stream which `sourceOf` a handle makes for `what` is asked. */
    const streamRoute = (
      sourceOf: (api: ExposedAPI) => StreamSource,
      what: (req: ExpressRequest) => Pick<ExposeRequest, 'contextId' | 'runId'>,
    ): ExpressHandler => {
      const prepared = handle.prepare(sourceOf);
      return async (req, res, next) => {
        const controller = new AbortController();
        let streaming = false;
        let ended = false;
        // Closed before this handler ended it: the client is gone.
        const onClose = (): void => {
          if (!ended) controller.abort();
        };
        // Not the request's: Node closes that once its body has been read (`express.json()`).
        if (res.once) res.once('close', onClose);
        else req.on('close', onClose);
        // Gone already, while earlier middleware ran: there is no `close` to come.
        if (res.destroyed) onClose();

        const encoder = new TextEncoder();
        /** Resolves once `res` took the chunk, after `'drain'` when its buffer was full. */
        const write = (text: string): Promise<void> => {
          if (controller.signal.aborted) return Promise.resolve();
          const accepted = res.write(encoder.encode(text));
          res.flush?.();
          if (accepted !== false || !res.once) return Promise.resolve();
          return new Promise<void>((resolve) => {
            const done = (): void => {
              controller.signal.removeEventListener('abort', done);
              resolve();
            };
            res.once?.('drain', done);
            controller.signal.addEventListener('abort', done, { once: true });
          });
        };

        try {
          const lastEventId = lastEventIdOf(req);
          const exposeReq = {
            req,
            res,
            signal: controller.signal,
            ...what(req),
            ...(lastEventId !== undefined && { lastEventId }),
          };
          const nothing = (): void => {
            ended = true;
            res.status(204).end();
          };
          const source = await prepared();
          const answer = await answerWithoutStream(source, exposeReq);
          if (answer?.status === 200) {
            ended = true;
            sendStreamHeaders(res);
            res.end();
            return;
          }
          if (answer?.status === 202) {
            ended = true;
            sendJson(res, 202, JSON.stringify(answer.run));
            return;
          }
          if (answer) return nothing();
          await source.createStream(exposeReq, async (stream) => {
            if (stream.isEmpty) return nothing();
            // Only now: until here the request may be refused.
            sendStreamHeaders(res);
            res.flushHeaders?.();
            streaming = true;

            try {
              await pipeSSE(stream, write, {
                heartbeatMs,
                logger: handle.logger(),
                signal: controller.signal,
                meta: exposeReq,
              });
            } finally {
              ended = true;
              res.end();
            }
          });
        } catch (e) {
          if (streaming || res.headersSent) {
            handle.logger().error('[m4trix] SSE request failed after the response started:', e);
            return;
          }
          sendError(e, 'SSE request', res, next);
        }
      };
    };

    return {
      handler: () =>
        streamRoute(
          (api) => api,
          (req) => ({
            contextId: requestToContextId?.(req) ?? undefined,
            runId: requestToRunId?.(req) ?? undefined,
          }),
        ),

      conversationHandler() {
        const contextIdOf = followedBy(requestToContextId, 'ExpressEndpoint');
        return streamRoute(
          (api) => conversationsOf(api, 'ExpressEndpoint'),
          (req) => ({ contextId: contextIdOf(req) }),
        );
      },

      cancelHandler({ requestToRunId: runIdOf } = {}): ExpressHandler {
        const cancellable = handle.prepare((api) => cancelCapable(api, 'ExpressEndpoint'));
        return async (req, res, next) => {
          try {
            await cancelRequestedRun(
              await cancellable(),
              { req, res, contextId: requestToContextId?.(req) ?? undefined },
              runIdOf && (() => runIdOf(req)),
            );
            sendJson(res, 200, JSON.stringify(CANCELLED_BODY));
          } catch (e) {
            sendError(e, 'stop request', res, next);
          }
        };
      },
    };
  },
};
