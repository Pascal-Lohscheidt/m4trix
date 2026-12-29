import { describe, expect, expectTypeOf, test } from 'vitest';
import type { ChatModel, ModelPart, ModelRequest } from '../matrix/model/chat-model.js';
import { completeModel } from '../matrix/model/complete.js';
import { withFallback, withRetry } from '../matrix/model/retry.js';
import { scriptedModel } from './scripted-model.js';

const request: ModelRequest = { messages: [{ role: 'user', content: 'Hi' }] };

const collect = async (parts: AsyncIterable<ModelPart>): Promise<ModelPart[]> => {
  const all: ModelPart[] = [];
  for await (const part of parts) all.push(part);
  return all;
};

describe('scriptedModel', () => {
  test('answers with one turn after the other', async () => {
    const model = scriptedModel(['Hello', 'Bye']);
    expectTypeOf(model).toMatchTypeOf<ChatModel>();

    expect(await completeModel(model, request)).toEqual({
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello' }],
        model: 'scripted',
      },
      text: 'Hello',
      toolCalls: [],
      finishReason: 'stop',
      usage: { model: 'scripted' },
    });
    expect((await completeModel(model, request)).text).toBe('Bye');
  });

  test('streams reasoning, text in pieces, and tool calls', async () => {
    const model = scriptedModel([
      {
        reasoning: 'Hm.',
        text: ['Let me ', 'look.'],
        toolCalls: [{ toolName: 'search', input: { q: 'm4trix' } }, { toolName: 'now' }],
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    ]);

    expect(await collect(model.stream(request))).toStrictEqual([
      { type: 'reasoning-delta', text: 'Hm.' },
      { type: 'text-delta', text: 'Let me ' },
      { type: 'text-delta', text: 'look.' },
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'search', input: { q: 'm4trix' } },
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'now', input: {} },
      {
        type: 'finish',
        finishReason: 'tool-calls',
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    ]);
  });

  test('numbers tool calls across turns, or uses the id of the script', async () => {
    const call = { toolName: 'now' };
    const model = scriptedModel([
      { toolCalls: [call] },
      { toolCalls: [{ ...call, toolCallId: 'mine' }, call] },
    ]);
    const ids = async () =>
      (await completeModel(model, request)).toolCalls.map(({ toolCallId }) => toolCallId);
    expect([...(await ids()), ...(await ids())]).toEqual(['call-1', 'mine', 'call-2']);
  });

  test('can write broken tool input and stop for any reason', async () => {
    const model = scriptedModel([
      { toolCalls: [{ toolName: 'search', invalidInput: '{"q": "m4' }], finishReason: 'length' },
    ]);
    const { toolCalls, finishReason } = await completeModel(model, request);
    expect(toolCalls).toStrictEqual([
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'search', invalidInput: '{"q": "m4' },
    ]);
    expect(finishReason).toBe('length');
  });

  test('keeps the requests as they were when they came', async () => {
    const model = scriptedModel(['a', 'b']);
    const messages: ModelRequest['messages'][number][] = [{ role: 'user', content: 'Hi' }];
    await completeModel(model, { system: 'Be brief.', messages });
    messages.push({ role: 'user', content: 'More' });
    await completeModel(model, { messages });

    expect(model.requests).toEqual([
      { system: 'Be brief.', messages: [{ role: 'user', content: 'Hi' }] },
      {
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'user', content: 'More' },
        ],
      },
    ]);
  });

  test('uses up no turn before it is read', async () => {
    const model = scriptedModel(['a']);
    model.stream(request);
    expect(model.requests).toEqual([]);
    expect((await completeModel(model, request)).text).toBe('a');
  });

  test('fails with an error of the script, after what it said until then', async () => {
    const busy = Object.assign(new Error('Overloaded'), { status: 529 });
    const model = scriptedModel([{ error: busy }, { text: 'Hel', error: busy }, 'Hello']);

    const seen: string[] = [];
    const { text } = await completeModel(withRetry(model, { delay: 0 }), request, {
      onText: (delta) => seen.push(delta),
      onRestart: () => seen.push('(again)'),
    });
    expect(text).toBe('Hello');
    expect(seen).toEqual(['Hel', '(again)', 'Hello']);
  });

  test('has another name when it is copied with one', async () => {
    const main = scriptedModel([{ error: new Error('down') }]);
    const backup = { ...scriptedModel(['Hello']), id: 'backup' };
    const { message, usage } = await completeModel(withFallback(main, backup), request);
    expect([message.model, usage.model]).toEqual(['backup', 'backup']);
  });

  test('asks a function for each turn, with the request', async () => {
    const lastOf = ({ messages }: ModelRequest) => messages[messages.length - 1]?.content;
    const model = scriptedModel((asked) => {
      expectTypeOf(asked).toEqualTypeOf<ModelRequest>();
      if (lastOf(asked) === 'Look') return { toolCalls: [{ toolName: 'search' }] };
      return `You said: ${lastOf(asked)}`;
    });
    const say = (content: string) =>
      completeModel(model, { messages: [{ role: 'user', content }] }, { onText: () => {} });

    expect((await say('Hi')).text).toBe('You said: Hi');
    const [first, second] = [await say('Look'), await say('Look')];
    expect([...first.toolCalls, ...second.toolCalls]).toMatchObject([
      { toolCallId: 'call-1', toolName: 'search' },
      { toolCallId: 'call-2', toolName: 'search' },
    ]);
    expect(model.requests.map(lastOf)).toEqual(['Hi', 'Look', 'Look']);
  });

  test('fails the call when its function throws', async () => {
    const model = scriptedModel(() => {
      throw new Error('no idea');
    });
    await expect(completeModel(model, request)).rejects.toThrow('no idea');
    expect(model.requests).toHaveLength(1);
  });

  test('says what was asked when the script is over', async () => {
    const model = scriptedModel(['a']);
    await completeModel(model, request);
    await expect(completeModel(model, request)).rejects.toThrow(
      'scriptedModel has 1 turn, but was called 2 times. Last message: {"role":"user","content":"Hi"}',
    );
    await expect(completeModel(scriptedModel([]), { messages: [] })).rejects.toThrow(
      'scriptedModel has 0 turns, but was called 1 time. There were no messages.',
    );
  });

  test('waits in the middle of a turn, and stops when it is told to', async () => {
    let release = (): void => {};
    const waitFor = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = scriptedModel([
      { text: 'Hel', waitFor, toolCalls: [{ toolName: 'now' }] },
      { text: 'Hel', waitFor: new Promise(() => {}) },
    ]);

    const types: string[] = [];
    for await (const part of model.stream(request)) {
      types.push(part.type);
      release();
    }
    expect(types).toEqual(['text-delta', 'tool-call', 'finish']);

    const controller = new AbortController();
    const reason = new Error('stopped by the user');
    await expect(
      completeModel(model, request, {
        signal: controller.signal,
        onText: () => controller.abort(reason),
      }),
    ).rejects.toBe(reason);
  });

  test('ends by itself on abort, without help of complete', async () => {
    const reason = new Error('stopped by the user');
    const controller = new AbortController();
    const model = scriptedModel([{ waitFor: new Promise(() => {}) }, 'a']);
    setTimeout(() => controller.abort(reason), 1);

    await expect(collect(model.stream(request, { signal: controller.signal }))).rejects.toBe(
      reason,
    );
    // A signal that has aborted uses up no turn.
    await expect(collect(model.stream(request, { signal: controller.signal }))).rejects.toBe(
      reason,
    );
    expect(model.requests).toHaveLength(1);
  });
});
