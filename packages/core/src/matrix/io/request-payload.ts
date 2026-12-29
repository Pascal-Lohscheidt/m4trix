import { isChildContext } from '../agent-network/child-context.js';
import { type GivenIds, idProblems } from '../agent-network/given-ids.js';
import type { ValidationIssue } from '../validation.js';
import {
  ExposeCrossOriginError,
  ExposePayloadTooLargeError,
  ExposeValidationError,
} from './expose-errors.js';
import type { ExposeRequest } from './types.js';

const MALFORMED_JSON: ValidationIssue = { path: '', message: 'Request body is not valid JSON' };
const MALFORMED_QUERY: ValidationIssue = {
  path: '',
  message: 'The payload query parameter is not valid JSON',
};
const NOT_DECLARED: ValidationIssue = {
  path: '',
  message: 'The request body was not read: send it with content-type: application/json',
};

/** @internal Why a client begins no run with `ids`, `at` that place in what it sent. */
export const idIssues = (ids: GivenIds, at = ''): ValidationIssue[] =>
  isChildContext(ids.contextId ?? '')
    ? [
        {
          path: `${at}contextId`,
          message: 'This is the conversation of a child run: only agents go on with it',
        },
      ]
    : idProblems(ids).map(({ name, message }) => ({ path: at + name, message }));

/**
 * @internal Whether a content type is JSON by its media type. Its parameters do not count: a browser
 * sends `text/plain; x=json` to every site without asking (see `assertAskedFor`).
 */
export const isJsonContentType = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  const [mediaType = ''] = value.split(';', 1);
  return /^(application\/json|[^\s/]+\/[^\s/]+\+json)$/i.test(mediaType.trim());
};

/** @internal JSON `text`; empty is `{}`. Malformed JSON is an `ExposeValidationError` (`issue`). */
export function parseJson(text: string, issue: ValidationIssue = MALFORMED_JSON): unknown {
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ExposeValidationError([issue]);
  }
}

/** The query parameter `name` of `url` (absolute or path-only); `undefined` without one. */
function urlParamOf(url: unknown, name: string): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url, 'http://localhost').searchParams.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

type Headers = Record<string, string | string[] | undefined>;
type ExpressLikeRequest = {
  method?: string;
  body?: unknown;
  headers?: Headers;
  query?: Record<string, unknown>;
  originalUrl?: string;
  url?: string;
};

/** The query parameter `name` of an Express request (`req.query`, else its URL). */
function expressParamOf(req: ExpressLikeRequest, name: string): string | undefined {
  const value = req.query?.[name];
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first === 'string') return first;
  return urlParamOf(req.originalUrl ?? req.url, name);
}

/** @internal The query parameter `name` of a request, whichever adapter it came through. */
export function queryParamOf(req: ExposeRequest, name: string): string | undefined {
  const expressReq = req.req as ExpressLikeRequest | undefined;
  return expressReq ? expressParamOf(expressReq, name) : urlParamOf(req.request?.url, name);
}

/**
 * @internal The resume position a reconnect carries: the `Last-Event-ID` header (`EventSource`
 * sends it), or the `lastEventId` query parameter (for polyfills that cannot set headers).
 */
export function lastEventIdOf(request: Request | undefined): string | undefined {
  const header = request?.headers?.get?.('last-event-id');
  return header || urlParamOf(request?.url, 'lastEventId') || undefined;
}

/** @internal That of a request, whichever adapter it came through. */
export const positionOf = (req: ExposeRequest): string | undefined =>
  req.lastEventId || lastEventIdOf(req.request);

/** @internal Aborted once the client of a request is gone. */
export const signalOf = ({ signal, request }: ExposeRequest): AbortSignal | undefined =>
  signal ?? request?.signal;

/** @internal The method of a request, in upper case, whichever adapter it came through. */
export const methodOf = ({ req, request }: ExposeRequest): string =>
  ((req ?? request) as { method?: string } | undefined)?.method?.toUpperCase() ?? 'GET';

