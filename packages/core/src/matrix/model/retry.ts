import { describeCause } from '../tool-errors.js';
import type { ChatModel, ModelCallOptions, ModelPart, ModelRequest } from './chat-model.js';
import { ModelError } from './model-error.js';
import { isRetryableError, retryAfterMs } from './provider-errors.js';
import { readParts } from './read-parts.js';

export type RetryOptions = {
  /** How many times to call the model, the first time included. Default 3. */
  readonly attempts?: number;
  /**
   * Milliseconds before the first retry; each one after waits twice as long. Up to half of it is
   * taken away at random, so that many callers do not come back at once. Default 1000. When the
   * provider says how long to wait (`retry-after`), that counts instead.
   */
  readonly delay?: number;
  /**
   * The longest wait, in milliseconds. A provider that asks for more is not called again: its
   * error is thrown right away, so that a fallback or the user can go on. Default 60000.
   */
  readonly maxDelay?: number;
  /** Which errors are worth a retry. Default `isRetryableError`. */
  readonly retryable?: (error: unknown) => boolean;
  /** Told about every retry before the wait, e.g. to log it. */
  readonly onRetry?: (retry: ModelRetry) => void;
};

export type ModelRetry = {
  readonly error: unknown;
  /** The attempt that failed, from 1. */
  readonly attempt: number;
  /** Milliseconds until the next one. */
  readonly delay: number;
};

/** The longest wait `setTimeout` can do; it fires at once for more. */
const LONGEST_TIMER = 2 ** 31 - 1;

/**
 * `model`, called again when a call fails for a reason that passes: see `isRetryableError`. Turn
 * the retries of your SDK off, or both add up (`aiSdkModel` does that for you).
 *
 * An answer that breaks off in the middle is retried too, from its start. A reader that has parts
 * of it needs to know: `onRestart` tells it to drop them. A reader that gave no `onRestart` gets
 * the error instead, never a second beginning.
 *
 * ```ts
 * const model = withFallback(withRetry(claude), withRetry(gpt, { attempts: 2 }));
 * ```
 */
export function withRetry(model: ChatModel, options: RetryOptions = {}): ChatModel {
  const { attempts = 3, delay = 1000, maxDelay = 60_000, onRetry } = options;
  const retryable = options.retryable ?? isRetryableError;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError(`withRetry: attempts must be a whole number from 1; got ${attempts}.`);
  }
  if (!(delay >= 0)) throw new RangeError(`withRetry: delay must be 0 or more; got ${delay}.`);
  if (!(maxDelay >= 0)) {
    throw new RangeError(`withRetry: maxDelay must be 0 or more; got ${maxDelay}.`);
  }

  return {
    id: model.id,
    stream: (request, callOptions = {}) => {
      let attempt = 0;
      return streamUntilAnswered(request, callOptions, model, (error) => {
        attempt += 1;
        if (attempt >= attempts || !retryable(error)) return undefined;
        const asked = retryAfterMs(error);
        if (asked !== undefined && asked > maxDelay) return undefined;
        const backoff = Math.min(maxDelay, delay * 2 ** (attempt - 1));
        const wait = asked ?? backoff * (0.5 + Math.random() / 2);
        return { model, wait, announce: () => onRetry?.({ error, attempt, delay: wait }) };
      });
    },
  };
}

/**
 * The first of the models that answers: the next one is asked when one fails, whatever the error
 * is. Which one answered is in `message.model` and `usage.model`. When all fail, throws a
 * `ModelError` with every error in `errors`.
 *
 * It does not wait or retry; wrap the models in `withRetry` for that. For answers that break off
 * in the middle the same goes as for `withRetry`.
 */
export function withFallback(model: ChatModel, ...others: ReadonlyArray<ChatModel>): ChatModel {
  const models = [model, ...others];
  return {
    id: model.id,
    stream: (request, callOptions = {}) => {
      const errors: unknown[] = [];
      return streamUntilAnswered(request, callOptions, model, (error) => {
        errors.push(error);
        const next = models[errors.length];
        if (next) return { model: next };
        if (errors.length === 1) return undefined;
        const reasons = errors.map((reason, i) => `${models[i]?.id}: ${describeCause(reason)}`);
        throw new ModelError(`No model answered. ${reasons.join('; ')}`, {
          cause: error,
          errors,
          isRetryable: errors.some(isRetryableError),
        });
      });
    },
  };
}

type NextCall = {
  readonly model: ChatModel;
  /** Milliseconds before it. */
  readonly wait?: number;
  /** Called once it is certain that the call will be made. */
  readonly announce?: () => void;
};

/** Calls one model after the other until one answers, or until `next` knows no further. */
async function* streamUntilAnswered(
  request: ModelRequest,
  { signal, onRestart }: ModelCallOptions,
  first: ChatModel,
  next: (error: unknown) => NextCall | undefined,
): AsyncGenerator<ModelPart, void, undefined> {
  /** Whether the reader has parts that a new call would make void. */
  let delivered = false;
  const restart =
    onRestart &&
    ((error: unknown): void => {
      onRestart(error);
      delivered = false;
    });
  const options = { ...(signal ? { signal } : {}), ...(restart ? { onRestart: restart } : {}) };

  let model = first;
  while (true) {
    try {
      for await (const part of readParts(model, request, options)) {
        delivered = true;
        yield part;
      }
      return;
    } catch (error) {
      signal?.throwIfAborted();
      const tellReader = delivered ? restart : () => {};
      if (!tellReader) throw error;
      const call = next(error);
      if (!call) throw error;
      tellReader(error);
      call.announce?.();
      if (call.wait) await sleep(call.wait, signal);
      model = call.model;
    }
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.min(ms, LONGEST_TIMER),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
