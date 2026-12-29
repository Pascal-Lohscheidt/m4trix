/** For how long a statement is tried again: the network waits 10 seconds for an answer. */
const PATIENCE_MS = 8_000;

/**
 * What a driver says when it cannot reach the database, gets no answer from it, or has lost the
 * connection to it. Not when the pool was closed by the app.
 */
const AWAY: ReadonlySet<unknown> = new Set([
  ...['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'],
  ...['ENOTFOUND', 'EAI_AGAIN'],
  // postgres.js
  ...['CONNECTION_CLOSED', 'CONNECT_TIMEOUT', 'QUERY_TIMEOUT'],
  // Prisma
  ...['P1001', 'P1002', 'P1017', 'P2024'],
  // Postgres: the connection failed.
  ...['08000', '08001', '08003', '08004', '08006'],
  // It shuts down, has crashed, or is starting.
  ...['57P01', '57P02', '57P03', '57P05'],
  // It has no connection left.
  '53300',
  // After a failover: this server is the standby now.
  '25006',
]);
/** `pg` has no code for these. */
const AWAY_MESSAGE =
  /^(Connection terminated|timeout exceeded when trying to connect|Query read timeout|Client has encountered a connection error)/;

/** An error of a driver. One of Prisma has that of the database in its `meta`. */
type DriverError = {
  readonly code?: unknown;
  readonly meta?: {
    /** Up to Prisma 6. */
    readonly code?: unknown;
    /** From Prisma 7 on. */
    readonly driverAdapterError?: { readonly cause?: { readonly originalCode?: unknown } };
  } | null;
};

/** What `error` is, in codes. */
export function codesOf(error: unknown): readonly unknown[] {
  const { code, meta } = (error ?? {}) as DriverError;
  return [code, meta?.code, meta?.driverAdapterError?.cause?.originalCode];
}

/** Whether `error` says so, or what caused it. */
export function isAway(error: unknown, depth = 0): boolean {
  if (typeof error !== 'object' || error === null || depth > 5) return false;
  const { message, cause, errors } = error as {
    readonly message?: unknown;
    readonly cause?: unknown;
    /** Of an `AggregateError`: one for each address of the host. */
    readonly errors?: unknown;
  };
  return (
    codesOf(error).some((code) => AWAY.has(code)) ||
    (typeof message === 'string' && AWAY_MESSAGE.test(message)) ||
    isAway(cause, depth + 1) ||
    (Array.isArray(errors) && errors.some((one) => isAway(one, depth + 1)))
  );
}

/**
 * Has `ask` ask the database, and tries that again while it is away: a restart or a failover takes
 * some seconds. It may have been asked before the connection was lost, so this is only for what may
 * be asked twice.
 */
export async function askPatiently<A>(ask: () => Promise<A>): Promise<A> {
  const giveUpAt = Date.now() + PATIENCE_MS;
  for (let longest = 100; ; longest = Math.min(2 * longest, 1_000)) {
    try {
      return await ask();
    } catch (error) {
      // Not all processes at the same time.
      const pause = longest * (0.5 + Math.random() / 2);
      if (!isAway(error) || Date.now() + pause > giveUpAt) throw error;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}
