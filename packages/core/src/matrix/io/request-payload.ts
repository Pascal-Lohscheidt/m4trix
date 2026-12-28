import type { ValidationIssue } from '../validation.js';
import { ExposeValidationError } from './expose-errors.js';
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

/** @internal Why no run begins from outside: the conversation at `path` is that of a child run. */
export const ofChildRun = (path: string): ValidationIssue => ({
  path,
  message: 'This is the conversation of a child run: only agents go on with it',
});

/** @internal */
export const isJsonContentType = (value: unknown): boolean =>
  typeof value === 'string' && value.toLowerCase().includes('json');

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
 * @internal Extract the JSON payload from an ExposeRequest: a POST with a JSON body; a GET's `?payload=`
 * (URL-encoded JSON, for `EventSource`, which can only GET); Express `req.body` (parsed here when
 * a raw or text body parser left JSON as a string or buffer); else `{}`. Throws
 * `ExposeValidationError` for malformed JSON.
 */
export async function extractPayload(req: ExposeRequest): Promise<unknown> {
  const webRequest = req.request as Request | undefined;
  if (
    webRequest?.method === 'POST' &&
    isJsonContentType(webRequest.headers?.get?.('content-type'))
  ) {
    return parseJson(await webRequest.text());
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
export async function assertReadAsJson(req: ExposeRequest): Promise<void> {
  const webRequest = req.request as Request | undefined;
  const { method, headers, body } = (req.req ?? {}) as ExpressLikeRequest;
  const isLeftOut =
    webRequest?.method === 'POST'
      ? !isJsonContentType(webRequest.headers.get('content-type')) &&
        (webRequest.bodyUsed || (await webRequest.text()).trim() !== '')
      : method === 'POST' &&
        !isJsonContentType(headers?.['content-type']) &&
        announceBody(headers) &&
        isUnparsed(body);
  if (isLeftOut) throw new ExposeValidationError([NOT_DECLARED]);
}
