import { Cause } from 'effect';
import { NetworkStoppedError, RunIdInUseError } from '../agent-network/run-errors.js';
import type { ValidationIssue } from '../validation.js';

/** Thrown when auth denies the request */
export class ExposeAuthError extends Error {
  readonly _tag = 'ExposeAuthError' as const;

  constructor(
    message: string,
    public readonly status: number = 401,
  ) {
    super(message);
    this.name = 'ExposeAuthError';
  }
}

/** JSON body of a 400 response for a request `expose()` refused (see `ExposeValidationError`). */
export type ExposeValidationErrorBody = {
  readonly error: 'invalid_request';
  readonly issues: ReadonlyArray<ValidationIssue>;
};

/**
 * Thrown (by `createStream`) when a request's payload is malformed JSON, is not declared as JSON or
 * does not match the trigger event's schema; when `Event.fromJson` throws in `onRequest`; when
 * `emitStartEvent` is given an event its schema rejects or a reserved `m4trix:` name (issue path
 * `name`); or when the run would go on with the conversation of a child run (path `contextId`).
 * Nothing ran: no run, no agent, no trace. `FetchEndpoint` and `ExpressEndpoint` answer it with a
 * 400 and `toJSON()` as the body; custom proxies can do the same.
 */
export class ExposeValidationError extends Error {
  readonly _tag = 'ExposeValidationError' as const;
  readonly status = 400 as const;
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(issues: ReadonlyArray<ValidationIssue>) {
    super('Invalid request');
    this.name = 'ExposeValidationError';
    this.issues = issues;
  }

  /** The response body: `{ error: 'invalid_request', issues }`. */
  toJSON(): ExposeValidationErrorBody {
    return { error: 'invalid_request', issues: this.issues };
  }
}

/** JSON body of a 404 response for a resume `expose()` found nothing to resume. */
export type ExposeRunNotFoundErrorBody = { readonly error: 'run_not_found' };

/**
 * Thrown (by `createStream`) for a reconnect (`Last-Event-ID`) whose run or position the request's
 * principal does not have: an unknown or expired run, another principal's run (never told apart,
 * so run ids leak nothing), a child run, or an id not made by `sseEventId`. `FetchEndpoint` and
 * `ExpressEndpoint` answer it with a 404, which makes `EventSource` stop reconnecting.
 */
export class ExposeRunNotFoundError extends Error {
  readonly _tag = 'ExposeRunNotFoundError' as const;
  readonly status = 404 as const;

  constructor() {
    super('Run not found');
    this.name = 'ExposeRunNotFoundError';
  }

  /** The response body: `{ error: 'run_not_found' }`. */
  toJSON(): ExposeRunNotFoundErrorBody {
    return { error: 'run_not_found' };
  }
}

/** JSON body of a 403 response for a request of a page on another origin. */
export type ExposeCrossOriginErrorBody = {
  readonly error: 'cross_origin';
  readonly message: string;
};

/**
 * Thrown (by `createStream`) for a request that would begin a run, was sent by a page on another
 * origin, and is of a kind that browsers send without asking the server first: a GET, or a POST that
 * is not declared as JSON. Any site could send it with the cookies of a user. Nothing ran.
 * `FetchEndpoint` and `ExpressEndpoint` answer it with a 403, also as a stop request.
 */
export class ExposeCrossOriginError extends Error {
  readonly _tag = 'ExposeCrossOriginError' as const;
  readonly status = 403 as const;

  constructor() {
    super(
      'A page on another origin has to send this as a POST with content-type: application/json',
    );
    this.name = 'ExposeCrossOriginError';
  }

  /** The response body: `{ error: 'cross_origin', message }`. */
  toJSON(): ExposeCrossOriginErrorBody {
    return { error: 'cross_origin', message: this.message };
  }
}

/** Why a request was refused: the errors with an HTTP status, which adapters answer it with. */
const REFUSALS = [
  ExposeAuthError,
  ExposeValidationError,
  ExposeRunNotFoundError,
  ExposeCrossOriginError,
  RunIdInUseError,
  NetworkStoppedError,
] as const;
type Refusal = InstanceType<(typeof REFUSALS)[number]>;

const isRefusal = (error: unknown): error is Refusal =>
  REFUSALS.some((refusal) => error instanceof refusal);

/** @internal The answer to a request that failed with `error`; `undefined` when it was not refused. */
export function refusalAnswer(
  error: unknown,
): { readonly status: number; readonly text: string; readonly isJson: boolean } | undefined {
  if (!isRefusal(error)) return undefined;
  const { status } = error;
  return error instanceof ExposeAuthError
    ? { status, text: error.message, isJson: false }
    : { status, text: JSON.stringify(error.toJSON()), isJson: true };
}

/** @internal What failed a request: why it was refused, also when user code (`onRequest`) let that through. */
export function requestErrorIn(cause: Cause.Cause<unknown>): unknown {
  for (const reason of cause.reasons) {
    const failure = Cause.squash(Cause.fromReasons([reason]));
    if (isRefusal(failure)) return failure;
    // What `onRequest` rejects with is the `cause` of an `UnknownError`.
    const wrapped = (failure as { cause?: unknown } | null)?.cause;
    if (isRefusal(wrapped)) return wrapped;
  }
  return Cause.squash(cause);
}
