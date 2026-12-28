// @vitest-environment node
import { APICallError } from 'ai';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ModelError } from './model-error.js';
import {
  isDeclinedRequest,
  isRefusedRequest,
  isRetryableError,
  retryAfterMs,
} from './provider-errors.js';

const withProps = (error: Error, props: object): Error => Object.assign(error, props);

/** An error of the AI SDK, as its providers throw it. `data` is the body of the response. */
const aiSdkError = (
  statusCode?: number,
  responseHeaders?: Record<string, string>,
  data?: unknown,
): Error =>
  new APICallError({
    message: 'failed',
    url: 'https://api.example.com',
    requestBodyValues: {},
    data,
    ...(statusCode === undefined ? {} : { statusCode }),
    ...(responseHeaders ? { responseHeaders } : {}),
  });

/** An error of the `openai` and `@anthropic-ai/sdk` packages: `status`, `headers`, `error`. */
const clientError = (
  status: number | undefined,
  headers: Record<string, string> = {},
  body: { type?: string; code?: string } = {},
): Error =>
  withProps(new Error('failed'), { status, headers: new Headers(headers), error: body, ...body });

const causedBy = (cause: unknown, error: Error = new Error('failed')): Error =>
  withProps(error, { cause });

const networkError = (message: string, code: string): Error =>
  causedBy(withProps(new Error('socket'), { code }), new TypeError(message));

