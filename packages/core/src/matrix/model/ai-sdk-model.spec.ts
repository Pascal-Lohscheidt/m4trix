// @vitest-environment node
/**
 * `aiSdkModel` against the real `ai` package and its mock models: version 5 and version 6 here.
 * Version 7 needs Node 22, so CI cannot load it on Node 20; to check it, run this file on Node 22
 * with `ai-v6` resolved to it (a Vitest `resolve.alias` for `ai-v6` and `ai-v6/test`).
 */
import * as ai5 from 'ai';
import { MockLanguageModelV2 } from 'ai/test';
import * as aiNext from 'ai-v6';
import * as aiNextTest from 'ai-v6/test';
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { AgentToolCollection, Tool } from '../tool.js';
import { aiSdkModel } from './ai-sdk-model.js';
import type { ChatModel, ModelMessage, ModelPart, ModelRequest } from './chat-model.js';
import { completeModel } from './complete.js';
import { isRetryableError } from './provider-errors.js';
import { withRetry } from './retry.js';

/** What the mock models get and give, as far as the versions agree. */
type Chunk = { type: string; [key: string]: unknown };
type CallOptions = {
  prompt: Array<{ role: string; content: unknown }>;
  tools?: unknown[];
  abortSignal?: AbortSignal;
  [key: string]: unknown;
};
type Answer = (options: CallOptions) => Promise<{ stream: ReadableStream<Chunk> }>;
type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };

type Sdk = {
  name: string;
  /** Version 6 or 7. */
  isNewer: boolean;
  setup: (
    answer: Answer,
    settings?: object,
  ) => { model: ChatModel; calls: ReadonlyArray<CallOptions> };
  finish: (reason: string, usage?: Usage, providerMetadata?: object) => Chunk;
};

const newestMock =
  'MockLanguageModelV4' in aiNextTest
    ? (aiNextTest.MockLanguageModelV4 as typeof aiNextTest.MockLanguageModelV3)
    : aiNextTest.MockLanguageModelV3;

const sdks: Sdk[] = [
  {
    name: 'AI SDK 5',
    isNewer: false,
    setup: (doStream, settings) => {
      const mock = new MockLanguageModelV2({
        modelId: 'mock-5',
        supportedUrls: { '*/*': [/^https:/] },
        doStream: doStream as never,
      });
      const { streamText, jsonSchema } = ai5;
      return {
        model: aiSdkModel({ model: mock, streamText, jsonSchema, ...settings }),
        calls: mock.doStreamCalls as never,
      };
    },
    finish: (finishReason, { input, output, cacheRead } = {}, providerMetadata) => ({
      type: 'finish',
      finishReason,
      providerMetadata,
      usage: {
        inputTokens: input,
        outputTokens: output,
        totalTokens: input === undefined ? undefined : input + (output ?? 0),
        cachedInputTokens: cacheRead,
      },
    }),
  },
  {
    name: 'newer AI SDK',
    isNewer: true,
    setup: (doStream, settings) => {
      const mock = new newestMock({
        modelId: 'mock-next',
        supportedUrls: { '*/*': [/^https:/] },
        doStream: doStream as never,
      });
      const { streamText, jsonSchema } = aiNext;
      return {
        model: aiSdkModel({ model: mock, streamText, jsonSchema, ...settings }),
        calls: mock.doStreamCalls as never,
      };
    },
    finish: (reason, { input, output, cacheRead, cacheWrite } = {}, providerMetadata) => ({
      type: 'finish',
      finishReason: { unified: reason, raw: reason },
      providerMetadata,
      usage: {
        inputTokens: { total: input, noCache: undefined, cacheRead, cacheWrite },
        outputTokens: { total: output, text: output, reasoning: undefined },
      },
    }),
  },
];

/** A provider that streams `chunks`, then closes, breaks with an error, or stays open. */
const answering =
  (chunks: Chunk[], end: 'close' | 'open' | Error = 'close', onCancel = () => {}): Answer =>
  async () => {
    const pending = [{ type: 'stream-start', warnings: [] }, ...chunks];
    return {
      stream: new ReadableStream<Chunk>({
        async pull(controller) {
          const next = pending.shift();
          if (next) controller.enqueue(next);
          else if (end === 'close') controller.close();
          else if (end !== 'open') controller.error(end);
          else await new Promise(() => {});
        },
        cancel: onCancel,
      }),
    };
  };

const textChunks = (...deltas: string[]): Chunk[] => [
  { type: 'text-start', id: 't' },
  ...deltas.map((delta) => ({ type: 'text-delta', id: 't', delta })),
  { type: 'text-end', id: 't' },
];

