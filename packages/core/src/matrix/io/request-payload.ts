import type { ValidationIssue } from '../validation.js';
import { ExposeValidationError } from './expose-errors.js';
import type { ExposeRequest } from './types.js';

const MALFORMED_JSON: ValidationIssue = { path: '', message: 'Request body is not valid JSON' };
const MALFORMED_QUERY: ValidationIssue = {
  path: '',
  message: 'The payload query parameter is not valid JSON',
};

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

type ExpressLikeRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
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
    const unparsed = typeof body === 'string' || body instanceof Uint8Array;
    if (unparsed && isJsonContentType(expressReq?.headers?.['content-type'])) {
      return parseJson(typeof body === 'string' ? body : new TextDecoder().decode(body));
    }
    return body;
  }
  return {};
}
