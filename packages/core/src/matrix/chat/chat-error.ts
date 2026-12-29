import type { SerializedRunError } from '../agent-network/run-lifecycle.js';

// This file goes into browser bundles: it imports types only.

/**
 * - `refused`: the server answered with an error (`status`, `code`), such as a 401 for a login that
 *   has expired. Also when nothing was asked: a file could not be read, or your `headers` failed.
 * - `disconnected`: the server could not be reached, or not again after the connection was lost. A
 *   run may still be going on there.
 * - `failed`: the run ended without an answer. `failure` says why, if the server does.
 * - `busy`: a run is going on, so nothing was sent.
 * - `stopped`: `stop()` was called before the server had the message, and it is not in the chat.
 */
export type ChatErrorKind = 'refused' | 'disconnected' | 'failed' | 'busy' | 'stopped';

/** What went wrong with a chat or a stream. `message` is for you: write your own for the user. */
export class ChatError extends Error {
  /** Like that of every other error of m4trix. */
  readonly _tag = 'ChatError';
  override readonly name = 'ChatError';
  /** The HTTP status, when the server answered. */
  readonly status?: number;
  /** The `error` of the answer's JSON body, such as `run_not_found`. */
  readonly code?: string;
  /** For `failed`: the error in the payload of `m4trix:run.failed`. */
  readonly failure?: SerializedRunError;
  /** What the browser said, when the server could not be reached. */
  readonly cause?: unknown;

  constructor(
    readonly kind: ChatErrorKind,
    message: string,
    details: Partial<Pick<ChatError, 'status' | 'code' | 'failure' | 'cause'>> = {},
  ) {
    super(message);
    Object.assign(this, details);
  }
}
