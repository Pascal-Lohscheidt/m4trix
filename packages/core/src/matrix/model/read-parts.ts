import type { UsageReport } from '../usage.js';
import type {
  ChatModel,
  ModelCallOptions,
  ModelFinish,
  ModelPart,
  ModelRequest,
} from './chat-model.js';
import { ModelError } from './model-error.js';

/**
 * @internal `source`, ended with `signal.reason` as soon as `signal` aborts, even when `source`
 * does not react to it. `source` is told to stop then, and when the reader stops early, but not
 * waited for: it may be the thing that hangs.
 */
export async function* untilAborted<T>(
  source: AsyncIterable<T>,
  signal?: AbortSignal,
): AsyncGenerator<T, void, undefined> {
  signal?.throwIfAborted();
  const iterator = source[Symbol.asyncIterator]();
  let interrupt: (() => void) | undefined;
  const onAbort = (): void => interrupt?.();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const next = await new Promise<IteratorResult<T>>((resolve, reject) => {
        interrupt = () => reject(signal?.reason);
        iterator.next().then(resolve, reject);
      });
      if (next.done) return;
      yield next.value;
      signal?.throwIfAborted();
    }
  } catch (error) {
    // Whatever broke once the signal had aborted, broke because of it.
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // A no-op for a source that has ended. How closing went matters to nobody.
    (async () => iterator.return?.())().catch(() => {});
  }
}

/** @internal A part, where the finish says which model answered. */
export type NamedPart =
  | Exclude<ModelPart, ModelFinish>
  | (ModelFinish & { readonly usage: UsageReport & { readonly model: string } });

/**
 * @internal The parts of one call, up to its `finish` part. Holds every model to what
 * {@link ChatModel} promises: ends on abort, and an answer that was cut off is an error.
 */
export async function* readParts(
  model: ChatModel,
  request: ModelRequest,
  options: ModelCallOptions,
): AsyncGenerator<NamedPart, void, undefined> {
  options.signal?.throwIfAborted();
  for await (const part of untilAborted(model.stream(request, options), options.signal)) {
    if (part.type === 'finish') {
      yield { ...part, usage: { ...part.usage, model: part.usage?.model ?? model.id } };
      return;
    }
    yield part;
  }
  throw new ModelError(`Model "${model.id}" ended its answer before it was finished.`, {
    isRetryable: true,
  });
}
