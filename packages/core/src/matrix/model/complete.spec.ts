// @vitest-environment node
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import type {
  ChatModel,
  ModelAssistantMessage,
  ModelCallOptions,
  ModelPart,
  ModelRequest,
  ModelToolCall,
} from './chat-model.js';
import { completeModel, type ModelCompletion } from './complete.js';

const request: ModelRequest = { messages: [{ role: 'user', content: 'Hi' }] };
const finish: ModelPart = { type: 'finish', finishReason: 'stop' };

/** A model that streams `parts`, and throws the ones that are errors. */
const modelOf = (...parts: Array<ModelPart | Error>): ChatModel => ({
  id: 'fake',
  async *stream() {
    for (const part of parts) {
      if (part instanceof Error) throw part;
      yield part;
    }
  },
});

describe('complete', () => {
  test('puts the deltas of an answer together into one message', async () => {
    const model = modelOf(
      { type: 'reasoning-delta', text: 'Easy' },
      { type: 'reasoning-delta', text: '.' },
      { type: 'text-delta', text: 'Hel' },
      { type: 'text-delta', text: 'lo' },
      { type: 'finish', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2 } },
    );

    const completion = await completeModel(model, request);

    expect(completion).toStrictEqual({
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Easy.' },
          { type: 'text', text: 'Hello' },
        ],
        model: 'fake',
      },
      text: 'Hello',
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 3, outputTokens: 2, model: 'fake' },
    });
    expectTypeOf(completion).toEqualTypeOf<ModelCompletion>();
    expectTypeOf(completion.message).toEqualTypeOf<ModelAssistantMessage>();
    expectTypeOf(completion.toolCalls).toEqualTypeOf<ReadonlyArray<ModelToolCall>>();
  });

  test('keeps texts with different ids apart, also when they arrive interleaved', async () => {
    const { message, text } = await completeModel(
      modelOf(
        { type: 'text-delta', id: 'a', text: 'A1' },
        { type: 'text-delta', id: 'b', text: 'B1' },
        { type: 'text-delta', id: 'a', text: 'A2' },
        { type: 'reasoning-delta', id: 'a', text: 'R' },
        finish,
      ),
      request,
    );

    expect(message.content).toEqual([
      { type: 'text', text: 'A1A2' },
      { type: 'text', text: 'B1' },
      { type: 'reasoning', text: 'R' },
    ]);
    expect(text).toBe('A1A2B1');
  });

  test('without ids, a tool call or reasoning in between starts a new text', async () => {
    const { message } = await completeModel(
      modelOf(
        { type: 'text-delta', text: 'one' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: {} },
        { type: 'text-delta', text: 'two' },
        { type: 'reasoning-delta', text: 'hm' },
        { type: 'text-delta', text: 'three' },
        finish,
      ),
      request,
    );

    expect(message.content).toMatchObject([
      { text: 'one' },
      { type: 'tool-call' },
      { text: 'two' },
      { type: 'reasoning', text: 'hm' },
      { text: 'three' },
    ]);
  });

  test('keeps the last provider data of a part, and a part that has nothing else', async () => {
    const { message } = await completeModel(
      modelOf(
        { type: 'reasoning-delta', id: '1', text: 'Hm', providerData: { acme: { id: 'r1' } } },
        { type: 'reasoning-delta', id: '1', text: '', providerData: { acme: { sig: 'abc' } } },
        { type: 'reasoning-delta', id: '2', text: '', providerData: { acme: { secret: 'x' } } },
        { type: 'text-delta', id: '3', text: '' },
        finish,
      ),
      request,
    );

    expect(message.content).toStrictEqual([
      { type: 'reasoning', text: 'Hm', providerData: { acme: { sig: 'abc' } } },
      { type: 'reasoning', text: '', providerData: { acme: { secret: 'x' } } },
    ]);
  });

  test('returns the tool calls, invalid ones included, and keeps them in the message', async () => {
    const calls: ModelToolCall[] = [
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'search',
        input: { q: 'x' },
        providerData: { acme: { sig: 's' } },
      },
      { type: 'tool-call', toolCallId: 'c2', toolName: 'search', invalidInput: '{"q":' },
    ];
    const completion = await completeModel(
      modelOf(...calls, { type: 'finish', finishReason: 'tool-calls' }),
      request,
    );

    expect(completion.toolCalls).toStrictEqual(calls);
    expect(completion.message.content).toStrictEqual(calls);
    expect(completion.finishReason).toBe('tool-calls');
    expect(completion.text).toBe('');
  });

  test('gives a message that is the same after a round trip through JSON', async () => {
    const { message } = await completeModel(
      modelOf(
        { type: 'reasoning-delta', text: 'Hm', providerData: { acme: { sig: 'abc', n: null } } },
        { type: 'text-delta', text: 'Hi' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: { q: ['x', 1] } },
        finish,
      ),
      request,
    );

    expect(JSON.parse(JSON.stringify(message))).toStrictEqual(message);
  });

  test('reports the model a part names, else the id of the model', async () => {
    const named: ModelPart = { type: 'finish', finishReason: 'stop', usage: { model: 'other' } };

    const completion = await completeModel(modelOf(named), request);
    expect(completion.usage).toEqual({ model: 'other' });
    expect(completion.message.model).toBe('other');
    expect((await completeModel(modelOf(finish), request)).usage).toEqual({ model: 'fake' });
  });

  test('hands every text to onText and every part to onPart, as it arrives', async () => {
    const seen: string[] = [];
    const model: ChatModel = {
      id: 'fake',
      async *stream() {
        seen.push('start');
        yield { type: 'reasoning-delta', text: 'Hm' };
        yield { type: 'text-delta', text: 'Hel' };
        seen.push('between');
        yield { type: 'text-delta', text: 'lo' };
        yield { type: 'text-delta', text: '', providerData: { acme: {} } };
        yield finish;
      },
    };

    await completeModel(model, request, {
      onText: (delta) => seen.push(`text ${delta}`),
      onPart: (part) => seen.push(part.type),
    });

    expect(seen).toEqual([
      'start',
      'reasoning-delta',
      'text-delta',
      'text Hel',
      'between',
      'text-delta',
      'text lo',
      'text-delta',
      'finish',
    ]);
  });

  test('throws what the model throws', async () => {
    const boom = new Error('boom');
    await expect(
      completeModel(modelOf({ type: 'text-delta', text: 'Hel' }, boom), request),
    ).rejects.toBe(boom);
  });

  test('throws it also when the stream then fails to close', async () => {
    const broken: ChatModel = {
      id: 'fake',
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new Error('Overloaded')),
          return: () => {
            throw new Error('already closed');
          },
        }),
      }),
    };

    await expect(completeModel(broken, request)).rejects.toThrow('Overloaded');
  });

  test('a stream without a finish part was cut off, which is an error worth a retry', async () => {
    await expect(
      completeModel(modelOf({ type: 'text-delta', text: 'Hel' }), request),
    ).rejects.toMatchObject({
      _tag: 'ModelError',
      message: 'Model "fake" ended its answer before it was finished.',
      isRetryable: true,
    });
  });

  test('does not wait for a stream that stays open after its finish part', async () => {
    const closed = vi.fn();
    const model: ChatModel = {
      id: 'fake',
      async *stream() {
        try {
          yield finish;
          await new Promise(() => {});
        } finally {
          closed();
        }
      },
    };

    await expect(completeModel(model, request)).resolves.toMatchObject({ finishReason: 'stop' });
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe('completeModel, aborted', () => {
  test('throws the reason of the abort, also when the model ignores the signal', async () => {
    const controller = new AbortController();
    const model: ChatModel = {
      id: 'deaf',
      async *stream() {
        yield { type: 'text-delta', text: 'Hel' };
        await new Promise(() => {});
      },
    };
    const reason = new Error('stopped by the user');

    const pending = completeModel(model, request, {
      signal: controller.signal,
      onText: () => setTimeout(() => controller.abort(reason), 1),
    });

    await expect(pending).rejects.toBe(reason);
  });

  test('does not call the model when the signal has aborted before', async () => {
    const stream = vi.fn(modelOf(finish).stream);
    const reason = new Error('too late');

    await expect(
      completeModel({ id: 'fake', stream }, request, { signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(stream).not.toHaveBeenCalled();
  });

  test('throws the reason, not the error a model makes of the abort', async () => {
    const controller = new AbortController();
    const model: ChatModel = {
      id: 'fetching',
      async *stream(_request, { signal } = {}) {
        yield { type: 'text-delta', text: 'Hel' };
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('socket closed')));
        });
      },
    };
    const reason = new Error('stopped by the user');

    const pending = completeModel(model, request, {
      signal: controller.signal,
      onText: () => controller.abort(reason),
    });

    await expect(pending).rejects.toBe(reason);
  });

  test('ends the stream when a callback throws', async () => {
    const closed = vi.fn();
    const model: ChatModel = {
      id: 'fake',
      async *stream() {
        try {
          yield { type: 'text-delta', text: 'Hel' };
          yield finish;
        } finally {
          closed();
        }
      },
    };
    const boom = new Error('no client');

    await expect(
      completeModel(model, request, {
        signal: new AbortController().signal,
        onText: () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

describe('completeModel, when a wrapper starts over', () => {
  /** Streams `before`, breaks, asks to start over the way `withRetry` does, streams `after`. */
  const restarting = (error: Error, before: ModelPart[], after: ModelPart[]): ChatModel => ({
    id: 'fake',
    async *stream(_request: ModelRequest, { onRestart }: ModelCallOptions = {}) {
      yield* before;
      if (!onRestart) throw error;
      onRestart(error);
      yield* after;
    },
  });
  const hel: ModelPart = { type: 'text-delta', text: 'Hel' };
  const hello: ModelPart = { type: 'text-delta', text: 'Hello' };
  const overloaded = new Error('overloaded');

  test('drops what it had collected', async () => {
    const { text, message } = await completeModel(
      restarting(overloaded, [{ type: 'reasoning-delta', text: 'Hm' }, hel], [hello, finish]),
      request,
    );

    expect(text).toBe('Hello');
    expect(message.content).toEqual([{ type: 'text', text: 'Hello' }]);
  });

  test('tells onRestart, so that a client can drop the text it got', async () => {
    const seen: unknown[] = [];
    await completeModel(restarting(overloaded, [hel], [hello, finish]), request, {
      onText: (delta) => seen.push(delta),
      onRestart: (error) => seen.push(error),
    });

    expect(seen).toEqual(['Hel', overloaded, 'Hello']);
  });

  test('fails when text went to onText and nobody can take it back', async () => {
    const seen: string[] = [];
    await expect(
      completeModel(restarting(overloaded, [hel], [hello, finish]), request, {
        onText: (delta) => seen.push(delta),
      }),
    ).rejects.toBe(overloaded);
    expect(seen).toEqual(['Hel']);
  });

  test('starts over silently while onText has got nothing', async () => {
    const onText = vi.fn();
    const onRestart = vi.fn();
    const thinking: ModelPart = { type: 'reasoning-delta', text: 'Hm' };

    for (const options of [{ onText }, { onText, onRestart }]) {
      const model = restarting(overloaded, [thinking], [hello, finish]);
      await expect(completeModel(model, request, options)).resolves.toMatchObject({
        text: 'Hello',
      });
    }
    expect(onRestart).not.toHaveBeenCalled();
  });

  test('counts every part that went to onPart', async () => {
    const thinking: ModelPart = { type: 'reasoning-delta', text: 'Hm' };
    const model = restarting(overloaded, [thinking], [hello, finish]);

    await expect(completeModel(model, request, { onPart: () => {} })).rejects.toBe(overloaded);
  });
});