const request: ModelRequest = { messages: [{ role: 'user', content: 'Hi' }] };
const search = {
  name: 'search',
  description: 'Search the web',
  parameters: {
    type: 'object' as const,
    properties: { q: { type: 'string' } },
    required: ['q'],
  },
};

const collect = async (parts: AsyncIterable<ModelPart>): Promise<ModelPart[]> => {
  const all: ModelPart[] = [];
  for await (const part of parts) all.push(part);
  return all;
};

/** What is in a file. Newer versions put the data into `{ type, data }` or `{ type, url }`. */
const dataOf = (part?: Chunk) =>
  typeof part?.data === 'object'
    ? Object.values(part.data as object).filter((v) => v !== 'data' && v !== 'url')[0]
    : part?.data;

/** `value` without the keys that are `undefined`, as the wire would carry it. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const unhandled = vi.fn();
const printed = vi.fn();

beforeEach(() => {
  process.on('unhandledRejection', unhandled);
  for (const level of ['debug', 'info', 'log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(printed);
  }
  vi.spyOn(process, 'emitWarning').mockImplementation(printed);
});

afterEach(async () => {
  // Rejections nobody handles are reported after the microtasks of this turn.
  await new Promise((resolve) => setTimeout(resolve, 5));
  process.off('unhandledRejection', unhandled);
  vi.restoreAllMocks();
  expect(unhandled).not.toHaveBeenCalled();
  expect(printed).not.toHaveBeenCalled();
  unhandled.mockReset();
  printed.mockReset();
});

describe.each(sdks)('aiSdkModel with $name', ({ setup, finish, isNewer }) => {
  test('streams text and says how it ended', async () => {
    const { model } = setup(
      answering([...textChunks('Hel', 'lo'), finish('stop', { input: 3, output: 2 })]),
    );

    expect(await collect(model.stream(request))).toStrictEqual([
      { type: 'text-delta', id: '1', text: 'Hel' },
      { type: 'text-delta', id: '1', text: 'lo' },
      {
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, model: model.id },
      },
    ]);
  });

  test('takes its id from the model', () => {
    expect(setup(answering([])).model.id).toMatch(/^mock-/);
  });

  test('calls nothing before it is read, and once per read', async () => {
    const { model, calls } = setup(answering([finish('stop')]));

    const parts = model.stream(request);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toHaveLength(0);
    await collect(parts);
    expect(calls).toHaveLength(1);
  });

  describe('the request', () => {
    const sent = async (part: Partial<ModelRequest>, settings?: object) => {
      const call = { type: 'tool-call', toolCallId: 'c', toolName: 'search', input: '{}' };
      const { model, calls } = setup(answering([call, finish('stop')]), settings);
      await collect(model.stream({ ...request, ...part }));
      return calls[0] as CallOptions;
    };

    test('carries system prompt, tools, limits and provider options', async () => {
      const options = await sent({
        system: 'Be brief.',
        tools: [search],
        toolChoice: 'required',
        maxOutputTokens: 100,
        temperature: 0.3,
        providerOptions: { mock: { effort: 'low' } },
      });

      expect(plain(options)).toMatchObject({
        prompt: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        ],
        tools: [
          {
            type: 'function',
            name: 'search',
            description: 'Search the web',
            inputSchema: search.parameters,
          },
        ],
        toolChoice: { type: 'required' },
        maxOutputTokens: 100,
        temperature: 0.3,
        providerOptions: { mock: { effort: 'low' } },
      });
    });

    test('can name the one tool to call', async () => {
      const options = await sent({ tools: [search], toolChoice: { toolName: 'search' } });
      expect(options.toolChoice).toEqual({ type: 'tool', toolName: 'search' });
    });

    test('leaves tools and tool choice out when there are none', async () => {
      const options = await sent({ tools: [], toolChoice: 'required' });
      expect(plain(options)).not.toHaveProperty('tools');
      expect(options.toolChoice).not.toEqual({ type: 'required' });
    });

    test('goes before the settings of the model, provider options key by key', async () => {
      const settings = {
        maxOutputTokens: 1,
        temperature: 1,
        topP: 0.5,
        headers: { 'x-team': 'support' },
        providerOptions: { mock: { a: 1, b: 1 }, other: { c: 1 } },
      };

      expect(await sent({}, settings)).toMatchObject({ maxOutputTokens: 1, temperature: 1 });
      expect(
        await sent(
          { maxOutputTokens: 2, temperature: 0, providerOptions: { mock: { b: 2 } } },
          settings,
        ),
      ).toMatchObject({
        maxOutputTokens: 2,
        temperature: 0,
        topP: 0.5,
        headers: { 'x-team': 'support' },
        providerOptions: { mock: { a: 1, b: 2 }, other: { c: 1 } },
      });
    });

    test('carries files as base64 or as a URL', async () => {
      const { prompt } = await sent({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              { type: 'file', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
              { type: 'file', data: 'https://example.com/cat', mediaType: 'image/*' },
              {
                type: 'file',
                data: 'data:application/pdf;base64,JVBERi0=',
                mediaType: 'application/pdf',
                filename: 'a.pdf',
                providerData: { mock: { cache: true } },
              },
            ],
          },
        ],
      });

      const [text, png, cat, pdf] = plain(prompt[0]?.content) as Chunk[];
      expect(text).toEqual({ type: 'text', text: 'What is this?' });
      expect(png).toMatchObject({ type: 'file', mediaType: 'image/png' });
      expect(dataOf(png)).toBe('iVBORw0KGgo=');
      expect(cat).toMatchObject({ type: 'file', mediaType: 'image/*' });
      expect(dataOf(cat)).toBe('https://example.com/cat');
      expect(pdf).toMatchObject({
        type: 'file',
        mediaType: 'application/pdf',
        filename: 'a.pdf',
        providerOptions: { mock: { cache: true } },
      });
      expect(dataOf(pdf)).toBe('JVBERi0=');
    });

    test('carries tool results: text, JSON, and errors of both kinds', async () => {
      const outputs = [
        { output: 'sunny' },
        { output: { celsius: 20 } },
        { output: undefined },
        { output: 'no such city', isError: true },
        { output: { kind: 'timeout' }, isError: true, providerData: { mock: { cache: true } } },
      ];
      const { prompt } = await sent({
        messages: [
          { role: 'user', content: 'Weather?' },
          {
            role: 'assistant',
            content: outputs.map((_, i) => ({
              type: 'tool-call',
              toolCallId: `c${i}`,
              toolName: 'search',
              input: {},
            })),
          },
          {
            role: 'tool',
            content: outputs.map((output, i) => ({
              type: 'tool-result',
              toolCallId: `c${i}`,
              toolName: 'search',
              ...output,
              output: output.output,
            })),
          },
        ],
      });

      const results = plain(prompt[2]?.content) as Chunk[];
      expect(results.map((result) => result.output)).toEqual([
        { type: 'text', value: 'sunny' },
        { type: 'json', value: { celsius: 20 } },
        { type: 'json', value: null },
        { type: 'error-text', value: 'no such city' },
        { type: 'error-json', value: { kind: 'timeout' } },
      ]);
      expect(results[4]?.providerOptions).toEqual({ mock: { cache: true } });
    });

    test('carries what a tool shows the model: texts and files in their order', async () => {
      const call = { toolCallId: 'c', toolName: 'search' };
      const picture = { type: 'file', mediaType: 'image/png' } as const;
      const { prompt } = await sent({
        messages: [
          { role: 'user', content: 'Compare them' },
          { role: 'assistant', content: [{ type: 'tool-call', ...call, input: {} }] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                ...call,
                output: { files: 2 },
                content: [
                  { type: 'text', text: 'Before \ud83d' },
                  { ...picture, data: 'iVBORw0KGgo=' },
                  { type: 'text', text: 'After' },
                  { ...picture, data: 'data:image/png;base64,iVBORw==', filename: 'after.png' },
                ],
                providerData: { mock: { cache: true } },
              },
              // An error has no files, whoever has put them there.
              {
                type: 'tool-result',
                ...call,
                output: 'broken',
                isError: true,
                content: [{ ...picture, data: 'iVBORw0KGgo=' }],
              },
            ],
          },
        ],
      });

      const [result, failed] = plain(prompt[2]?.content) as [Chunk, Chunk];
      const { type, value } = result.output as { type: string; value: Chunk[] };
      expect(type).toBe('content');
      expect(value.filter((part) => part.type === 'text')).toEqual([
        { type: 'text', text: 'Before \ufffd' },
        { type: 'text', text: 'After' },
      ]);
      expect([value[1], value[3]].map((part) => [part?.mediaType, dataOf(part)])).toEqual([
        ['image/png', 'iVBORw0KGgo='],
        ['image/png', 'iVBORw=='],
      ]);
      // Version 5 knows no names there.
      expect([value[1], value[3]]).toMatchObject(
        isNewer
          ? [{ type: expect.stringMatching(/^file/) }, { filename: 'after.png' }]
          : [{ type: 'media' }, { type: 'media' }],
      );
      expect(result.providerOptions).toEqual({ mock: { cache: true } });
      expect(failed.output).toEqual({ type: 'error-text', value: 'broken' });
    });

    test('has no half of a character in it, which providers refuse', async () => {
      const half = 'cut \ud83d'; // as `slice` leaves it in the middle of an emoji
      const whole = 'cut \ufffd';
      const signed = { mock: { signature: half } };
      const call = { toolCallId: 'c', toolName: 'search' };
      const { prompt, tools } = await sent({
        system: half,
        tools: [{ ...search, description: half }],
        messages: [
          { role: 'user', content: half },
          { role: 'user', content: [{ type: 'text', text: half }] },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: half, providerData: signed },
              { type: 'tool-call', ...call, input: { q: half } },
            ],
          },
          {
            role: 'tool',
            content: [
              { type: 'tool-result', ...call, output: half },
              { type: 'tool-result', ...call, output: [{ [half]: half, fine: '\ud83d\ude00' }] },
            ],
          },
        ],
      });

      expect(tools).toMatchObject([{ description: whole }]);
      expect(plain(prompt)).toMatchObject([
        { role: 'system', content: whole },
        { role: 'user', content: [{ text: whole }] },
        { role: 'user', content: [{ text: whole }] },
        {
          role: 'assistant',
          content: [
            // Signed as it is: changed, the provider would refuse it.
            { type: 'reasoning', text: half, providerOptions: signed },
            { type: 'tool-call', input: { q: whole } },
          ],
        },
        {
          role: 'tool',
          content: [
            { output: { value: whole } },
            { output: { value: [{ [whole]: whole, fine: '\ud83d\ude00' }] } },
          ],
        },
      ]);
    });

    test('carries a tool result as its JSON, whatever the tool returned', async () => {
      const { prompt } = await sent({
        messages: [
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'c',
                toolName: 'search',
                output: { at: new Date(0), left: undefined },
              },
            ],
          },
        ],
      });

      expect(prompt[0]?.content).toMatchObject([
        { output: { type: 'json', value: { at: '1970-01-01T00:00:00.000Z' } } },
      ]);
    });

    test('leaves out an assistant message that says nothing, which providers refuse', async () => {
      const { prompt } = await sent({
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: [] },
          { role: 'assistant', content: '' },
          { role: 'assistant', content: [{ type: 'text', text: '' }] },
          { role: 'assistant', content: 'Hello' },
          { role: 'user', content: 'Bye' },
        ],
      });
      expect(prompt.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    });
  });

  test('sends a stored answer back with everything the provider gave', async () => {
    const signature = { mock: { signature: 'EqQBCgIYAhIM' } };
    const encrypted = { mock: { itemId: 'rs_1', encrypted: 'gAAAAAB', nothing: null } };
    const answers = [
      answering([
        { type: 'reasoning-start', id: '0' },
        { type: 'reasoning-delta', id: '0', delta: 'I should ' },
        { type: 'reasoning-delta', id: '0', delta: 'search.' },
        // How Anthropic signs its thinking: an empty delta at the end.
        { type: 'reasoning-delta', id: '0', delta: '', providerMetadata: signature },
        { type: 'reasoning-end', id: '0' },
        // How OpenAI sends encrypted reasoning: no text, the data at start and end.
        { type: 'reasoning-start', id: '1', providerMetadata: { mock: { itemId: 'rs_1' } } },
        { type: 'reasoning-end', id: '1', providerMetadata: encrypted },
        { type: 'text-start', id: '0', providerMetadata: { mock: { itemId: 'msg_1' } } },
        { type: 'text-delta', id: '0', delta: 'One moment.' },
        { type: 'text-end', id: '0' },
        {
          type: 'tool-call',
          toolCallId: 'call_1',
          toolName: 'search',
          input: '{"q":"m4trix"}',
          providerMetadata: { mock: { thoughtSignature: 'CiQB' } },
        },
        finish('tool-calls'),
      ]),
      answering([...textChunks('Done.'), finish('stop')]),
    ];
    const { model, calls } = setup((options) => (answers.shift() as Answer)(options));

    const first = await completeModel(model, { ...request, tools: [search] });
    const stored = JSON.parse(JSON.stringify(first.message)) as ModelMessage;

    expect(stored).toStrictEqual({
      role: 'assistant',
      model: model.id,
      content: [
        { type: 'reasoning', text: 'I should search.', providerData: signature },
        { type: 'reasoning', text: '', providerData: encrypted },
        { type: 'text', text: 'One moment.', providerData: { mock: { itemId: 'msg_1' } } },
        {
          type: 'tool-call',
          toolCallId: 'call_1',
          toolName: 'search',
          input: { q: 'm4trix' },
          providerData: { mock: { thoughtSignature: 'CiQB' } },
        },
      ],
    });
    expect(stored).toStrictEqual(first.message);

    const messages: ModelMessage[] = [
      ...request.messages,
      stored,
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'call_1', toolName: 'search', output: ['a', 'b'] },
        ],
      },
    ];
    await completeModel(model, { messages, tools: [search] });

    expect(plain(calls[1]?.prompt.slice(1))).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'I should search.', providerOptions: signature },
          { type: 'reasoning', text: '', providerOptions: encrypted },
          { type: 'text', text: 'One moment.', providerOptions: { mock: { itemId: 'msg_1' } } },
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'search',
            input: { q: 'm4trix' },
            providerOptions: { mock: { thoughtSignature: 'CiQB' } },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'search',
            output: { type: 'json', value: ['a', 'b'] },
          },
        ],
      },
    ]);
  });

  test('keeps texts apart that a provider sends under the same id', async () => {
    const { model } = setup(
      answering([
        ...textChunks('one'),
        { type: 'reasoning-start', id: 't' },
        { type: 'reasoning-delta', id: 't', delta: 'hm' },
        { type: 'reasoning-end', id: 't' },
        ...textChunks('two'),
        finish('stop'),
      ]),
    );

    expect((await completeModel(model, request)).message.content).toEqual([
      { type: 'text', text: 'one' },
      { type: 'reasoning', text: 'hm' },
      { type: 'text', text: 'two' },
    ]);
  });

  describe('tool calls', () => {
    const callsFor = async (...chunks: Chunk[]) => {
      const { model } = setup(answering([...chunks, finish('tool-calls')]));
      return (await completeModel(model, { ...request, tools: [search] })).toolCalls;
    };
    const call = (toolCallId: string, toolName: string, input: string, more?: object): Chunk => ({
      type: 'tool-call',
      toolCallId,
      toolName,
      input,
      ...more,
    });

    test('with broken JSON say so, and go back to the model with an empty input', async () => {
      const [broken] = await callsFor(call('c1', 'search', '{"q": "m4t'));
      expect(broken).toStrictEqual({
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'search',
        invalidInput: '{"q": "m4t',
      });

      const { model, calls } = setup(answering([finish('stop')]));
      await collect(
        model.stream({
          messages: [
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: broken ? [broken] : [] },
            {
              role: 'tool',
              content: [
                {
                  type: 'tool-result',
                  toolCallId: 'c1',
                  toolName: 'search',
                  output: 'Not valid JSON: {"q": "m4t',
                  isError: true,
                },
              ],
            },
          ],
        }),
      );
      expect(calls[0]?.prompt[1]?.content).toMatchObject([{ type: 'tool-call', input: {} }]);
    });

    test.each(['{}', '', 'null'])('run a tool without .input(): %s', async (input) => {
      const clock = Tool.of({ name: 'clock', description: 'The time' }).define(() => 12);
      const tools = new AgentToolCollection([clock], {}, () => {});
      const { model, calls } = setup(answering([call('c1', 'clock', input), finish('tool-calls')]));

      const { toolCalls } = await completeModel(model, {
        ...request,
        tools: tools.toJsonSchemas(),
      });
      expect(plain(calls[0]?.tools)).toMatchObject([
        { type: 'function', name: 'clock', inputSchema: clock.toJsonSchema().parameters },
      ]);
      expect(await tools.toTools()[0]?.executeForModel(toolCalls[0]?.input)).toEqual({
        ok: true,
        output: 12,
      });
    });

    test('are not judged here: an unknown tool, or input that does not fit its schema', async () => {
      expect(
        await callsFor(
          call('c1', 'nonsense', '{"a":1}'),
          call('c2', 'search', '{"q":42}'),
          call('c3', 'search', ''),
        ),
      ).toEqual([
        { type: 'tool-call', toolCallId: 'c1', toolName: 'nonsense', input: { a: 1 } },
        { type: 'tool-call', toolCallId: 'c2', toolName: 'search', input: { q: 42 } },
        { type: 'tool-call', toolCallId: 'c3', toolName: 'search', input: {} },
      ]);
    });

    // Version 5 fails or loses the mark on such a call; `aiSdkModel` offers no tools that lead to one.
    test.runIf(isNewer)('that the provider runs itself are not for the reader', async () => {
      const done = { providerExecuted: true, dynamic: true };
      expect(
        await callsFor(call('c1', 'web_search', '{"q":"x"}', done), {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'web_search',
          result: { hits: 1 },
          ...done,
        }),
      ).toEqual([]);
    });

    test('never start a second call by themselves', async () => {
      const { model, calls } = setup(
        answering([call('c1', 'search', '{"q":'), finish('tool-calls')]),
      );
      await collect(model.stream({ ...request, tools: [search] }));
      expect(calls).toHaveLength(1);
    });
  });

  describe('the finish', () => {
    test.each([
      ['stop', 'stop'],
      ['tool-calls', 'tool-calls'],
      ['length', 'length'],
      ['content-filter', 'content-filter'],
      ['other', 'other'],
      ['something-new', 'other'],
    ])('%s is reported as %s', async (reason, expected) => {
      const { model } = setup(answering([finish(reason)]));
      expect(await collect(model.stream(request))).toStrictEqual([
        { type: 'finish', finishReason: expected, usage: { model: model.id } },
      ]);
    });

    test('counts cached tokens as input tokens', async () => {
      const usage = { input: 100, output: 5, cacheRead: 60, cacheWrite: 30 };
      const { model } = setup(answering([finish('stop', usage)]));

      expect((await completeModel(model, request)).usage).toEqual({
        inputTokens: 100,
        outputTokens: 5,
        totalTokens: 105,
        cacheReadTokens: 60,
        ...(isNewer ? { cacheWriteTokens: 30 } : {}),
        model: model.id,
      });
    });

    test.skipIf(isNewer)('adds the cached tokens Anthropic counts apart', async () => {
      const metadata = { anthropic: { cacheCreationInputTokens: 30 } };
      const { model } = setup(
        answering([finish('stop', { input: 10, output: 5, cacheRead: 60 }, metadata)]),
      );

      expect((await completeModel(model, request)).usage).toEqual({
        inputTokens: 100,
        outputTokens: 5,
        cacheReadTokens: 60,
        cacheWriteTokens: 30,
        model: model.id,
      });
    });

    test.skipIf(isNewer)('of Anthropic without a cache is what it is', async () => {
      const metadata = { anthropic: { cacheCreationInputTokens: null } };
      const { model } = setup(answering([finish('stop', { input: 10, output: 5 }, metadata)]));
      expect((await completeModel(model, request)).usage).toMatchObject({ inputTokens: 10 });
    });
  });

  describe('errors', () => {
    test('of the request are thrown as they are, once', async () => {
      const boom = Object.assign(new Error('Unauthorized'), { statusCode: 401 });
      const { model, calls } = setup(async () => {
        throw boom;
      });

      await expect(collect(model.stream(request))).rejects.toBe(boom);
      expect(calls).toHaveLength(1);
    });

    test('of the SDK itself are thrown too', async () => {
      const { model } = setup(answering([]));
      await expect(collect(model.stream({ messages: [] }))).rejects.toThrow('must not be empty');
    });

    test('worth a retry are left to withRetry', async () => {
      const busy = Object.assign(new Error('Overloaded'), { isRetryable: true, statusCode: 529 });
      const { model, calls } = setup(async () => {
        throw busy;
      });

      await expect(collect(model.stream(request))).rejects.toBe(busy);
      expect(calls).toHaveLength(1);
      await expect(collect(withRetry(model, { delay: 1 }).stream(request))).rejects.toBe(busy);
      expect(calls).toHaveLength(4);
    });

    test('that break the connection are thrown after the parts before them', async () => {
      const cut = new TypeError('terminated');
      const { model } = setup(answering(textChunks('Hel').slice(0, 2), cut));
      const seen: ModelPart[] = [];

      const reading = (async () => {
        for await (const part of model.stream(request)) seen.push(part);
      })();

      await expect(reading).rejects.toBe(cut);
      expect(seen).toEqual([{ type: 'text-delta', id: '1', text: 'Hel' }]);
    });

    test('that a provider reports inside its stream are errors, whatever it sent', async () => {
      const reported: Array<[error: unknown, message: string, retryable: boolean]> = [
        [{ type: 'overloaded_error', message: 'Overloaded' }, 'Overloaded', true],
        [
          { type: 'error', error: { type: 'invalid_request_error', message: 'Too long' } },
          'Too long',
          false,
        ],
        ['no reason', 'no reason', false],
        [{ reason: 'odd' }, '{"reason":"odd"}', false],
        [null, 'null', false],
      ];
      for (const [error, message, retryable] of reported) {
        const { model } = setup(answering([...textChunks('Hel'), { type: 'error', error }]));
        const thrown = await collect(model.stream(request)).catch((e: unknown) => e);
        expect(thrown).toBeInstanceOf(Error);
        expect((thrown as Error).message).toBe(message);
        expect(isRetryableError(thrown)).toBe(retryable);
      }
    });

    test('that are Errors already are not wrapped', async () => {
      const error = new RangeError('x');
      const { model } = setup(answering([{ type: 'error', error }]));
      await expect(collect(model.stream(request))).rejects.toBe(error);
    });

    test.runIf(isNewer)('a stream with nothing in it is one worth a retry', async () => {
      const { model } = setup(answering([]));
      const thrown = await collect(model.stream(request)).catch((error: unknown) => error);
      expect(isRetryableError(thrown)).toBe(true);
    });

    test('an answer that ends with "error" is one', async () => {
      const { model } = setup(answering([...textChunks('Hel'), finish('error')]));
      await expect(collect(model.stream(request))).rejects.toMatchObject({
        name: 'ModelError',
        isRetryable: true,
      });
    });
  });

  test.runIf(isNewer)('a timeout among the settings is an error worth a retry', async () => {
    const { model } = setup(
      ({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortSignal.reason));
        }),
      { timeout: 10 },
    );
    const thrown = await collect(model.stream(request)).catch((error: unknown) => error);
    expect(thrown).toMatchObject({ name: 'TimeoutError' });
    expect(isRetryableError(thrown)).toBe(true);
  });

  describe('stopping', () => {
    const reason = new Error('stopped by the user');

    /** A provider that says "Hel" and then waits for good, deaf to the signal. */
    const hanging = () => {
      const onCancel = vi.fn();
      return {
        ...setup(answering(textChunks('Hel').slice(0, 2), 'open', onCancel)),
        onCancel,
      };
    };

    test('an abort ends the stream with its reason and the request with it', async () => {
      const { model, calls } = hanging();
      const controller = new AbortController();
      const seen: ModelPart[] = [];

      const reading = (async () => {
        for await (const part of model.stream(request, { signal: controller.signal })) {
          seen.push(part);
          setTimeout(() => controller.abort(reason), 1);
        }
      })();

      await expect(reading).rejects.toBe(reason);
      expect(seen).toHaveLength(1);
      expect(calls[0]?.abortSignal?.aborted).toBe(true);
      expect(calls[0]?.abortSignal?.reason).toBe(reason);
    });

    test('an abort while the request is on its way ends it too', async () => {
      const { model } = setup(
        ({ abortSignal }) =>
          new Promise((_resolve, reject) => {
            abortSignal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(reason), 5);
      await expect(collect(model.stream(request, { signal: controller.signal }))).rejects.toBe(
        reason,
      );
    });

    test('a signal that has aborted calls nothing', async () => {
      const { model, calls } = hanging();
      await expect(
        collect(model.stream(request, { signal: AbortSignal.abort(reason) })),
      ).rejects.toBe(reason);
      expect(calls).toHaveLength(0);
    });

    test('a reader that stops reading ends the request', async () => {
      const { model, calls } = hanging();
      for await (const _part of model.stream(request)) break;
      expect(calls[0]?.abortSignal?.aborted).toBe(true);
    });

    test('a finished answer does not abort anything, and leaves no listener', async () => {
      const { model, calls } = setup(answering([...textChunks('Hi'), finish('stop')]));
      const { signal } = new AbortController();
      const added = vi.spyOn(signal, 'addEventListener');
      const removed = vi.spyOn(signal, 'removeEventListener');

      await completeModel(model, request, { signal });

      expect(calls[0]?.abortSignal?.aborted).toBe(false);
      expect(added).toHaveBeenCalled();
      expect(removed.mock.calls.length).toBeGreaterThanOrEqual(added.mock.calls.length);
    });
  });

  describe('warnings of the SDK', () => {
    const warning = { type: 'other', message: 'temperature is ignored' };
    const warned = [{ type: 'stream-start', warnings: [warning] }, ...textChunks('Hi')];
    const answer: Answer = async () => ({
      stream: new ReadableStream<Chunk>({
        start(controller) {
          for (const chunk of [...warned, finish('stop')]) controller.enqueue(chunk);
          controller.close();
        },
      }),
    });

    afterEach(() => {
      Reflect.deleteProperty(globalThis, 'AI_SDK_LOG_WARNINGS');
    });

    test('are not printed, also not next to a transform of the user', async () => {
      const seen: string[] = [];
      const spy = () =>
        new TransformStream<Chunk, Chunk>({
          transform(part, controller) {
            seen.push(part.type);
            controller.enqueue(part);
          },
        });

      for (const experimental_transform of [undefined, spy, [spy]]) {
        const { model } = setup(answer, experimental_transform && { experimental_transform });
        expect((await completeModel(model, request)).text).toBe('Hi');
      }
      expect(seen.filter((type) => type === 'finish')).toHaveLength(2);
      // `afterEach` checks that nothing was printed.
    });

    test.runIf(isNewer && 'MockLanguageModelV4' in aiNextTest)('reach onWarning', async () => {
      const onWarning = vi.fn();
      await completeModel(setup(answer, { onWarning }).model, request);
      expect(JSON.stringify(onWarning.mock.calls)).toContain('temperature is ignored');
    });

    test('reach the logger the SDK was given', async () => {
      const logger = vi.fn();
      Object.assign(globalThis, { AI_SDK_LOG_WARNINGS: logger });
      await completeModel(setup(answer).model, request);
      expect(JSON.stringify(logger.mock.calls)).toContain('temperature is ignored');
    });
  });
});

