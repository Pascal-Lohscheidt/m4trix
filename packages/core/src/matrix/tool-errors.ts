import type { ModelToolContent } from './model/chat-model.js';
import { isTagged } from './tagged.js';
import { formatIssueList, type ValidationIssue } from './validation-issue.js';

/**
 * Thrown while defining a tool (`Tool.of()` … `define()`) when the definition can never be
 * sent to an LLM provider: an invalid name, an input schema without a JSON Schema
 * representation, or a non-object input schema. Failing here surfaces the problem at startup
 * instead of on the first model call.
 */
export class ToolDefinitionError extends Error {
  readonly _tag = 'ToolDefinitionError' as const;
  readonly toolName: string;

  constructor(toolName: string, message: string) {
    super(message);
    this.name = 'ToolDefinitionError';
    this.toolName = toolName;
  }
}

/** The input (usually produced by a model) does not match the tool's input schema. */
export class ToolInputError extends Error {
  readonly _tag = 'ToolInputError' as const;
  readonly toolName: string;
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(toolName: string, issues: ReadonlyArray<ValidationIssue>) {
    super(`Invalid input for tool "${toolName}":\n${formatIssueList(issues)}`);
    this.name = 'ToolInputError';
    this.toolName = toolName;
    this.issues = issues;
  }
}

/**
 * The tool's own output does not match its output schema or, for a tool without one, JSON cannot
 * hold it: a bug in the tool, not the caller.
 */
export class ToolOutputError extends Error {
  readonly _tag = 'ToolOutputError' as const;
  readonly toolName: string;
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(toolName: string, issues: ReadonlyArray<ValidationIssue>) {
    super(
      `Tool "${toolName}" returned output that does not match its output schema:\n` +
        formatIssueList(issues),
    );
    this.name = 'ToolOutputError';
    this.toolName = toolName;
    this.issues = issues;
  }
}

/** The tool's `define` callback threw or rejected; `cause` is what it threw. */
export class ToolExecutionError extends Error {
  readonly _tag = 'ToolExecutionError' as const;
  readonly toolName: string;
  readonly cause: unknown;
  /** How many times the tool ran before giving up (more than 1 with `.retry()`). */
  readonly attempts: number;

  constructor(toolName: string, cause: unknown, attempts = 1) {
    super(`Tool "${toolName}" failed: ${describeCause(cause)}`);
    this.name = 'ToolExecutionError';
    this.toolName = toolName;
    this.cause = cause;
    this.attempts = attempts;
  }
}

/** The tool did not finish within its `.timeout()`; its signal was aborted with this error. */
export class ToolTimeoutError extends Error {
  readonly _tag = 'ToolTimeoutError' as const;
  readonly toolName: string;
  readonly timeoutMs: number;

  constructor(toolName: string, timeoutMs: number) {
    super(`Tool "${toolName}" timed out after ${timeoutMs}ms`);
    this.name = 'ToolTimeoutError';
    this.toolName = toolName;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The call needs someone's yes (see `Tool#needsApproval`) and was made without
 * `{ approved: true }`. The tool did not run.
 */
export class ToolApprovalError extends Error {
  readonly _tag = 'ToolApprovalError' as const;
  readonly toolName: string;

  constructor(toolName: string) {
    super(
      `Tool "${toolName}" needs an approval: ask for it, then run the call with { approved: true }`,
    );
    this.name = 'ToolApprovalError';
    this.toolName = toolName;
  }
}

/** A thrown value's message, without its stack. */
export function describeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  try {
    return JSON.stringify(cause) ?? String(cause);
  } catch {
    return String(cause);
  }
}

/** Why a tool call failed, as reported to the model. */
export type ToolModelErrorKind = 'invalid_input' | 'execution_error' | 'timeout' | 'invalid_output';

/**
 * A tool failure shaped for the model: a message it can act on, never a stack trace. What the tool
 * threw is in it with its message, so say in that what the model can do. A model may repeat what it
 * reads, so leave out what no user may know, such as a password.
 */
export type ToolModelError = {
  readonly kind: ToolModelErrorKind;
  readonly message: string;
  /** Only for `invalid_input`: what to fix in the arguments. */
  readonly issues?: ReadonlyArray<ValidationIssue>;
  /**
   * The name of the error that the tool threw; `ToolOutputError` for a result that does not fit its
   * schema. Not there when `message` was written for the model, and may be read by everyone in the
   * chat. In an agent of your own, pass it on in the `ToolFinished`: then clients do not get the
   * message, unless `errorMessage` of their endpoint lets it through.
   */
  readonly errorName?: string;
};

/** Result of `executeForModel`: feed it back to the model as the tool result. */
export type ToolModelResult<TOutput> =
  | {
      readonly ok: true;
      readonly output: TOutput;
      /** What to show the model in place of `output`, if the tool returned that (`Tool.result`). */
      readonly content?: ModelToolContent;
    }
  | { readonly ok: false; readonly error: ToolModelError };

const answers = new WeakSet<Error>();

/**
 * For an error that a tool throws to tell the model something, in words that everyone in the
 * chat may read: m4trix wrote them, or the server that the tool is of. It gets no `errorName`.
 */
export function asAnswer(error: Error): Error {
  answers.add(error);
  return error;
}

/** What the model gets of an error that a tool threw. */
export function executionError(cause: unknown): ToolModelError {
  const message = describeCause(cause) || 'The tool failed and did not say why';
  const isError = cause instanceof Error;
  if (isError && answers.has(cause)) return { kind: 'execution_error', message };
  return { kind: 'execution_error', message, errorName: (isError && cause.name) || 'Error' };
}

/** The error to throw for a call that failed, where another tool has made it. */
export function errorOf({
  message,
  errorName,
}: Pick<ToolModelError, 'message' | 'errorName'>): Error {
  const error = new Error(message);
  return errorName === undefined ? asAnswer(error) : error;
}

/** Maps a typed tool error to its model-facing form; `undefined` for anything else. */
export function toToolModelError(error: unknown): ToolModelError | undefined {
  if (isTagged<ToolInputError>(error, 'ToolInputError')) {
    return { kind: 'invalid_input', message: error.message, issues: error.issues };
  }
  // The model knows which tool it called.
  if (isTagged<ToolExecutionError>(error, 'ToolExecutionError')) return executionError(error.cause);
  if (isTagged<ToolTimeoutError>(error, 'ToolTimeoutError')) {
    return { kind: 'timeout', message: error.message };
  }
  if (isTagged<ToolOutputError>(error, 'ToolOutputError')) {
    // Without the issues, which are for whoever wrote the tool: other input does not fix them.
    return {
      kind: 'invalid_output',
      message:
        `Tool "${error.toolName}" returned an invalid result. This is a bug in the tool, not in ` +
        'your input; retrying with different arguments will not help.',
      errorName: error.name,
    };
  }
  return undefined;
}
