import { describe, expect, it, vi } from 'vitest';
import { extractModelCall } from './model-call.js';
import { hashBase64Media, hashCanonicalPayload } from './payload-blobs.js';
import type { PayloadStoreAdapter, Trace, TraceRecord, TraceRun } from './types.js';

function makeTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    rootRunId: 'run-root',
    name: 'agent-turn',
    status: 'success',
    startTime: '2026-01-01T00:00:00.000Z',
    runCount: 2,
    ...overrides,
  };
}

function makeRun(overrides: Partial<TraceRun> = {}): TraceRun {
  return {
    schemaVersion: 1,
    traceId: 'trace-1',
    runId: 'run-llm',
    parentRunId: 'run-root',
    type: 'chat_model',
    name: 'ChatBedrockConverse',
    status: 'success',
    startTime: '2026-01-01T00:00:01.000Z',
    endTime: '2026-01-01T00:00:02.000Z',
    latencyMs: 1000,
    ...overrides,
  };
}

function createPayloadStore(entries: Record<string, unknown>): {
  getJson: PayloadStoreAdapter['getJson'];
  spy: ReturnType<typeof vi.fn>;
} {
  const spy = vi.fn(async (ref: string) => {
    if (!(ref in entries)) {
      throw new Error(`Missing payload ref: ${ref}`);
    }
    return entries[ref];
  });
  return {
    getJson: async <T = unknown>(ref: string): Promise<T> => (await spy(ref)) as T,
    spy,
  };
}

