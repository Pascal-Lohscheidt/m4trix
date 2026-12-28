/**
 * A model call that failed without an `Error` of its own: the provider reported the failure as
 * data inside its stream (`cause`), or the answer ended before it was finished. `withFallback`
 * throws one when no model answered (`errors`).
 */
export class ModelError extends Error {
  readonly _tag = 'ModelError' as const;
  readonly cause?: unknown;
  /** Whether the same call may work in a moment. `withRetry` goes by it. */
  readonly isRetryable: boolean;
  /** Of `withFallback`: what each model failed with, in order. */
  readonly errors?: ReadonlyArray<unknown>;

  constructor(
    message: string,
    options: { cause?: unknown; isRetryable: boolean; errors?: ReadonlyArray<unknown> },
  ) {
    super(message);
    this.name = 'ModelError';
    if (options.cause !== undefined) this.cause = options.cause;
    this.isRetryable = options.isRetryable;
    if (options.errors !== undefined) this.errors = options.errors;
  }
}