describe('aiSdkModel with a stream of its own', () => {
  const read = (parts?: Array<{ type: string; [key: string]: unknown }>) => {
    const streamText = () =>
      parts
        ? {
            fullStream: (async function* () {
              yield* parts;
            })(),
          }
        : {};
    return collect(
      aiSdkModel({
        model: 'm',
        streamText,
        jsonSchema: (schema: unknown) => schema,
      } as never).stream(request),
    );
  };

  test('says so when the function is not streamText', async () => {
    await expect(read()).rejects.toThrow('aiSdkModel: streamText returned no stream');
  });

  test('has no finish to show when the SDK sent none', async () => {
    expect(await read([{ type: 'text-delta', id: 'a', text: 'Hi' }])).toEqual([
      { type: 'text-delta', id: '1', text: 'Hi' },
    ]);
  });

  test('reads a finish without numbers', async () => {
    expect(await read([{ type: 'finish-step', finishReason: 'stop' }])).toEqual([
      { type: 'finish', finishReason: 'stop', usage: { model: 'm' } },
    ]);
  });
});

test.each([
  ['v4', { type: 'file', data: { type: 'data', data: 'iVBORw==' } }],
  ['v3', { type: 'file-data', data: 'iVBORw==' }],
  ['v2', { type: 'file-data', data: 'iVBORw==' }],
])('a file that a tool returned has the form that a model of kind %s takes', async (kind, form) => {
  const requests: Array<{ messages: ReadonlyArray<{ content: unknown }> }> = [];
  const model = aiSdkModel({
    model: { modelId: 'm', specificationVersion: kind },
    streamText: (request: (typeof requests)[number]) => {
      requests.push(request);
      return { fullStream: (async function* () {})() };
    },
    jsonSchema: (schema: unknown) => schema,
  } as never);
  const file = {
    type: 'file',
    mediaType: 'image/png',
    data: 'iVBORw==',
    filename: 'a.png',
  } as const;
  const result = { type: 'tool-result', toolCallId: 'c', toolName: 'shoot', output: 1 } as const;
  await collect(
    model.stream({ messages: [{ role: 'tool', content: [{ ...result, content: [file] }] }] }),
  );

  expect(requests[0]?.messages[0]?.content).toMatchObject([
    {
      output: {
        type: 'content',
        value: [{ ...form, mediaType: 'image/png', filename: 'a.png' }],
      },
    },
  ]);
});

