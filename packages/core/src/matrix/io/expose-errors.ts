import { Cause } from 'effect';
import {
  ConversationBusyError,
  NetworkStoppedError,
  PositionNotFoundError,
  RunIdInUseError,
} from '../agent-network/run-errors.js';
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
 * `name`); or when an id does not have 1 to 255 characters, or is that of the conversation of a child
 * run (paths `runId`, `contextId`, `idempotencyKey`). Nothing ran: no run, no agent, no trace.
 * `FetchEndpoint` and `ExpressEndpoint` answer it with a 400 and `toJSON()` as the body; custom
 * proxies can do the same.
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

/** JSON body of a 404 response for the conversation of a child run. */
export type ExposeConversationNotFoundErrorBody = { readonly error: 'conversation_not_found' };

/**
 * Thrown (by `createConversationStream`) for the id of a child run's conversation, whether there is
 * one or not: only agents know these. In any other conversation something may still happen, so its
 * id is never refused. `FetchEndpoint` and `ExpressEndpoint` answer it with a 404.
 */
export class ExposeConversationNotFoundError extends Error {
  readonly _tag = 'ExposeConversationNotFoundError' as const;
  readonly status = 404 as const;

  constructor() {
    super('Conversation not found');
    this.name = 'ExposeConversationNotFoundError';
  }

  /** The response body: `{ error: 'conversation_not_found' }`. */
  toJSON(): ExposeConversationNotFoundErrorBody {
    return { error: 'conversation_not_found' };
  }
}

/** JSON body of a 403 response for a request of a page on another origin, or for an opened link. */
export type ExposeCrossOriginErrorBody = {
  readonly error: 'cross_origin';
  readonly message: string;
};

/**
 * Thrown (by `createStream`) for a request that would begin a run, and that anybody could have the
 * browser of a user send, with their cookies. Such are those of a page on another origin that the
 * browser sends without asking the server first: a GET, or a POST that is not declared as JSON. And
 * the GET of an address that the user opens, such as a link in a mail. Nothing ran. `message` says
 * what to send instead. `FetchEndpoint` and `ExpressEndpoint` answer it with a 403, also as a stop
 * request.
 */
export class ExposeCrossOriginError extends Error {
  readonly _tag = 'ExposeCrossOriginError' as const;
  readonly status = 403 as const;

  constructor(
    message = 'A page on another origin has to send this as a POST with content-type: application/json',
  ) {
    super(message);
    this.name = 'ExposeCrossOriginError';
  }

  /** The response body: `{ error: 'cross_origin', message }`. */
  toJSON(): ExposeCrossOriginErrorBody {
    return { error: 'cross_origin', message: this.message };
  }
}

/** JSON body of a 413 response for a request that is too large. */
export type ExposePayloadTooLargeErrorBody = {
  readonly error: 'payload_too_large';
  readonly maxBodyBytes: number;
};

/**
 * Thrown (by `createStream`) for a request whose body has more than `maxBodyBytes` of
 * `registerSSEStream`. Nothing ran, and no more of it than that was read. `FetchEndpoint` and
 * `ExpressEndpoint` answer it with a 413, also as a stop request.
 */
export class ExposePayloadTooLargeError extends Error {
  readonly _tag = 'ExposePayloadTooLargeError' as const;
  readonly status = 413 as const;

  constructor(readonly maxBodyBytes: number) {
    super(`The request has more than ${maxBodyBytes} bytes (maxBodyBytes)`);
    this.name = 'ExposePayloadTooLargeError';
  }

  /** The response body: `{ error: 'payload_too_large', maxBodyBytes }`. */
  toJSON(): ExposePayloadTooLargeErrorBody {
    return { error: 'payload_too_large', maxBodyBytes: this.maxBodyBytes };
  }
}

/** JSON body of a 406 response for a request that begins a run and accepts no stream. */
export type ExposeNotAcceptableErrorBody = {
  readonly error: 'not_acceptable';
  readonly message: string;
};

/**
 * Thrown (by `startRun`) for a request that begins a run and accepts only JSON, on a handle of
 * `network.expose`: there a run is over with the request that began it. Nothing ran.
 * `FetchEndpoint` and `ExpressEndpoint` answer it with a 406.
 */
export class ExposeNotAcceptableError extends Error {
  readonly _tag = 'ExposeNotAcceptableError' as const;
  readonly status = 406 as const;

  constructor() {
    super(
      'A run without a stream of its own needs an app: network.start(), then app.expose(...). ' +
        'Or accept a stream: accept: text/event-stream',
    );
    this.name = 'ExposeNotAcceptableError';
  }

  /** The response body: `{ error: 'not_acceptable', message }`. */
  toJSON(): ExposeNotAcceptableErrorBody {
    return { error: 'not_acceptable', message: this.message };
  }
}

/** Why a request was refused: the errors with an HTTP status, which adapters answer it with. */
const REFUSALS = [
  ExposeAuthError,
  ExposeValidationError,
  ExposeRunNotFoundError,
  ExposeConversationNotFoundError,
  PositionNotFoundError,
  ExposeCrossOriginError,
  ExposePayloadTooLargeError,
  ExposeNotAcceptableError,
  RunIdInUseError,
  ConversationBusyError,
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

/** @internal What failed a request: why it was refused, if it was, whatever else went wrong. */
export function requestErrorIn(cause: Cause.Cause<unknown>): unknown {
  const failures = cause.reasons.map((reason) => Cause.squash(Cause.fromReasons([reason])));
  return failures.find(isRefusal) ?? Cause.squash(cause);
}