/** A header of a request, whichever adapter it came through. */
function headerOf(req: ExposeRequest, name: string): string | undefined {
  const { headers } = (req.req ?? {}) as ExpressLikeRequest;
  const value = headers ? headers[name] : req.request?.headers?.get(name);
  return (Array.isArray(value) ? value[0] : value) ?? undefined;
}

/**
 * @internal The key with which a client may send a request again (`Idempotency-Key`), with or without
 * the quotes that a string has in a header.
 */
export function idempotencyKeyOf(req: ExposeRequest): string | undefined {
  const value = headerOf(req, 'idempotency-key')?.trim();
  const quoted = value?.match(/^"(.*)"$/s)?.[1];
  return quoted === undefined ? value : quoted.replace(/\\(["\\])/g, '$1');
}

/** The media types that a request accepts, in lower case. One with `q=0` is not. */
const acceptedBy = (req: ExposeRequest): string[] =>
  (headerOf(req, 'accept') ?? '').split(',').flatMap((range) => {
    const [type = '', ...parameters] = range.split(';').map((part) => part.trim().toLowerCase());
    const isRefused = parameters.some((parameter) => /^q=0(\.0*)?$/.test(parameter));
    return isRefused ? [] : [type];
  });

/**
 * @internal Whether the client of a request takes JSON and no event stream. One that says nothing, or
 * that it takes anything, gets a stream.
 */
export function acceptsOnlyJson(req: ExposeRequest): boolean {
  const accepted = acceptedBy(req);
  const takes = (...types: string[]): boolean => types.some((type) => accepted.includes(type));
  return takes('application/json', 'application/*') && !takes('text/event-stream', 'text/*', '*/*');
}

/** @internal Whether the client of a request asks for an event stream by its name. */
export const acceptsStream = (req: ExposeRequest): boolean =>
  acceptedBy(req).includes('text/event-stream');

/**
 * @internal Throws `ExposeCrossOriginError` for a request that others can have the browser of a user
 * send, with their cookies: one of a page on another origin that the browser did not ask the server
 * about first (the preflight of CORS), so a GET, and a POST that is not declared as JSON. And an
 * address that the user opens, as a link to it may be from anywhere, also from a mail (`none`). All
 * others are up to what the server answers a preflight. The browser says where a request is from; who
 * does not say it is no browser.
 */
export function assertAskedFor(req: ExposeRequest): void {
  const site = headerOf(req, 'sec-fetch-site');
  const method = methodOf(req);
  const isOpened = headerOf(req, 'sec-fetch-mode') === 'navigate';
  if (isOpened && method === 'GET') throw new ExposeCrossOriginError(OPENED);
  const isFromElsewhere = site === 'cross-site' || site === 'same-site';
  // Another app can open an address with a form too, and that is from no site.
  if (!isFromElsewhere && !(isOpened && site === 'none')) return;
  const type = headerOf(req, 'content-type');
  const isAskedFor =
    !['GET', 'HEAD', 'OPTIONS'].includes(method) &&
    // Whatever middleware makes of the method, a form stays one.
    (type === undefined ? method !== 'POST' : isJsonContentType(type));
  if (!isAskedFor) throw new ExposeCrossOriginError();
}

const OPENED =
  'Opening this address begins no run, as a link to it can come from anybody. Use EventSource, or ' +
  'send a POST with content-type: application/json';

/** How large a request may be that has no `maxBodyBytes`. */
const DEFAULT_MAX_BODY_BYTES = 10_000_000;

/** @internal The option `maxBodyBytes`; throws for one that is no number of bytes. */
export function pickMaxBodyBytes(value: unknown, where: string): number {
  if (value === undefined) return DEFAULT_MAX_BODY_BYTES;
  const isLimit =
    value === Number.POSITIVE_INFINITY || (Number.isInteger(value) && Number(value) > 0);
  if (isLimit) return value as number;
  throw new Error(
    `${where}: maxBodyBytes must be a positive integer or Infinity, got ${String(value)}`,
  );
}

/** Throws `ExposePayloadTooLargeError` for a request that says it has more than that. */
function assertFits(req: ExposeRequest, maxBodyBytes: number): void {
  if (Number(headerOf(req, 'content-length')) > maxBodyBytes) {
    throw new ExposePayloadTooLargeError(maxBodyBytes);
  }
}

/**
 * @internal The body of `request`, of which no more than `maxBodyBytes` are read: a client need not say
 * how much it sends, or may send more than it says. What is left of it is up to the server, as closing
 * it could close the connection before the client has its answer.
 */
export async function readBody(request: Request, maxBodyBytes: number): Promise<string> {
  assertFits({ request }, maxBodyBytes);
  // Without a body, or with one that somebody has read, `text` says so.
  if (!request.body || request.bodyUsed) return request.text();
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) throw new ExposePayloadTooLargeError(maxBodyBytes);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * @internal Extract the JSON payload from an ExposeRequest: a POST with a JSON body; a GET's `?payload=`
 * (URL-encoded JSON, for `EventSource`, which can only GET); Express `req.body` (parsed here when
 * a raw or text body parser left JSON as a string or buffer); else `{}`. Throws
 * `ExposeValidationError` for malformed JSON, and `ExposePayloadTooLargeError`.
 */
export async function extractPayload(req: ExposeRequest, maxBodyBytes: number): Promise<unknown> {
  // Of one that Express has parsed, and of one that is not JSON, all we know is what it says.
  assertFits(req, maxBodyBytes);
  const webRequest = req.request as Request | undefined;
  if (
    webRequest?.method === 'POST' &&
    isJsonContentType(webRequest.headers?.get?.('content-type'))
  ) {
    return parseJson(await readBody(webRequest, maxBodyBytes));
  }
  if (webRequest?.method === 'GET') {
    const query = urlParamOf(webRequest.url, 'payload');
    if (query !== undefined) return parseJson(query, MALFORMED_QUERY);
  }
  const expressReq = req.req as ExpressLikeRequest | undefined;
  if (expressReq?.method?.toUpperCase() === 'GET') {
    const query = expressParamOf(expressReq, 'payload');
    if (query !== undefined) return parseJson(query, MALFORMED_QUERY);
  }
  const body = expressReq?.body;
  if (body != null) {
    const unparsed = typeof body === 'string' || ArrayBuffer.isView(body);
    if (unparsed && isJsonContentType(expressReq?.headers?.['content-type'])) {
      return parseJson(typeof body === 'string' ? body : new TextDecoder().decode(body));
    }
    return body;
  }
  return {};
}

/** True when `headers` announce a body. */
const announceBody = (headers: Headers = {}): boolean =>
  Number(headers['content-length'] ?? 0) > 0 || headers['transfer-encoding'] !== undefined;

/** True when no parser of Express made anything of the body it left as `body`. */
const isUnparsed = (body: unknown): boolean =>
  body == null ||
  typeof body === 'string' ||
  ArrayBuffer.isView(body) ||
  (typeof body === 'object' && Object.keys(body).length === 0);

/**
 * @internal Throws `ExposeValidationError` for a POST whose body nobody read as JSON, because
 * its content type does not say so. Without that a client is told which fields are missing, all of
 * which it sent; or, when none is required, not even that.
 */
export async function assertReadAsJson(req: ExposeRequest, maxBodyBytes: number): Promise<void> {
  const webRequest = req.request as Request | undefined;
  const { method, headers, body } = (req.req ?? {}) as ExpressLikeRequest;
  const isLeftOut =
    webRequest?.method === 'POST'
      ? !isJsonContentType(webRequest.headers.get('content-type')) &&
        (webRequest.bodyUsed || (await readBody(webRequest, maxBodyBytes)).trim() !== '')
      : method === 'POST' &&
        !isJsonContentType(headers?.['content-type']) &&
        announceBody(headers) &&
        isUnparsed(body);
  if (isLeftOut) throw new ExposeValidationError([NOT_DECLARED]);
}
