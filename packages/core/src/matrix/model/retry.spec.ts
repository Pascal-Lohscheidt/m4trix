// @vitest-environment node
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import type { ChatModel, ModelPart, ModelRequest } from './chat-model.js';
import { completeModel } from './complete.js';
import { type ModelRetry, withFallback, withRetry } from './retry.js';

const request: ModelRequest = { messages: [{ role: 'user', content: 'Hi' }] };
const text = (value: string): ModelPart => ({ type: 'text-delta', text: value });
const finish: ModelPart = { type: 'finish', finishReason: 'stop' };
/** `finish` as it reaches the reader: it says who answered. */
const finished: ModelPart = { ...finish, usage: { model: 'scripted' } };
const httpError = (status: number, headers: Record<string, string> = {}): Error =>
  Object.assign(new Error(`HTTP ${status}`), { status, headers });

/** A model whose calls follow a script: the parts of a call, the last one possibly an error. */
const scripted = (...calls: Array<Array<ModelPart | Error>>) => {
  const stream = vi.fn(async function* (
    _request: ModelRequest,
    _options?: { signal?: AbortSignal },
  ): AsyncGenerator<ModelPart> {
    for (const part of calls[stream.mock.calls.length - 1] ?? []) {
      if (part instanceof Error) throw part;
      yield part;
    }
  });
  return { id: 'scripted', stream };
};

const collect = async (parts: AsyncIterable<ModelPart>): Promise<ModelPart[]> => {
  const all: ModelPart[] = [];
  for await (const part of parts) all.push(part);
  return all;
};

/** Settles `promise` while time passes; returns how much passed until then. */
const elapsed = async (promise: Promise<unknown>): Promise<number> => {
  const start = Date.now();
  let end = start;
  const settled = promise.then(
    () => {
      end = Date.now();
    },
    () => {
      end = Date.now();
    },
  );
  await vi.runAllTimersAsync();
  await settled;
  return end - start;
};