describe('aiSdkModel, typed', () => {
  test('takes the real functions as they are, and the settings of their version', () => {
    const { streamText, jsonSchema } = ai5;
    const model = new MockLanguageModelV2();

    const chat = aiSdkModel({ model, streamText, jsonSchema, temperature: 0, topP: 1 });
    expectTypeOf(chat).toEqualTypeOf<ChatModel>();
    aiSdkModel({
      model: new aiNextTest.MockLanguageModelV3(),
      streamText: aiNext.streamText,
      jsonSchema: aiNext.jsonSchema,
      timeout: { chunkMs: 30_000 },
      experimental_transform: aiNext.smoothStream(),
    });

    // @ts-expect-error a setting of the SDK with the wrong type
    aiSdkModel({ model, streamText, jsonSchema, temperature: 'hot' });
    // @ts-expect-error no setting of the SDK
    aiSdkModel({ model, streamText, jsonSchema, temprature: 0 });
    // @ts-expect-error the request brings the messages
    aiSdkModel({ model, streamText, jsonSchema, messages: [] });
    // @ts-expect-error retries belong to withRetry
    aiSdkModel({ model, streamText, jsonSchema, maxRetries: 3 });
    // @ts-expect-error no model of the SDK
    aiSdkModel({ model: { id: 'x' }, streamText, jsonSchema });
  });

  test('takes a model id for the gateway of the SDK', () => {
    const { streamText, jsonSchema } = ai5;
    expect(aiSdkModel({ model: 'openai/gpt-5', streamText, jsonSchema }).id).toBe('openai/gpt-5');
  });
});
