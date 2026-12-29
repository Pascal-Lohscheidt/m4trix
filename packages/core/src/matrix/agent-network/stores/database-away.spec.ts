import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { askPatiently, isAway } from './database-away.js';
import { createPostgresStore } from './postgres-store.js';

const errorWith = (message: string, more: object) => Object.assign(new Error(message), more);
const withCode = (code: string, message = code) => errorWith(message, { code });

const throughPrisma = (originalCode: string) =>
  errorWith('', { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode } } } });

describe('isAway', () => {
  test.each([
    ['the system', withCode('ECONNREFUSED')],
    ['the system, for each address', errorWith('', { errors: [withCode('ECONNREFUSED')] })],
    ['fetch', errorWith('fetch failed', { cause: withCode('ECONNRESET') })],
    ['postgres.js', withCode('CONNECTION_CLOSED')],
    ['postgres.js that gets no answer', withCode('QUERY_TIMEOUT')],
    ['pg', new Error('Connection terminated unexpectedly')],
    ['pg that gets no answer', new Error('Query read timeout')],
    ['the pool of pg', new Error('timeout exceeded when trying to connect')],
    ['Prisma', withCode('P1001')],
    ['Postgres, through Prisma 6', errorWith('', { code: 'P2010', meta: { code: '57P01' } })],
    ['Postgres, through Prisma 7', throughPrisma('57P01')],
    ['Postgres that shuts down', withCode('57P01', 'terminating connection')],
    ['Postgres that starts', withCode('57P03', 'the database system is starting up')],
    ['Postgres without a free connection', withCode('53300')],
    ['a standby', withCode('25006', 'cannot execute INSERT in a read-only transaction')],
  ])('%s says so', (_, error) => {
    expect(isAway(error)).toBe(true);
  });

  const selfMade: { cause?: unknown } = {};
  selfMade.cause = selfMade;
  test.each([
    ['a wrong statement', withCode('42601')],
    ['a wrong password', withCode('28P01')],
    ['a statement that took too long', withCode('57014')],
    ['a pool that the app has closed (pg)', new Error('Cannot use a pool after calling end')],
    ['a pool that the app has closed (postgres.js)', withCode('CONNECTION_ENDED')],
    [
      'a wrong statement, through Prisma 6',
      errorWith('', { code: 'P2010', meta: { code: '42601' } }),
    ],
    ['a wrong statement, through Prisma 7', throughPrisma('42601')],
    ['another error of Prisma', errorWith('', { code: 'P2002', meta: null })],
    ['no error', undefined],
    ['a text', 'ECONNREFUSED'],
    ['an error that is its own cause', selfMade],
  ])('%s does not', (_, error) => {
    expect(isAway(error)).toBe(false);
  });
});

describe('while the database is away', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A database that is back after `millis`. */
  const backAfter = (millis: number, error: Error = withCode('ECONNREFUSED')) => {
    const from = Date.now();
    return vi.fn(async () => {
      if (Date.now() - from < millis) throw error;
      return { rows: [] };
    });
  };

  test('a statement is tried again until it is back', async () => {
    const query = backAfter(7_000);
    const store = createPostgresStore({ query });
    const migrating = store.migrate();
    const reading = store.readRun({ contextId: 'chat', namespace: 'user' }, 'run');
    await vi.advanceTimersByTimeAsync(8_000);
    await migrating;
    expect(await reading).toEqual([]);
    // Not over and over.
    expect(query.mock.calls.length).toBeLessThan(40);
  });

  test('it is given up before the network would stop waiting', async () => {
    const from = Date.now();
    const failed = askPatiently(backAfter(60_000)).catch((error) => [
      error.code,
      Date.now() - from,
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    const [code, after] = (await failed) as [string, number];
    expect(code).toBe('ECONNREFUSED');
    expect(after).toBeGreaterThan(6_500);
    expect(after).toBeLessThanOrEqual(8_000);
  });

  test('any other error is there at once', async () => {
    const ask = backAfter(60_000, withCode('42601'));
    await expect(askPatiently(ask)).rejects.toMatchObject({ code: '42601' });
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