describe('extractModelCall', () => {
  it('throws if the run is missing or not an llm / chat_model run', async () => {
    const store = createPayloadStore({});
    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [makeRun({ runId: 'run-tool', type: 'tool' })],
    };

    await expect(extractModelCall(record, 'missing-id', store)).rejects.toThrow(
      /not found in trace/,
    );
    await expect(extractModelCall(record, 'run-tool', store)).rejects.toThrow(
      /expected "llm" or "chat_model"/,
    );
  });

  it('extracts a full Bedrock Converse LangChain chat_model run with params, deduplicated tools, media, chunks, usage, and stopReason', async () => {
    const store = createPayloadStore({
      'in-1': [
        [
          {
            lc: 1,
            type: 'constructor',
            id: ['langchain_core', 'messages', 'SystemMessage'],
            kwargs: {
              content: [
                { type: 'text', text: 'You are a helpful assistant.' },
                { cachePoint: { type: 'default' } },
              ],
            },
          },
          {
            lc: 1,
            type: 'constructor',
            id: ['langchain_core', 'messages', 'HumanMessage'],
            kwargs: {
              content: [
                { text: 'Check this chart and spec.' },
                { image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } },
                {
                  document: {
                    format: 'pdf',
                    name: 'spec.pdf',
                    source: { bytes: 'JVBERi0xLjQ=' },
                  },
                },
                { cachePoint: { type: 'default' } },
              ],
            },
          },
        ],
      ],
      'out-1': {
        generations: [
          [
            {
              text: 'Let me look that up.',
              message: {
                lc: 1,
                type: 'constructor',
                id: ['langchain_core', 'messages', 'AIMessageChunk'],
                kwargs: {
                  content: [
                    {
                      type: 'reasoning_content',
                      reasoningText: { text: 'Need ', signature: 'sig-1' },
                    },
                    {
                      type: 'reasoning_content',
                      reasoningText: { text: 'weather data.' },
                    },
                    { type: 'text', text: 'Let me ' },
                    { type: 'text', text: 'look that up.' },
                    {
                      type: 'tool_use',
                      id: 'tooluse_1',
                      name: 'get_weather',
                      input: { city: 'Berlin' },
                    },
                  ],
                  tool_calls: [{ id: 'tooluse_1', name: 'get_weather', args: { city: 'Berlin' } }],
                  response_metadata: {
                    modelId: 'us.anthropic.claude-sonnet-4-5-v1:0',
                    messageStop: { stopReason: 'tool_use' },
                    usage: {
                      inputTokens: 100,
                      outputTokens: 45,
                      cacheReadInputTokens: 800,
                      cacheWriteInputTokens: 200,
                    },
                  },
                },
              },
            },
          ],
        ],
      },
    });

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({
          inputRef: 'in-1',
          outputRef: 'out-1',
          model: 'us.anthropic.claude-sonnet-4-5-v1:0',
          provider: 'bedrock',
          tokens: {
            input: 1100,
            output: 45,
            cached: 800,
            cacheCreation: 200,
            reasoning: 15,
          },
          extra: {
            extraParams: {
              invocation_params: {
                inferenceConfig: {
                  maxTokens: 4096,
                  temperature: 0.2,
                  topP: 0.9,
                  stopSequences: ['STOP'],
                },
                additionalModelRequestFields: {
                  thinking: { type: 'enabled', budget_tokens: 1024 },
                  output_config: { effort: 'high' },
                  top_k: 40,
                },
                toolConfig: {
                  tools: [
                    {
                      toolSpec: {
                        name: 'get_weather',
                        description: 'Fetch weather for a city',
                        inputSchema: {
                          json: {
                            type: 'object',
                            properties: { city: { type: 'string' } },
                            required: ['city'],
                          },
                        },
                      },
                    },
                    { cachePoint: { type: 'default' } },
                  ],
                  toolChoice: { auto: {} },
                },
              },
              options: {
                tools: [
                  {
                    type: 'function',
                    function: {
                      name: 'get_weather',
                      description: 'Duplicate weather tool',
                      parameters: { type: 'object', properties: { city: { type: 'string' } } },
                    },
                  },
                  {
                    name: 'search_docs',
                    description: 'Search internal docs',
                    input_schema: { type: 'object', properties: { q: { type: 'string' } } },
                  },
                ],
                signal: {},
              },
            },
          },
        }),
      ],
    };

    const call = await extractModelCall(record, 'run-llm', store);

    expect(call.sourceTraceId).toBe('trace-1');
    expect(call.sourceRunId).toBe('run-llm');
    expect(call.model).toBe('us.anthropic.claude-sonnet-4-5-v1:0');
    expect(call.provider).toBe('bedrock');
    expect(call.truncated).toBe(false);

    expect(call.params).toEqual({
      maxTokens: 4096,
      temperature: 0.2,
      topP: 0.9,
      topK: 40,
      stopSequences: ['STOP'],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      effort: 'high',
    });

    expect(call.system).toEqual([{ type: 'text', text: 'You are a helpful assistant.' }]);
    expect(call.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check this chart and spec.' },
          { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
          {
            type: 'document',
            mediaType: 'application/pdf',
            name: 'spec.pdf',
            data: 'JVBERi0xLjQ=',
          },
        ],
      },
    ]);

    expect(call.tools).toEqual([
      {
        name: 'get_weather',
        description: 'Fetch weather for a city',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
      {
        name: 'search_docs',
        description: 'Search internal docs',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ]);
    expect(call.toolChoice).toEqual({ auto: {} });

    expect(call.output).toEqual({
      content: [
        { type: 'thinking', thinking: 'Need weather data.', signature: 'sig-1' },
        { type: 'text', text: 'Let me look that up.' },
        { type: 'tool_use', id: 'tooluse_1', name: 'get_weather', args: { city: 'Berlin' } },
      ],
      toolCalls: [{ id: 'tooluse_1', name: 'get_weather', args: { city: 'Berlin' } }],
      stopReason: 'tool_use',
    });

    expect(call.usage).toEqual({
      input: 1100,
      output: 45,
      cached: 800,
      cacheWrite: 200,
      reasoning: 15,
    });

    expect(call.systemPromptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(call.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(call.labels).toEqual({ pii: 'unreviewed' });
    expect(call.toolResults).toEqual([]);
  });

  it('merges consecutive AIMessageChunks and streaming tool_call_chunks cleanly', async () => {
    const store = createPayloadStore({
      'in-chunks': [
        [
          { role: 'user', content: 'Run search' },
          {
            lc: 1,
            type: 'constructor',
            id: ['langchain_core', 'messages', 'AIMessageChunk'],
            kwargs: { id: 'msg-1', content: 'Hel' },
          },
          {
            lc: 1,
            type: 'constructor',
            id: ['langchain_core', 'messages', 'AIMessageChunk'],
            kwargs: { id: 'msg-1', content: 'lo!' },
          },
        ],
      ],
      'out-chunks': {
        generations: [
          [
            {
              message: {
                lc: 1,
                type: 'constructor',
                id: ['langchain_core', 'messages', 'AIMessageChunk'],
                kwargs: {
                  id: 'out-msg',
                  content: 'Checking ',
                  tool_call_chunks: [
                    { index: 0, id: 'call_abc', name: 'lookup', args: '{"term":' },
                  ],
                },
              },
            },
            {
              message: {
                lc: 1,
                type: 'constructor',
                id: ['langchain_core', 'messages', 'AIMessageChunk'],
                kwargs: {
                  id: 'out-msg',
                  content: 'now.',
                  tool_call_chunks: [{ index: 0, args: '"m4trix"}' }],
                  response_metadata: { messageStop: { stopReason: 'tool_use' } },
                },
              },
            },
          ],
        ],
      },
    });

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [makeRun({ inputRef: 'in-chunks', outputRef: 'out-chunks' })],
    };

    const call = await extractModelCall(record, 'run-llm', store);

    expect(call.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Run search' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }] },
    ]);
    expect(call.output).toEqual({
      content: [{ type: 'text', text: 'Checking now.' }],
      toolCalls: [{ id: 'call_abc', name: 'lookup', args: { term: 'm4trix' } }],
      stopReason: 'tool_use',
    });
  });

  it('normalizes OpenAI developer messages, params, image_url data URIs, and falls back to readLlmOutput for usage', async () => {
    const store = createPayloadStore({
      'in-oai': {
        messages: [
          { role: 'developer', content: 'Be concise.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this' },
              { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
            ],
          },
        ],
      },
      'out-oai': {
        model: 'gpt-4o-2024-08-06',
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'tag_image', arguments: '{"label":"cat"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: 250,
          completion_tokens: 30,
          prompt_tokens_details: { cached_tokens: 100 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      },
    });

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({
          inputRef: 'in-oai',
          outputRef: 'out-oai',
          extra: {
            extraParams: {
              invocation_params: {
                max_tokens: 512,
                temperature: 0,
                top_p: 0.95,
                reasoning_effort: 'medium',
                tool_choice: 'required',
                tools: [
                  {
                    type: 'function',
                    function: {
                      name: 'tag_image',
                      description: 'Tag an image',
                      parameters: { type: 'object', properties: { label: { type: 'string' } } },
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
    };

    const call = await extractModelCall(record, 'run-llm', store);

    expect(call.model).toBe('gpt-4o-2024-08-06');
    expect(call.provider).toBe('openai');
    expect(call.params).toEqual({
      maxTokens: 512,
      temperature: 0,
      topP: 0.95,
      effort: 'medium',
    });
    expect(call.system).toEqual([{ type: 'text', text: 'Be concise.' }]);
    expect(call.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this' },
          { type: 'image', mediaType: 'image/jpeg', data: '/9j/4AAQ' },
        ],
      },
    ]);
    expect(call.toolChoice).toBe('required');
    expect(call.output).toEqual({
      content: [],
      toolCalls: [{ id: 'call_1', name: 'tag_image', args: { label: 'cat' } }],
      stopReason: 'tool_calls',
    });
    expect(call.usage).toEqual({
      input: 250,
      output: 30,
      cached: 100,
      reasoning: 5,
    });
  });

  it('normalizes Anthropic messages, strips cache_control, and handles llm prompt runs with empty systemPromptHash', async () => {
    const store = createPayloadStore({
      'in-anth': {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_1',
                content: 'failed to connect',
                is_error: true,
                cache_control: { type: 'ephemeral' },
              },
            ],
          },
        ],
      },
      'out-anth': {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Retry later', signature: 's' },
          { type: 'text', text: 'The tool failed.' },
        ],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 15,
        },
      },
    });

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({
          type: 'llm',
          model: 'claude-sonnet-4-5',
          provider: 'anthropic',
          inputRef: 'in-anth',
          outputRef: 'out-anth',
        }),
      ],
    };

    const call = await extractModelCall(record, 'run-llm', store);

    expect(call.system).toEqual([]);
    expect(call.systemPromptHash).toBe('');
    expect(call.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'tu_1',
            content: 'failed to connect',
            isError: true,
          },
        ],
      },
    ]);
    expect(call.output).toEqual({
      content: [
        { type: 'thinking', thinking: 'Retry later', signature: 's' },
        { type: 'text', text: 'The tool failed.' },
      ],
      toolCalls: [],
      stopReason: 'end_turn',
    });
    expect(call.usage).toEqual({
      input: 85,
      output: 10,
      cached: 50,
      cacheWrite: 15,
    });
  });

  it('recursively resolves $m4trixBlob part refs and preserves vs inlines media refs', async () => {
    const pngBase64 = Buffer.from('fake-png-bytes').toString('base64');
    const pdfBase64 = Buffer.from('%PDF-1.4-fake').toString('base64');
    const mediaImgHash = hashBase64Media(pngBase64);
    const mediaDocHash = hashBase64Media(pdfBase64);
    const mediaImgRef = `traces/trace-1/payloads/_blobs/${mediaImgHash}.json`;
    const mediaDocRef = `traces/trace-1/payloads/_blobs/${mediaDocHash}.json`;

    const partSysPayload = [{ type: 'text', text: 'Resolved system prompt' }];
    const partMsgPayload = {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at these files' },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: { $m4trixBlob: mediaImgRef, kind: 'media', mediaType: 'image/png' },
          },
        },
        {
          $m4trixBlob: mediaDocRef,
          kind: 'media',
          mediaType: 'application/pdf',
          name: 'invoice.pdf',
        },
      ],
    };
    const partToolsPayload = [
      { name: 'extract_total', description: 'Extract total', input_schema: { type: 'object' } },
    ];

    const partSysRef = `traces/trace-1/payloads/_blobs/${hashCanonicalPayload(partSysPayload)}.json`;
    const partMsgRef = `traces/trace-1/payloads/_blobs/${hashCanonicalPayload(partMsgPayload)}.json`;
    const partToolsRef = `traces/trace-1/payloads/_blobs/${hashCanonicalPayload(partToolsPayload)}.json`;

    const store = createPayloadStore({
      'in-blobs': {
        system: { $m4trixBlob: partSysRef, kind: 'part' },
        messages: [{ $m4trixBlob: partMsgRef, kind: 'part' }],
      },
      [partSysRef]: partSysPayload,
      [partMsgRef]: partMsgPayload,
      [partToolsRef]: partToolsPayload,
      [mediaImgRef]: { data: pngBase64, mediaType: 'image/png', sha256: mediaImgHash },
      [mediaDocRef]: `data:application/pdf;base64,${pdfBase64}`,
      'out-blobs': { role: 'assistant', content: 'Done.' },
    });

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({
          inputRef: 'in-blobs',
          outputRef: 'out-blobs',
          extra: {
            extraParams: {
              invocation_params: {
                tools: { $m4trixBlob: partToolsRef, kind: 'part' },
              },
            },
          },
        }),
      ],
    };

    const withRefs = await extractModelCall(record, 'run-llm', store, { inlineMedia: false });
    expect(withRefs.system).toEqual([{ type: 'text', text: 'Resolved system prompt' }]);
    expect(withRefs.tools).toEqual([
      { name: 'extract_total', description: 'Extract total', inputSchema: { type: 'object' } },
    ]);
    expect(withRefs.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at these files' },
          { type: 'image', mediaType: 'image/png', blobRef: mediaImgRef },
          {
            type: 'document',
            mediaType: 'application/pdf',
            name: 'invoice.pdf',
            blobRef: mediaDocRef,
          },
        ],
      },
    ]);
    // Media blobs must NOT be fetched when inlineMedia is false.
    expect(store.spy).not.toHaveBeenCalledWith(mediaImgRef);
    expect(store.spy).not.toHaveBeenCalledWith(mediaDocRef);

    const withInline = await extractModelCall(record, 'run-llm', store, { inlineMedia: true });
    expect(withInline.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at these files' },
          { type: 'image', mediaType: 'image/png', data: pngBase64 },
          {
            type: 'document',
            mediaType: 'application/pdf',
            name: 'invoice.pdf',
            data: pdfBase64,
          },
        ],
      },
    ]);
  });

  it('rejects cross-trace blob refs and hash mismatches during extraction', async () => {
    const otherHash = 'a'.repeat(64);
    const crossTraceRef = `traces/other-trace/payloads/_blobs/${otherHash}.json`;
    const tamperedHash = 'b'.repeat(64);
    const tamperedRef = `traces/trace-1/payloads/_blobs/${tamperedHash}.json`;

    const store = createPayloadStore({
      'in-cross': { system: { $m4trixBlob: crossTraceRef, kind: 'part' } },
      'in-tampered': { system: { $m4trixBlob: tamperedRef, kind: 'part' } },
      [crossTraceRef]: [{ type: 'text', text: 'secret' }],
      [tamperedRef]: [{ type: 'text', text: 'wrong hash' }],
      'out-ok': { role: 'assistant', content: 'ok' },
    });

    await expect(
      extractModelCall(
        {
          trace: makeTrace(),
          runs: [makeRun({ inputRef: 'in-cross', outputRef: 'out-ok' })],
        },
        'run-llm',
        store,
      ),
    ).rejects.toThrow(/outside trace/);
    expect(store.spy).not.toHaveBeenCalledWith(crossTraceRef);

    await expect(
      extractModelCall(
        {
          trace: makeTrace(),
          runs: [makeRun({ inputRef: 'in-tampered', outputRef: 'out-ok' })],
        },
        'run-llm',
        store,
      ),
    ).rejects.toThrow(/hash mismatch/i);
  });

  it('sets truncated from run flags or TruncatedPayload markers', async () => {
    const store = createPayloadStore({
      'in-trunc': { truncated: true, originalBytes: 9_000_000, preview: '{"messages":[' },
      'out-ok': { role: 'assistant', content: 'hi' },
    });

    const recordFromPayload: TraceRecord = {
      trace: makeTrace(),
      runs: [makeRun({ inputRef: 'in-trunc', outputRef: 'out-ok' })],
    };
    const call1 = await extractModelCall(recordFromPayload, 'run-llm', store);
    expect(call1.truncated).toBe(true);
    expect(call1.messages).toEqual([]);

    const recordFromFlag: TraceRecord = {
      trace: makeTrace(),
      runs: [makeRun({ outputRef: 'out-ok', truncated: { output: true } })],
    };
    const call2 = await extractModelCall(recordFromFlag, 'run-llm', store);
    expect(call2.truncated).toBe(true);
  });

  it('merges trace and run labels with run labels taking precedence and pii defaulting to unreviewed', async () => {
    const store = createPayloadStore({
      'in-1': [{ role: 'user', content: 'hi' }],
      'out-1': { role: 'assistant', content: 'hello' },
    });

    const record: TraceRecord = {
      trace: makeTrace({
        annotation: {
          labels: {
            pii: 'freeOfPII',
            split: 'train',
            task: 'support',
            issue: ['formatting'],
          },
        },
      }),
      runs: [
        makeRun({
          inputRef: 'in-1',
          outputRef: 'out-1',
          annotation: {
            labels: {
              // Correction reset run PII back to unreviewed — must override trace's freeOfPII.
              pii: 'unreviewed',
              quality: 'gold',
            },
          },
        }),
      ],
    };

    const call = await extractModelCall(record, 'run-llm', store);
    expect(call.labels).toEqual({
      pii: 'unreviewed',
      split: 'train',
      task: 'support',
      issue: ['formatting'],
      quality: 'gold',
    });

    // Trace containsPII cannot be weakened by run freeOfPII, and run-level null inherits trace labels.
    const stricterCall = await extractModelCall(
      {
        trace: makeTrace({
          annotation: { labels: { pii: 'containsPII', split: 'train' } },
        }),
        runs: [
          makeRun({
            inputRef: 'in-1',
            outputRef: 'out-1',
            annotation: { labels: { pii: 'freeOfPII', split: null } },
          }),
        ],
      },
      'run-llm',
      store,
    );
    expect(stricterCall.labels).toEqual({ pii: 'containsPII', split: 'train' });
  });

  it('loads run correction payload from run.annotation.correction.outputRef', async () => {
    const store = createPayloadStore({
      'in-1': [{ role: 'user', content: 'Capital of France?' }],
      'out-1': { role: 'assistant', content: 'Lyon' },
      'corr-1': {
        text: 'Paris',
        toolCalls: [{ id: 'tc-1', name: 'confirm', args: { city: 'Paris' } }],
        stopReason: 'end_turn',
      },
    });

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({
          inputRef: 'in-1',
          outputRef: 'out-1',
          annotation: {
            correction: {
              outputRef: 'corr-1',
              author: 'alice',
              createdAt: '2026-01-02T12:00:00.000Z',
              note: 'Fixed wrong city',
            },
          },
        }),
      ],
    };

    const call = await extractModelCall(record, 'run-llm', store);
    expect(call.correction).toEqual({
      outputRef: 'corr-1',
      author: 'alice',
      createdAt: '2026-01-02T12:00:00.000Z',
      note: 'Fixed wrong city',
      output: {
        text: 'Paris',
        toolCalls: [{ id: 'tc-1', name: 'confirm', args: { city: 'Paris' } }],
        stopReason: 'end_turn',
      },
    });
  });

  it('joins tool calls to matching tool runs, preferring completed and innermost runs, and respects includeToolOutputs', async () => {
    const store = createPayloadStore({
      'in-1': [{ role: 'user', content: 'Check weather and db' }],
      'out-1': {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_weather', name: 'get_weather', args: { city: 'Berlin' } },
          { id: 'call_db', name: 'query_db', args: { sql: 'SELECT 1' } },
        ],
      },
      'tool-out-outer': { wrapped: true },
      'tool-out-inner': { tempC: 21 },
    });

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({ runId: 'run-root', parentRunId: undefined, type: 'chain', name: 'graph' }),
        makeRun({
          runId: 'run-llm',
          parentRunId: 'run-root',
          inputRef: 'in-1',
          outputRef: 'out-1',
        }),
        // Outer wrapper tool run (depth 1)
        makeRun({
          runId: 'tool-outer',
          parentRunId: 'run-root',
          type: 'tool',
          name: 'ToolNode',
          status: 'success',
          latencyMs: 300,
          outputRef: 'tool-out-outer',
          extra: { toolCallId: 'call_weather' },
        }),
        // Innermost completed tool run (depth 2) — should win over outer!
        makeRun({
          runId: 'tool-inner',
          parentRunId: 'tool-outer',
          type: 'tool',
          name: 'get_weather',
          status: 'success',
          latencyMs: 120,
          outputRef: 'tool-out-inner',
          extra: { toolCallId: 'call_weather' },
        }),
        // Even deeper run, but still running — completed run should beat running!
        makeRun({
          runId: 'tool-inner-running',
          parentRunId: 'tool-inner',
          type: 'tool',
          name: 'get_weather_sub',
          status: 'running',
          extra: { toolCallId: 'call_weather' },
        }),
        // Failed tool run for second call
        makeRun({
          runId: 'tool-db',
          parentRunId: 'run-root',
          type: 'tool',
          name: 'query_db',
          status: 'error',
          latencyMs: 45,
          error: { message: 'connection refused', code: 'ECONNREFUSED' },
          extra: { toolCallId: 'call_db' },
        }),
      ],
    };

    const withOutputs = await extractModelCall(record, 'run-llm', store);
    expect(withOutputs.toolResults).toEqual([
      {
        toolCallId: 'call_weather',
        runId: 'tool-inner',
        name: 'get_weather',
        status: 'success',
        latencyMs: 120,
        output: { tempC: 21 },
        pii: 'unreviewed',
      },
      {
        toolCallId: 'call_db',
        runId: 'tool-db',
        name: 'query_db',
        status: 'error',
        latencyMs: 45,
        error: { message: 'connection refused', code: 'ECONNREFUSED' },
        pii: 'unreviewed',
      },
    ]);

    const withoutOutputs = await extractModelCall(record, 'run-llm', store, {
      includeToolOutputs: false,
    });
    expect(withoutOutputs.toolResults[0]).toEqual({
      toolCallId: 'call_weather',
      runId: 'tool-inner',
      name: 'get_weather',
      status: 'success',
      latencyMs: 120,
      pii: 'unreviewed',
    });
    expect('output' in withoutOutputs.toolResults[0]).toBe(false);
  });

  it('produces identical canonical inputHash regardless of object key ordering in tool schemas', async () => {
    const storeA = createPayloadStore({
      'in-a': [{ role: 'user', content: 'Hello' }],
      'out-a': { role: 'assistant', content: 'World' },
    });
    const storeB = createPayloadStore({
      'in-b': [{ role: 'user', content: 'Hello' }],
      'out-b': { role: 'assistant', content: 'Different output' },
    });

    const recordA: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({
          inputRef: 'in-a',
          outputRef: 'out-a',
          extra: {
            extraParams: {
              invocation_params: {
                tools: [
                  { name: 't', input_schema: { type: 'object', properties: { b: 2, a: 1 } } },
                ],
              },
            },
          },
        }),
      ],
    };
    const recordB: TraceRecord = {
      trace: makeTrace({ traceId: 'trace-2' }),
      runs: [
        makeRun({
          traceId: 'trace-2',
          runId: 'run-llm-2',
          inputRef: 'in-b',
          outputRef: 'out-b',
          extra: {
            extraParams: {
              invocation_params: {
                tools: [
                  { name: 't', input_schema: { properties: { a: 1, b: 2 }, type: 'object' } },
                ],
              },
            },
          },
        }),
      ],
    };

    const callA = await extractModelCall(recordA, 'run-llm', storeA);
    const callB = await extractModelCall(recordB, 'run-llm-2', storeB);
    expect(callA.inputHash).toBe(callB.inputHash);
  });

  it('populates runName, cloned metadata, cloned tags, persisted agent, and ancestor path', async () => {
    const store = createPayloadStore({
      'in-1': [{ role: 'user', content: 'Summarize' }],
      'out-1': { role: 'assistant', content: 'Summary.' },
    });

    const sourceMeta = { modelRole: 'summarizer', step: 2, cached: false };
    const sourceTags = ['prod', 'v2'];
    const sourceAgent = { name: 'researcher', runId: 'run-agent' };

    const record: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({ runId: 'run-root', parentRunId: undefined, type: 'chain', name: 'POST /chat' }),
        makeRun({
          runId: 'run-agent',
          parentRunId: 'run-root',
          type: 'agent',
          name: 'other-name',
        }),
        makeRun({
          runId: 'run-llm',
          parentRunId: 'run-agent',
          type: 'chat_model',
          name: 'researcher · ChatBedrockConverse',
          metadata: sourceMeta,
          tags: sourceTags,
          agent: sourceAgent,
          inputRef: 'in-1',
          outputRef: 'out-1',
        }),
      ],
    };

    const call = await extractModelCall(record, 'run-llm', store);

    expect(call.runName).toBe('researcher · ChatBedrockConverse');
    expect(call.metadata).toEqual({ modelRole: 'summarizer', step: 2, cached: false });
    expect(call.metadata).not.toBe(sourceMeta);
    expect(call.tags).toEqual(['prod', 'v2']);
    expect(call.tags).not.toBe(sourceTags);
    // Persisted run.agent takes precedence over ancestor inference.
    expect(call.agent).toEqual({ name: 'researcher', runId: 'run-agent' });
    expect(call.agent).not.toBe(sourceAgent);
    expect(call.path).toEqual(['POST /chat', 'other-name']);
  });

  it('falls back to inferAgentFromRuns for historical traces and omits empty metadata/tags/path', async () => {
    const store = createPayloadStore({
      'in-1': [{ role: 'user', content: 'Plan' }],
      'out-1': { role: 'assistant', content: 'Step 1.' },
    });

    const historicalRecord: TraceRecord = {
      trace: makeTrace(),
      runs: [
        makeRun({
          runId: 'run-graph',
          parentRunId: undefined,
          type: 'chain',
          name: 'planner_graph',
        }),
        makeRun({
          runId: 'run-node',
          parentRunId: 'run-graph',
          type: 'chain',
          name: 'plan_step',
          metadata: {
            langgraph_step: 1,
            langgraph_node: 'plan_step',
            langgraph_checkpoint_ns: 'plan_step:abc',
          },
        }),
        makeRun({
          runId: 'run-llm',
          parentRunId: 'run-node',
          type: 'chat_model',
          name: 'ChatOpenAI',
          metadata: {},
          tags: [],
          inputRef: 'in-1',
          outputRef: 'out-1',
        }),
      ],
    };

    const historicalCall = await extractModelCall(historicalRecord, 'run-llm', store);
    expect(historicalCall.runName).toBe('ChatOpenAI');
    expect(historicalCall.agent).toEqual({ name: 'planner_graph', runId: 'run-graph' });
    expect(historicalCall.path).toEqual(['planner_graph', 'plan_step']);
    expect('metadata' in historicalCall).toBe(false);
    expect('tags' in historicalCall).toBe(false);

    // Root-level LLM run has no path and no agent.
    const rootLlmRecord: TraceRecord = {
      trace: makeTrace({ rootRunId: 'run-llm' }),
      runs: [
        makeRun({
          runId: 'run-llm',
          parentRunId: undefined,
          type: 'chat_model',
          name: 'ChatOpenAI',
          inputRef: 'in-1',
          outputRef: 'out-1',
        }),
      ],
    };
    const rootCall = await extractModelCall(rootLlmRecord, 'run-llm', store);
    expect(rootCall.runName).toBe('ChatOpenAI');
    expect('agent' in rootCall).toBe(false);
    expect('path' in rootCall).toBe(false);
  });
});
