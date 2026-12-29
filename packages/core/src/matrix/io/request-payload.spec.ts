import { describe, expect, test } from 'vitest';
import { ExposeCrossOriginError, ExposeValidationError } from './expose-errors.js';
import {
  assertAskedFor,
  extractPayload,
  isJsonContentType,
  queryParamOf,
} from './request-payload.js';

const json = { 'content-type': 'application/json' };
const url = 'http://test/api?payload=%7B%22n%22%3A1%7D';

describe('extractPayload', () => {
  test.each([
    [
      'a POST with JSON',
      { request: new Request(url, { method: 'POST', body: '{"n":1}', headers: json }) },
    ],
    ['a GET with ?payload=', { request: new Request(url) }],
    ['Express: a GET with it', { req: { method: 'GET', originalUrl: '/api?payload={"n":1}' } }],
    ['Express: its parsed query', { req: { method: 'GET', query: { payload: ['{"n":1}', '2'] } } }],
    ['Express: a parsed body', { req: { method: 'POST', body: { n: 1 } } }],
    ['Express: a body left as text', { req: { method: 'POST', body: '{"n":1}', headers: json } }],
    [
      'Express: a body left as bytes',
      { req: { method: 'POST', body: new TextEncoder().encode('{"n":1}'), headers: json } },
    ],
  ])('reads %s', async (_what, request) => {
    expect(await extractPayload(request, 1_000)).toEqual({ n: 1 });
  });

  test.each([
    ['nothing', {}],
    ['a GET without it', { request: new Request('http://test/api') }],
    ['an empty body', { request: new Request(url, { method: 'POST', body: ' ', headers: json }) }],
    ['a URL that is none', { req: { method: 'GET', url: 'http://[' } }],
    ['no URL', { req: { method: 'GET' } }],
  ])('makes {} of %s', async (_what, request) => {
    expect(await extractPayload(request, 1_000)).toEqual({});
  });

  test.each([
    ['body', { request: new Request(url, { method: 'POST', body: '{', headers: json }) }],
    ['payload query parameter', { request: new Request('http://test/api?payload={') }],
  ])('says that the %s is not valid JSON', async (what, request) => {
    const failure = await extractPayload(request, 1_000).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExposeValidationError);
    expect(failure).toMatchObject({
      issues: [{ path: '', message: expect.stringContaining(`${what} is not valid JSON`) }],
    });
  });
});

test('queryParamOf reads the query, whichever adapter the request came through', () => {
  expect(queryParamOf({ request: new Request('http://test/?a=1') }, 'a')).toBe('1');
  expect(queryParamOf({ req: { query: { a: '1' } } }, 'a')).toBe('1');
  expect(queryParamOf({ req: { url: '/?a=1' } }, 'a')).toBe('1');
  expect(queryParamOf({}, 'a')).toBeUndefined();
});

describe('isJsonContentType', () => {
  test.each([
    'application/json',
    'application/json; charset=utf-8',
    ' Application/JSON ;x=y',
    'application/ld+json',
    'application/vnd.shop.v1+json;profile="text/plain"',
  ])('%s is JSON', (type) => {
    expect(isJsonContentType(type)).toBe(true);
  });

  // The first ones are what a page may send to every site without asking it.
  test.each([
    'text/plain; x=json',
    'text/plain;application/json',
    'text/plain; charset="application/json"',
    'multipart/form-data; boundary=application+json',
    'application/x-www-form-urlencoded; +json',
    'text/plain, application/json',
    'text/json',
    'application/jsonp',
    'application/json-seq',
    '+json',
    '/+json',
    'json',
    '',
    undefined,
    ['application/json'],
  ])('%s is none', (type) => {
    expect(isJsonContentType(type)).toBe(false);
  });
});

// What a browser sends is in `other-origins.integration.spec.ts`. This is what a server makes of it.
describe('assertAskedFor', () => {
  const elsewhere = { 'sec-fetch-site': 'cross-site' };

  test.each([
    ['no method', { headers: elsewhere }],
    ['a method in small letters', { method: 'get', headers: { ...elsewhere, ...json } }],
    ['headers that are lists', { method: 'POST', headers: { 'sec-fetch-site': ['cross-site'] } }],
    [
      'a list of content types',
      {
        method: 'POST',
        headers: { ...elsewhere, 'content-type': ['text/plain', json['content-type']] },
      },
    ],
  ])('refuses a request of another site with %s', (_what, req) => {
    expect(() => assertAskedFor({ req })).toThrow(ExposeCrossOriginError);
  });

  test.each([
    ['JSON of another site', { method: 'POST', headers: { ...elsewhere, ...json } }],
    ['a request without headers', { method: 'POST' }],
  ])('lets %s through', (_what, req) => {
    expect(() => assertAskedFor({ req })).not.toThrow();
  });
});
