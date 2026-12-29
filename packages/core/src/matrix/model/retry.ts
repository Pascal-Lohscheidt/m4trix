import type * as Duration from 'effect/Duration';
import { LONGEST_TIMER, toMillis } from '../duration.js';
import { describeCause } from '../tool-errors.js';
import type { ChatModel, ModelCallOptions, ModelPart, ModelRequest } from './chat-model.js';
import { ModelError } from './model-error.js';
import { isRefusedRequest, isRetryableError, retryAfterMs } from './provider-errors.js';
import { readParts } from './read-parts.js';
import { withoutAnyReasoning } from './reasoning.js';

/** How a model is called again (`withRetry`, and `retry` of a loop agent). */
export type ModelRetryOptions = {
  /**
   * How many times to call the model, the first time included. Default 3. The one call without the
   * earlier reasoning (see `withRetry`) comes on top.
   */
  readonly attempts?: number;
  /**
   * The wait before the first retry, such as `'2 seconds'`, or a number of milliseconds; each one
   * after waits twice as long. Up to half of it is taken away at random, so that many callers do
   * not come back at once. Default one second. When the provider says how long to wait
   * (`retry-after`), that counts instead.
   */
  readonly delay?: Duration.Input;
  /**
   * The longest wait. A provider that asks for more is not called again: its error is thrown right
   * away, so that a fallback or the user can go on. Default one minute.
   */
  readonly maxDelay?: Duration.Input;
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
  readonly delayMs: number;
};

/**
 * `model`, called again when a call fails for a reason that passes: see `isRetryableError`. Turn
 * the retries of your SDK off, or both add up (`aiSdkModel` does that for you).
 *
 * An answer that breaks off in the middle is retried too, from its start. A reader that has parts
 * of it needs to know: `onRestart` tells it to drop them. A reader that gave no `onRestart` gets
 * the error instead, never a second beginning.
 *
 * A request that the provider refuses for good (400, 404, 413, 422) is sent once more without the
 * reasoning of earlier answers, if there is any in it. Reasoning is what goes bad in a conversation
 * that was fine: Claude takes it back only after exactly the prompt, tools and messages it was
 * thought after, and OpenAI forgets the ids it goes by. `leftOut` in the finish says that it
 * happened. When that is refused too, the first error is thrown.
 *
 * ```ts
 * const model = withFallback(withRetry(claude), withRetry(gpt, { attempts: 2 }));
 * ```
 */
export function withRetry(model: ChatModel, options: ModelRetryOptions = {}): ChatModel {
  const { attempts = 3, onRetry } = options;
  const retryable = options.retryable ?? isRetryableError;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError(`withRetry: attempts must be a whole number from 1; got ${attempts}.`);
  }
  const delay = waitOf('delay', options.delay ?? '1 second');
  const maxDelay = waitOf('maxDelay', options.maxDelay ?? '1 minute');

  return {
    id: model.id,
    stream: (request, callOptions = {}) => {
      let attempt = 0;
      let allowed = attempts;
      /** What the provider said about the request with all reasoning in it. */
      let refusal: { readonly error: unknown } | undefined;
      return streamUntilAnswered(request, callOptions, model, (error, hasBegun) => {
        attempt += 1;
        if (!retryable(error)) {
          if (hasBegun || !isRefusedRequest(error)) return undefined;
          if (refusal) throw refusal.error;
          const messages = withoutAnyReasoning(request.messages);
          if (!messages) return undefined;
          refusal = { error };
          allowed += 1;
          return {
            model: askedWithout(model, { ...request, messages }),
            announce: () => onRetry?.({ error, attempt, delayMs: 0 }),
          };
        }
        if (attempt >= allowed) return undefined;
        const asked = retryAfterMs(error);
        if (asked !== undefined && asked > maxDelay) return undefined;
        const backoff = Math.min(maxDelay, delay * 2 ** (attempt - 1));
        const wait = asked ?? backoff * (0.5 + Math.random() / 2);
        return { wait, announce: () => onRetry?.({ error, attempt, delayMs: wait }) };
      });
    },
  };
}

/** The option in milliseconds. */
function waitOf(name: 'delay' | 'maxDelay', wait: Duration.Input): number {
  const millis = toMillis(wait);
  if (millis >= 0) return millis;
  throw new RangeError(
    `withRetry: ${name} must be a duration such as '2 seconds'; got ${String(wait)}.`,
  );
}

/** `model`, which gets `request` whatever it is asked: the one without reasoning. */
const askedWithout = (model: ChatModel, request: ModelRequest): ChatModel => ({
  id: model.id,
  async *stream(_, options) {
    for await (const part of model.stream(request, options)) {
      yield part.type === 'finish' ? { ...part, leftOut: 'reasoning' } : part;
    }
  },
});

/**
 * The first of the models that answers: the next one is asked when one fails, whatever the error
 * is. Which one answered is in `message.model` and `usage.model`. When all fail, throws a
 * `ModelError` with every error in `errors`.
 *
 * It does not wait or retry; wrap each model in `withRetry` for that. Otherwise a model that no
 * longer takes the reasoning in a conversation loses it to the next one for good. For answers that
 * break off in the middle the same goes as for `withRetry`.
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
  /** Default: the one that failed, again. */
  readonly model?: ChatModel;
  /** Milliseconds before it. */
  readonly wait?: number;
  /** Called once it is certain that the call will be made. */
  readonly announce?: () => void;
};

/**
 * Calls one model after the other until one answers, or until `next` knows no further. `hasBegun`
 * tells it that the call failed in the middle of its answer.
 */
async function* streamUntilAnswered(
  request: ModelRequest,
  { signal, onRestart }: ModelCallOptions,
  first: ChatModel,
  next: (error: unknown, hasBegun: boolean) => NextCall | undefined,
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
      const call = next(error, delivered);
      if (!call) throw error;
      tellReader(error);
      call.announce?.();
      if (call.wait) await sleep(call.wait, signal);
      model = call.model ?? model;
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
