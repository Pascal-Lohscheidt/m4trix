/**
 * Reads the errors of model providers without knowing their classes: core depends on no SDK, and
 * two versions of one SDK have two `APIError` classes anyway.
 *
 * - AI SDK: `statusCode`, `responseHeaders`, `isRetryable`
 * - `openai`, `@anthropic-ai/sdk`: `status`, `headers`, and `type` / `code` from the body
 * - an error inside a stream: the same `type` / `code`, often as a plain object without a status
 * - `fetch`: a `TypeError` whose `cause` has a `code`
 */
type Fields = { readonly [key: string]: unknown };

/** What providers call a failure that passes: in `type` (Anthropic) or `code` (OpenAI). */
const PASSING_KINDS = new Set<unknown>([
  'api_error',
  'overloaded_error',
  'rate_limit_error',
  'rate_limit_exceeded',
  'server_error',
  'timeout_error',
]);

const PASSING_NAMES = new Set<unknown>([
  'TimeoutError',
  'APIConnectionError', // @anthropic-ai/sdk
  'APIConnectionTimeoutError', // @anthropic-ai/sdk
  'AI_NoOutputGeneratedError', // AI SDK: the stream closed with nothing in it
]);

const NETWORK_CODES = new Set<unknown>([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  // Bun
  'ConnectionClosed',
  'ConnectionRefused',
  'FailedToOpenSocket',
]);

/** For runtimes and SDKs that give a lost connection no code. Compared as a whole. */
const NETWORK_MESSAGES = new Set([
  'fetch failed', // Node
  'terminated', // Node, while streaming
  'failed to fetch', // Chrome
  'network error', // Chrome, while streaming
  'load failed', // Safari
  'networkerror when attempting to fetch resource.', // Firefox
  'network connection lost.', // Cloudflare
  'connection error.', // openai, @anthropic-ai/sdk
  'request timed out.', // openai, @anthropic-ai/sdk
]);

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;

/**
 * `error`, and what it was caused by: its `cause`, or the `error` object of a response body, which
 * the AI SDK keeps in `data`.
 */
function* chainOf(error: unknown): Generator<Fields> {
  const seen = new Set<unknown>();
  let current = error;
  while (isObject(current) && !seen.has(current)) {
    seen.add(current);
    yield current;
    current = current.cause ?? current.error ?? current.data;
  }
}

const isHttpError = (value: unknown): value is number =>
  typeof value === 'number' && value >= 400 && value < 600;

const statusOf = (error: Fields): number | undefined =>
  [
    error.status,
    error.statusCode,
    isObject(error.response) ? error.response.status : undefined,
    error.code, // Google, inside a stream
  ].find(isHttpError);

function headerOf(error: Fields, name: string): string | undefined {
  const headers =
    error.headers ??
    error.responseHeaders ??
    (isObject(error.response) ? error.response.headers : undefined);
  if (!isObject(headers)) return undefined;
  if (typeof headers.get === 'function') {
    return (headers as unknown as Headers).get(name) ?? undefined;
  }
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? undefined : String(headers[key]);
}

/** Whether this one error says that a retry helps; `undefined` when it says nothing. */
function verdictOf(error: Fields): boolean | undefined {
  if (error.name === 'AbortError') return false;
  const told = headerOf(error, 'x-should-retry');
  if (told === 'true' || told === 'false') return told === 'true';

  const status = statusOf(error);
  // `false` without a status only means that the SDK did not know: look further.
  if (error.isRetryable === true) return true;
  if (status !== undefined) {
    if (error.isRetryable === false) return false;
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }
  if (PASSING_KINDS.has(error.type) || PASSING_KINDS.has(error.code)) return true;
  if (PASSING_NAMES.has(error.name) || NETWORK_CODES.has(error.code)) return true;
  if (typeof error.message === 'string' && NETWORK_MESSAGES.has(error.message.toLowerCase())) {
    return true;
  }
  return undefined;
}

/**
 * Whether a failed model call may work in a moment: the provider was busy (408, 409, 429, 5xx, or
 * an error of that kind inside a stream), the network failed, or the SDK or the provider says so
 * (`isRetryable`, `x-should-retry`). Knows the errors of the AI SDK, `openai`,
 * `@anthropic-ai/sdk` and `fetch`; to your own errors give `status`, and `headers` if you have
 * them. This is what `withRetry` goes by; use it to add to it:
 * `retryable: (error) => isRetryableError(error) || …`.
 */
export function isRetryableError(error: unknown): boolean {
  for (const link of chainOf(error)) {
    const verdict = verdictOf(link);
    if (verdict !== undefined) return verdict;
  }
  return false;
}

/** Not 401, 402 or 403: those are about who asks, not about what is asked. */
const REFUSED_REQUEST = new Set([400, 404, 413, 422]);

/**
 * @internal Whether the provider refused a request for what is in it: as it is, it never works.
 * Not one that was declined, see `isDeclinedRequest`.
 */
export function isRefusedRequest(error: unknown): boolean {
  if (isDeclinedRequest(error)) return false;
  // Of `withFallback`: each model refuses for reasons of its own.
  if (isObject(error) && Array.isArray(error.errors)) return error.errors.some(isRefusedRequest);
  for (const link of chainOf(error)) {
    const status = statusOf(link);
    if (status !== undefined) return REFUSED_REQUEST.has(status);
    if (link.type === 'invalid_request_error') return true;
  }
  return false;
}

/**
 * @internal Whether a content filter stopped the request before the model got it. Azure has a code
 * for that; OpenAI has one that it uses for other mistakes in a prompt too.
 */
export function isDeclinedRequest(error: unknown): boolean {
  if (isObject(error) && Array.isArray(error.errors)) {
    return error.errors.length > 0 && error.errors.every(isDeclinedRequest);
  }
  for (const { code, message } of chainOf(error)) {
    if (code === 'content_filter') return true;
    if (code === 'invalid_prompt' && /flagged/i.test(String(message))) return true;
  }
  return false;
}

/** @internal How long the provider asks to wait (`retry-after-ms`, `retry-after`). */
export function retryAfterMs(error: unknown): number | undefined {
  for (const link of chainOf(error)) {
    const ms = toNumber(headerOf(link, 'retry-after-ms'));
    if (ms !== undefined) return ms;
    const after = headerOf(link, 'retry-after');
    const seconds = toNumber(after);
    if (seconds !== undefined) return seconds * 1000;
    const date = Date.parse(after ?? '');
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  }
  return undefined;
}

const toNumber = (value: string | undefined): number | undefined =>
  value !== undefined && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : undefined;