beforeEach(() => {
  vi.useFakeTimers();
  // The whole backoff: jitter takes away up to half of it.
  vi.spyOn(Math, 'random').mockReturnValue(1);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('withRetry', () => {
  test('calls again after an error worth it, with the same request and signal', async () => {
    const model = scripted([httpError(529)], [httpError(503)], [text('Hi'), finish]);
    const { signal } = new AbortController();

    const parts = collect(withRetry(model).stream(request, { signal }));
    await vi.runAllTimersAsync();

    await expect(parts).resolves.toEqual([text('Hi'), finished]);
    expect(model.stream).toHaveBeenCalledTimes(3);
    for (const [seen, options] of model.stream.mock.calls) {
      expect(seen).toBe(request);
      expect(options?.signal).toBe(signal);
    }
  });

  test('is a model with the id of the one it wraps', () => {
    const model = withRetry(scripted());
    expect(model.id).toBe('scripted');
    expectTypeOf(model).toEqualTypeOf<ChatModel>();
  });

  test('gives up after three attempts with the last error', async () => {
    const last = httpError(500);
    const model = scripted([httpError(529)], [httpError(503)], [last], [finish]);

    const completion = completeModel(withRetry(model), request);
    completion.catch(() => {});
    await vi.runAllTimersAsync();

    await expect(completion).rejects.toBe(last);
    expect(model.stream).toHaveBeenCalledTimes(3);
  });

  test('attempts counts the first call', async () => {
    const model = scripted([httpError(500)], [finish]);
    await expect(completeModel(withRetry(model, { attempts: 1 }), request)).rejects.toThrow(
      'HTTP 500',
    );
    expect(model.stream).toHaveBeenCalledTimes(1);
  });

  test('throws an error that another call would not change at once', async () => {
    const model = scripted([httpError(401)], [finish]);
    await expect(completeModel(withRetry(model), request)).rejects.toThrow('HTTP 401');
    expect(model.stream).toHaveBeenCalledTimes(1);
  });

  test('retryable decides instead of the built-in rules', async () => {
    const retryable = vi.fn((error: unknown) => error instanceof RangeError);
    const model = scripted([new RangeError('x')], [httpError(500)], [finish]);

    const completion = completeModel(withRetry(model, { retryable }), request);
    completion.catch(() => {});
    await vi.runAllTimersAsync();

    await expect(completion).rejects.toThrow('HTTP 500');
    expect(retryable).toHaveBeenCalledTimes(2);
  });

  test('retries an answer that was cut off without an error', async () => {
    const model = scripted([], [text('Hi'), finish]);
    const completion = completeModel(withRetry(model), request);
    await vi.runAllTimersAsync();
    await expect(completion).resolves.toMatchObject({ text: 'Hi' });
  });

  describe('waits', () => {
    const failing = (error: Error, calls: number) =>
      scripted(...Array.from({ length: calls }, () => [error]));

    test('twice as long each time, up to maxDelay', async () => {
      const waits: number[] = [];
      const onRetry = ({ delayMs }: ModelRetry) => waits.push(delayMs);
      const model = failing(httpError(500), 6);
      const options = { attempts: 6, delay: 100, maxDelay: 500, onRetry };

      const passed = await elapsed(completeModel(withRetry(model, options), request));

      expect(waits).toEqual([100, 200, 400, 500, 500]);
      expect(passed).toBe(1700);
    });

    test('as long as durations say', async () => {
      const model = failing(httpError(500), 4);
      const options = { attempts: 4, delay: '2 seconds', maxDelay: { seconds: 5 } } as const;
      expect(await elapsed(completeModel(withRetry(model, options), request))).toBe(
        2000 + 4000 + 5000,
      );

      const asked = failing(httpError(429, { 'retry-after': '61' }), 2);
      const patient = { attempts: 2, maxDelay: '2 minutes' } as const;
      expect(await elapsed(completeModel(withRetry(asked, patient), request))).toBe(61_000);
    });

    test('a second before the first retry by default', async () => {
      expect(await elapsed(completeModel(withRetry(failing(httpError(500), 3)), request))).toBe(
        3000,
      );
    });

    test('with jitter that takes away up to half', async () => {
      vi.mocked(Math.random).mockReturnValueOnce(0).mockReturnValueOnce(0.5);
      const model = failing(httpError(500), 3);
      expect(await elapsed(completeModel(withRetry(model, { delay: 100 }), request))).toBe(
        50 + 150,
      );
    });

    test('as long as retry-after says', async () => {
      const model = failing(httpError(429, { 'retry-after': '7' }), 2);
      expect(await elapsed(completeModel(withRetry(model, { attempts: 2 }), request))).toBe(7000);
    });

    test('not at all when retry-after asks for more than maxDelay: it throws right away', async () => {
      const model = failing(httpError(429, { 'retry-after': '61' }), 2);
      const completion = completeModel(withRetry(model), request);
      completion.catch(() => {});

      expect(await elapsed(completion)).toBe(0);
      await expect(completion).rejects.toThrow('HTTP 429');
      expect(model.stream).toHaveBeenCalledTimes(1);
    });

    test('at most as long as a timer can', async () => {
      const month = String(30 * 24 * 60 * 60);
      const model = failing(httpError(429, { 'retry-after': month }), 2);
      const options = { attempts: 2, maxDelay: Number.POSITIVE_INFINITY };
      expect(await elapsed(completeModel(withRetry(model, options), request))).toBe(2 ** 31 - 1);
    });
  });

  test('reports every retry, not the error it gives up with', async () => {
    const [first, second] = [httpError(500), httpError(503)];
    const onRetry = vi.fn();
    const model = scripted([first], [second], [httpError(500)]);

    await elapsed(completeModel(withRetry(model, { delay: 100, onRetry }), request));

    expect(onRetry.mock.calls).toEqual([
      [{ error: first, attempt: 1, delayMs: 100 }],
      [{ error: second, attempt: 2, delayMs: 200 }],
    ]);
  });

  describe('when the provider refuses the reasoning of earlier answers', () => {
    const answered: ModelRequest = {
      system: 'Be kind.',
      messages: [
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Hm.', providerData: { claude: { signature: 'x' } } },
            { type: 'text', text: 'Hi.' },
          ],
        },
        { role: 'user', content: 'And?' },
      ],
    };
    const lean = {
      ...answered,
      messages: answered.messages.map((message) =>
        message.role === 'assistant'
          ? { role: 'assistant', content: [{ type: 'text', text: 'Hi.' }] }
          : message,
      ),
    };

    test.each([1, 3])('asks once more without it, and says so (%i attempts)', async (attempts) => {
      const refused = httpError(400);
      const model = scripted([refused], [text('Hi'), finish]);
      const onRetry = vi.fn();

      const completion = await completeModel(withRetry(model, { attempts, onRetry }), answered);

      expect(completion).toMatchObject({ text: 'Hi', leftOut: 'reasoning' });
      expect(completion.usage.model).toBe('scripted');
      expect(model.stream.mock.calls.map(([seen]) => seen)).toEqual([answered, lean]);
      expect(onRetry.mock.calls).toEqual([[{ error: refused, attempt: 1, delayMs: 0 }]]);
    });

    test('stays without it for the retries that come after', async () => {
      const model = scripted([httpError(400)], [httpError(529)], [httpError(529)], [finish]);

      const completion = completeModel(withRetry(model), answered);
      await vi.runAllTimersAsync();

      expect((await completion).leftOut).toBe('reasoning');
      expect(model.stream.mock.calls.map(([seen]) => seen)).toEqual([answered, lean, lean, lean]);
    });

    test('throws the first error when it is refused too: that one is about the whole', async () => {
      const [first, second] = [httpError(413), httpError(400)];
      const model = scripted([first], [second], [finish]);

      await expect(completeModel(withRetry(model), answered)).rejects.toBe(first);
      expect(model.stream).toHaveBeenCalledTimes(2);
    });

    test('before the next model of a fallback is asked, when each has a withRetry', async () => {
      const first = scripted([httpError(400)], [text('Hi'), finish]);
      const second = scripted([text('Me'), finish]);

      const model = withFallback(withRetry(first), withRetry(second));
      expect(await completeModel(model, answered)).toMatchObject({
        text: 'Hi',
        leftOut: 'reasoning',
      });
      expect(second.stream).not.toHaveBeenCalled();
    });

    test('does so for all models of a fallback, when none of them has withRetry', async () => {
      const first = scripted([httpError(400)], [text('Hi'), finish]);
      const second = scripted([httpError(401)]);

      const model = withRetry(withFallback(first, second), { attempts: 1 });
      expect(await completeModel(model, answered)).toMatchObject({
        text: 'Hi',
        leftOut: 'reasoning',
      });
    });

    test.each([
      ['an error that is not about the request', [httpError(401)], answered],
      ['a request that has none', [httpError(400)], request],
      ['an answer that had begun', [text('Hel'), httpError(400)], answered],
    ])('does not ask again for %s', async (_name, call, asked) => {
      const model = scripted(call, [finish]);

      await expect(completeModel(withRetry(model), asked)).rejects.toThrow('HTTP 4');
      expect(model.stream).toHaveBeenCalledTimes(1);
    });

    test('retryable goes first', async () => {
      const model = scripted([httpError(404)], [httpError(404)], [text('Hi'), finish]);
      const flaky = withRetry(model, { retryable: () => true });

      const completion = completeModel(flaky, answered);
      await vi.runAllTimersAsync();

      expect(await completion).not.toHaveProperty('leftOut');
      for (const [seen] of model.stream.mock.calls) expect(seen).toBe(answered);
    });
  });

  test.each([
    [{ attempts: 0 }, /attempts/],
    [{ attempts: 1.5 }, /attempts/],
    [{ delay: -1 }, /delay/],
    [{ delay: Number.NaN }, /delay/],
    [{ delay: 'soon' as '1 second' }, /delay .*'2 seconds'; got soon/],
    [{ maxDelay: -1 }, /maxDelay/],
    [{ maxDelay: { seconds: Number.NaN } }, /maxDelay/],
  ])('refuses %o', (options, message) => {
    expect(() => withRetry(scripted(), options)).toThrow(RangeError);
    expect(() => withRetry(scripted(), options)).toThrow(message);
  });

  describe('aborted', () => {
    const reason = new Error('stopped by the user');

    test('while it waits: throws the reason at once and does not call again', async () => {
      const controller = new AbortController();
      const model = scripted([httpError(500)], [finish]);
      const completion = completeModel(withRetry(model), request, { signal: controller.signal });
      setTimeout(() => controller.abort(reason), 10);

      expect(await elapsed(completion)).toBe(10);
      await expect(completion).rejects.toBe(reason);
      expect(model.stream).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    test('by the one who is told about the retry: does not even start to wait', async () => {
      const controller = new AbortController();
      const model = scripted([httpError(500)], [finish]);
      const completion = completeModel(
        withRetry(model, { onRetry: () => controller.abort(reason) }),
        request,
        { signal: controller.signal },
      );

      expect(await elapsed(completion)).toBe(0);
      await expect(completion).rejects.toBe(reason);
      expect(model.stream).toHaveBeenCalledTimes(1);
    });

    test('while it calls: no retry, although the error looks like one', async () => {
      const controller = new AbortController();
      const onRetry = vi.fn();
      const model: ChatModel = {
        id: 'x',
        // biome-ignore lint/correctness/useYield: it fails before its first part
        async *stream() {
          controller.abort(reason);
          throw httpError(500);
        },
      };

      const completion = completeModel(withRetry(model, { onRetry }), request, {
        signal: controller.signal,
      });
      await expect(completion).rejects.toBe(reason);
      expect(onRetry).not.toHaveBeenCalled();
    });

    test('leaves no listener on the signal', async () => {
      const controller = new AbortController();
      const added = vi.spyOn(controller.signal, 'addEventListener');
      const removed = vi.spyOn(controller.signal, 'removeEventListener');
      const model = scripted([httpError(500)], [text('Hi'), finish]);

      await elapsed(completeModel(withRetry(model), request, { signal: controller.signal }));

      expect(added).toHaveBeenCalled();
      expect(removed.mock.calls.length).toBeGreaterThanOrEqual(added.mock.calls.length);
    });
  });

  describe('when a stream breaks after its first parts', () => {
    const broken = httpError(529);

    test('throws to a reader that cannot start over', async () => {
      const model = scripted([text('Hel'), broken], [text('Hello'), finish]);
      const seen: ModelPart[] = [];

      const reading = (async () => {
        for await (const part of withRetry(model).stream(request)) seen.push(part);
      })();

      await expect(reading).rejects.toBe(broken);
      expect(seen).toEqual([text('Hel')]);
      expect(model.stream).toHaveBeenCalledTimes(1);
    });

    test('tells a reader that can, before it waits', async () => {
      const model = scripted([text('Hel'), broken], [text('Hello'), finish]);
      const seen: unknown[] = [];
      const parts = withRetry(model, {
        onRetry: () => seen.push('retry'),
      }).stream(request, { onRestart: (error) => seen.push(error) });

      const reading = (async () => {
        for await (const part of parts) seen.push(part);
      })();
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([text('Hel'), broken, 'retry']);
      await vi.runAllTimersAsync();
      await reading;

      expect(seen.slice(3)).toEqual([text('Hello'), finished]);
    });

    test('does not start over for its last error, nor for one that is final', async () => {
      const onRestart = vi.fn();
      const last = scripted([text('Hel'), broken]);
      const final = scripted([text('Hel'), httpError(400)]);

      await expect(
        collect(withRetry(last, { attempts: 1 }).stream(request, { onRestart })),
      ).rejects.toBe(broken);
      await expect(collect(withRetry(final).stream(request, { onRestart }))).rejects.toThrow();
      expect(onRestart).not.toHaveBeenCalled();
    });

    test('does not report a retry that the reader refused', async () => {
      const onRetry = vi.fn();
      const model = scripted([text('Hel'), broken], [text('Hello'), finish]);

      await expect(
        completeModel(withRetry(model, { onRetry }), request, { onText: () => {} }),
      ).rejects.toBe(broken);
      expect(onRetry).not.toHaveBeenCalled();
    });

    test('gives one clean answer through complete', async () => {
      const model = scripted([text('Hel'), broken], [text('Hello'), finish]);
      const shown: string[] = [];

      const completion = completeModel(withRetry(model), request, {
        onText: (delta) => shown.push(delta),
        onRestart: () => shown.splice(0),
      });
      await vi.runAllTimersAsync();

      expect((await completion).text).toBe('Hello');
      expect(shown).toEqual(['Hello']);
    });
  });
});

describe('withFallback', () => {
  const named = (id: string, model: ReturnType<typeof scripted>) => ({ ...model, id });

  test('asks the next model when one fails, and says who answered', async () => {
    const first = named('first', scripted([httpError(401)]));
    const second = named('second', scripted([text('Hi'), finish]));

    const completion = await completeModel(withFallback(first, second), request);

    expect(completion.message).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'Hi' }],
      model: 'second',
    });
    expect(completion.usage.model).toBe('second');
  });

  test('keeps the usage of the model that answered, with the name it gave itself', async () => {
    const usage = { inputTokens: 3, model: 'second-2026' };
    const second = scripted([{ type: 'finish', finishReason: 'stop', usage }]);

    const completion = await completeModel(
      withFallback(scripted([httpError(500)]), named('second', second)),
      request,
    );
    expect(completion.usage).toEqual(usage);
  });

  test('does not touch the others while the first one answers', async () => {
    const second = scripted([finish]);
    const model = withFallback(named('first', scripted([text('Hi'), finish])), second);

    expect((await completeModel(model, request)).message.model).toBe('first');
    expect(model.id).toBe('first');
    expect(second.stream).not.toHaveBeenCalled();
  });

  test('throws one error with all of them when no model answered', async () => {
    const errors = [httpError(401), httpError(529)];
    const model = withFallback(
      named('first', scripted([errors[0] as Error])),
      named('second', scripted([errors[1] as Error])),
    );

    await expect(completeModel(model, request)).rejects.toMatchObject({
      name: 'ModelError',
      message: 'No model answered. first: HTTP 401; second: HTTP 529',
      errors,
      cause: errors[1],
      isRetryable: true,
    });
  });

  test('is not worth a retry when no model would answer the second time', async () => {
    const model = withFallback(scripted([httpError(401)]), scripted([httpError(400)]));
    await expect(completeModel(model, request)).rejects.toMatchObject({ isRetryable: false });
  });

  test('throws the error itself when there was only one model', async () => {
    const error = httpError(401);
    await expect(completeModel(withFallback(scripted([error])), request)).rejects.toBe(error);
  });

  test('does not go on after an abort', async () => {
    const reason = new Error('stopped by the user');
    const controller = new AbortController();
    const first: ChatModel = {
      id: 'first',
      // biome-ignore lint/correctness/useYield: it fails before its first part
      async *stream() {
        controller.abort(reason);
        throw httpError(500);
      },
    };
    const second = scripted([finish]);

    await expect(
      completeModel(withFallback(first, second), request, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(second.stream).not.toHaveBeenCalled();
  });

  test('starts over after the first parts only for a reader that can', async () => {
    const broken = httpError(500);
    const models = () =>
      withFallback(scripted([text('Hel'), broken]), scripted([text('Hello'), finish]));

    await expect(collect(models().stream(request))).rejects.toBe(broken);

    const onRestart = vi.fn();
    await expect(collect(models().stream(request, { onRestart }))).resolves.toEqual([
      text('Hel'),
      text('Hello'),
      finished,
    ]);
    expect(onRestart.mock.calls).toEqual([[broken]]);
  });

  test('retries each model before it goes on to the next, and restarts once per void answer', async () => {
    const [cut, refused] = [httpError(529), httpError(401)];
    const first = scripted([text('Hel'), cut], [refused]);
    const second = scripted([text('Hello'), finish]);
    const onRestart = vi.fn();

    const parts = collect(
      withFallback(withRetry(first), withRetry(second)).stream(request, { onRestart }),
    );
    await vi.runAllTimersAsync();

    await expect(parts).resolves.toHaveLength(3);
    expect(first.stream).toHaveBeenCalledTimes(2);
    expect(onRestart.mock.calls).toEqual([[cut]]);
  });
});