describe('isRetryableError', () => {
  test.each([408, 409, 429, 500, 502, 503, 504, 529])('status %i is worth a retry', (status) => {
    expect(isRetryableError(aiSdkError(status))).toBe(true);
    expect(isRetryableError(clientError(status))).toBe(true);
    expect(isRetryableError(causedBy({ status }))).toBe(true);
  });

  test.each([400, 401, 403, 404, 413, 422])('status %i is not', (status) => {
    expect(isRetryableError(aiSdkError(status))).toBe(false);
    expect(isRetryableError(clientError(status))).toBe(false);
    expect(isRetryableError(causedBy({ status }))).toBe(false);
  });

  test('the SDK and the server have the last word', () => {
    expect(isRetryableError(withProps(new Error('x'), { isRetryable: true }))).toBe(true);
    expect(isRetryableError(withProps(new Error('x'), { isRetryable: false, status: 500 }))).toBe(
      false,
    );
    // What OpenAI sends with `insufficient_quota`: waiting does not help.
    expect(isRetryableError(clientError(429, { 'x-should-retry': 'false' }))).toBe(false);
    expect(isRetryableError(aiSdkError(429, { 'X-Should-Retry': 'false' }))).toBe(false);
    expect(isRetryableError(clientError(400, { 'x-should-retry': 'true' }))).toBe(true);
  });

  test.each([
    ['Node, not connected', networkError('fetch failed', 'ECONNREFUSED')],
    ['Node, cut off while streaming', networkError('terminated', 'UND_ERR_SOCKET')],
    ['a code this list does not know', causedBy(new Error('?'), new TypeError('fetch failed'))],
    ['Chrome', new TypeError('Failed to fetch')],
    ['Safari', new TypeError('Load failed')],
    ['Firefox', new TypeError('NetworkError when attempting to fetch resource.')],
    ['Cloudflare', new Error('Network connection lost.')],
    ['a plain socket error', withProps(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['a time limit', new DOMException('timed out', 'TimeoutError')],
    ['an SDK around it', causedBy(networkError('x', 'EPIPE'))],
    ['openai, without a cause', withProps(new Error('Connection error.'), { status: undefined })],
    ['openai, its time limit', withProps(new Error('Request timed out.'), { status: undefined })],
    [
      '@anthropic-ai/sdk, its time limit',
      withProps(new Error('Request to api.anthropic.com timed out after 600s'), {
        name: 'APIConnectionTimeoutError',
      }),
    ],
    [
      '@anthropic-ai/sdk, without a cause',
      withProps(new Error('Connection to api.anthropic.com failed'), {
        name: 'APIConnectionError',
      }),
    ],
    [
      'the AI SDK, no answer at all',
      withProps(new Error('x'), { name: 'AI_NoOutputGeneratedError' }),
    ],
  ])('a network error is worth a retry: %s', (_name, error) => {
    expect(isRetryableError(error)).toBe(true);
  });

  test.each([
    ['Anthropic', { type: 'overloaded_error', message: 'Overloaded' }],
    ['Anthropic, whole event', { type: 'error', error: { type: 'api_error', message: 'x' } }],
    ['OpenAI', { type: 'error', code: 'server_error', message: 'x' }],
    ['OpenAI chat', { type: 'requests', code: 'rate_limit_exceeded', message: 'x' }],
    ['Google', { code: 503, status: 'UNAVAILABLE', message: 'x' }],
    ['an error object of an SDK', clientError(undefined, {}, { type: 'overloaded_error' })],
    [
      'the AI SDK, which misses it',
      withProps(new Error('x'), { isRetryable: false, type: 'rate_limit_error' }),
    ],
  ])('an error inside a stream is read by its kind: %s', (_name, error) => {
    expect(isRetryableError(error)).toBe(true);
  });

  test.each([
    ['a bug', new TypeError("Cannot read properties of undefined (reading 'x')")],
    ['an abort', new DOMException('aborted', 'AbortError')],
    [
      'an abort around a network error',
      withProps(networkError('x', 'EPIPE'), { name: 'AbortError' }),
    ],
    ['a bad request in a stream', { type: 'invalid_request_error', message: 'x' }],
    ['a refusal of the SDK', withProps(new Error('x'), { isRetryable: false })],
    ['a message that mentions a status', new Error('Model request failed (503)')],
    ['a string', 'fetch failed'],
    ['nothing', undefined],
  ])('not worth a retry: %s', (_name, error) => {
    expect(isRetryableError(error)).toBe(false);
  });

  test('takes the first cause that says something, and survives a cycle', () => {
    const outer = causedBy(causedBy(aiSdkError(503)));
    expect(isRetryableError(outer)).toBe(true);
    expect(isRetryableError(causedBy(aiSdkError(503), aiSdkError(400)))).toBe(false);

    const loop = new Error('loop');
    expect(isRetryableError(causedBy(loop, loop))).toBe(false);
  });

  test('finds the status on a response', () => {
    expect(isRetryableError({ response: { status: 503 } })).toBe(true);
    expect(isRetryableError({ response: { status: 400 } })).toBe(false);
  });

  test('goes by isRetryable of a ModelError', () => {
    expect(isRetryableError(new ModelError('cut off', { isRetryable: true }))).toBe(true);
    expect(isRetryableError(new ModelError('refused', { isRetryable: false }))).toBe(false);
  });
});

describe('isRefusedRequest', () => {
  test.each([400, 404, 413, 422])('status %i is about the request', (status) => {
    expect(isRefusedRequest(aiSdkError(status))).toBe(true);
    expect(isRefusedRequest(clientError(status))).toBe(true);
    expect(isRefusedRequest(causedBy({ status }))).toBe(true);
  });

  test.each([401, 402, 403, 408, 429, 500, 529])('status %i is not', (status) => {
    expect(isRefusedRequest(aiSdkError(status))).toBe(false);
    expect(isRefusedRequest(clientError(status))).toBe(false);
  });

  test('knows a refusal inside a stream by its kind, and one of several models', () => {
    const inside = { type: 'error', error: { type: 'invalid_request_error', message: 'x' } };
    expect(isRefusedRequest(new ModelError('x', { cause: inside, isRetryable: false }))).toBe(true);
    const several = (...errors: unknown[]) =>
      new ModelError('No model answered.', { cause: errors[1], errors, isRetryable: true });
    expect(isRefusedRequest(several(clientError(400), clientError(529)))).toBe(true);
    expect(isRefusedRequest(several(clientError(401), clientError(529)))).toBe(false);
  });

  test.each([
    new Error('400'),
    new DOMException('aborted', 'AbortError'),
    'bad',
    undefined,
  ])('nothing else is one: %o', (error) => {
    expect(isRefusedRequest(error)).toBe(false);
  });
});

describe('isDeclinedRequest', () => {
  const azure = { error: { code: 'content_filter', message: 'The response was filtered …' } };
  const openai = {
    code: 'invalid_prompt',
    message: 'Invalid prompt: your prompt was flagged as …',
  };

  test('knows a content filter by its code, wherever the SDK keeps it', () => {
    expect(isDeclinedRequest(aiSdkError(400, {}, azure))).toBe(true);
    expect(isDeclinedRequest(clientError(400, {}, azure.error))).toBe(true);
    expect(isDeclinedRequest(aiSdkError(400, {}, { error: openai }))).toBe(true);
  });

  test('is not any refused request', () => {
    expect(isDeclinedRequest(aiSdkError(400))).toBe(false);
    const long = { code: 'invalid_prompt', message: 'Your input exceeds the context window' };
    expect(isDeclinedRequest(clientError(400, {}, long))).toBe(false);
    expect(isDeclinedRequest(withProps(new Error('none'), { errors: [] }))).toBe(false);
  });

  test('of several models all have to say so', () => {
    const several = (...errors: unknown[]) =>
      new ModelError('No model answered.', { cause: errors[1], errors, isRetryable: false });
    const declined = aiSdkError(400, {}, azure);
    expect(isDeclinedRequest(several(declined, declined))).toBe(true);
    expect(isDeclinedRequest(several(clientError(401), declined))).toBe(false);
  });

  test('is not refused as well: nothing left out of the request would help', () => {
    expect(isRefusedRequest(aiSdkError(400, {}, azure))).toBe(false);
  });
});

describe('retryAfterMs', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ['seconds', { 'retry-after': '7' }, 7000],
    ['parts of a second', { 'retry-after': '1.5' }, 1500],
    ['milliseconds', { 'retry-after-ms': '250' }, 250],
    ['milliseconds first', { 'retry-after': '1', 'retry-after-ms': '250' }, 250],
    ['a date', { 'retry-after': 'Mon, 28 Dec 2026 10:00:20 GMT' }, 20_000],
    ['a date that has passed', { 'retry-after': 'Mon, 28 Dec 2026 09:00:00 GMT' }, 0],
    ['nonsense', { 'retry-after': 'soon' }, undefined],
    ['nonsense and seconds', { 'retry-after': '3', 'retry-after-ms': 'soon' }, 3000],
    ['nothing', {}, undefined],
  ])('reads %s', (_name, headers, expected) => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 10, 0, 0) });

    expect(retryAfterMs(clientError(429, headers))).toBe(expected);
    expect(retryAfterMs(aiSdkError(429, headers))).toBe(expected);
  });

  test('finds the headers in any case, on a response, and behind a cause', () => {
    const headers = { 'Retry-After': '2' };
    expect(retryAfterMs(aiSdkError(429, headers))).toBe(2000);
    expect(retryAfterMs({ response: { status: 429, headers } })).toBe(2000);
    expect(retryAfterMs(causedBy(new Response('', { status: 429, headers })))).toBe(2000);
    expect(retryAfterMs(new Error('x'))).toBeUndefined();
    expect(retryAfterMs(undefined)).toBeUndefined();
  });
});
