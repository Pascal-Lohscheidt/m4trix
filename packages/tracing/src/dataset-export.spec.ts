import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeDatasetOverview,
  DatasetExportGuardError,
  exportDataset,
  filterModelCalls,
} from './dataset-export.js';
import type { ModelCall } from './model-call.js';

function makeCall(overrides: Partial<ModelCall> = {}): ModelCall {
  return {
    sourceTraceId: 'trace-1',
    sourceRunId: 'run-1',
    runName: 'ChatBedrockConverse',
    model: 'claude-sonnet-4-5',
    provider: 'bedrock',
    params: { maxTokens: 1024, temperature: 0 },
    system: [{ type: 'text', text: 'You are a helpful assistant.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'What is 2 + 2?' }] }],
    tools: [
      {
        name: 'calculator',
        description: 'Evaluate math expressions',
        inputSchema: { type: 'object', properties: { expr: { type: 'string' } } },
      },
    ],
    output: {
      content: [{ type: 'text', text: '4' }],
      toolCalls: [],
      stopReason: 'end_turn',
    },
    usage: { input: 100, output: 10, cached: 50, cacheWrite: 20, reasoning: 4 },
    systemPromptHash: 'a'.repeat(64),
    inputHash: 'b'.repeat(64),
    truncated: false,
    labels: { pii: 'freeOfPII', quality: 'gold', split: 'train', task: 'math', language: 'en' },
    toolResults: [],
    ...overrides,
  };
}

describe('exportDataset guards', () => {
  it('refuses calls whose pii label is not freeOfPII or redacted', () => {
    const unreviewed = makeCall({ sourceRunId: 'r-unrev', labels: { pii: 'unreviewed' } });
    const containsPii = makeCall({ sourceRunId: 'r-pii', labels: { pii: 'containsPII' } });
    const missingPii = makeCall({ sourceRunId: 'r-none', labels: {} });

    expect(() =>
      exportDataset([unreviewed, containsPii, missingPii], { format: 'neutral-jsonl' }),
    ).toThrow(DatasetExportGuardError);

    try {
      exportDataset([unreviewed, containsPii, missingPii], { format: 'neutral-jsonl' });
    } catch (error) {
      expect(error).toBeInstanceOf(DatasetExportGuardError);
      const guardErr = error as DatasetExportGuardError;
      expect(guardErr.reasons).toEqual(['pii_not_approved']);
      expect(guardErr.rejections).toHaveLength(3);
    }
  });

  it('allows both freeOfPII and redacted calls', () => {
    const free = makeCall({ sourceRunId: 'r-1', labels: { pii: 'freeOfPII' } });
    const redacted = makeCall({ sourceRunId: 'r-2', labels: { pii: 'redacted' } });

    const result = exportDataset([free, redacted], { format: 'neutral-jsonl' });
    expect(result.manifest.recordCount).toBe(2);
    expect(result.manifest.skippedCount).toBe(0);
  });

  it('refuses truncated calls and reports combined reasons', () => {
    const truncatedAndUnreviewed = makeCall({
      sourceRunId: 'r-bad',
      truncated: true,
      labels: { pii: 'unreviewed' },
    });

    try {
      exportDataset([truncatedAndUnreviewed], { format: 'preference-jsonl' });
      expect.unreachable('Should have thrown DatasetExportGuardError');
    } catch (error) {
      expect(error).toBeInstanceOf(DatasetExportGuardError);
      const guardErr = error as DatasetExportGuardError;
      expect(guardErr.reasons).toEqual(['pii_not_approved', 'truncated', 'missing_correction']);
      expect(guardErr.rejections).toEqual([
        {
          sourceTraceId: 'trace-1',
          sourceRunId: 'r-bad',
          reasons: ['pii_not_approved', 'truncated', 'missing_correction'],
        },
      ]);
    }
  });

  it('refuses calls without correction.output for preference-jsonl', () => {
    const noCorrection = makeCall({ sourceRunId: 'r-no-corr' });

    try {
      exportDataset([noCorrection], { format: 'preference-jsonl' });
      expect.unreachable('Should have thrown DatasetExportGuardError');
    } catch (error) {
      expect(error).toBeInstanceOf(DatasetExportGuardError);
      expect((error as DatasetExportGuardError).reasons).toEqual(['missing_correction']);
    }
  });

  it('skips ineligible calls and records them in manifest.skipped when skipIneligible is true', () => {
    const good = makeCall({ sourceTraceId: 't-1', sourceRunId: 'r-good' });
    const unreviewed = makeCall({
      sourceTraceId: 't-2',
      sourceRunId: 'r-unrev',
      labels: { pii: 'unreviewed' },
    });
    const truncated = makeCall({
      sourceTraceId: 't-3',
      sourceRunId: 'r-trunc',
      truncated: true,
    });

    const result = exportDataset([good, unreviewed, truncated], {
      format: 'openai-sft-jsonl',
      skipIneligible: true,
      filter: { split: 'train' },
      now: new Date('2026-06-01T10:00:00.000Z'),
    });

    expect(result.lines).toHaveLength(1);
    expect(result.manifest.recordCount).toBe(1);
    expect(result.manifest.skippedCount).toBe(2);
    expect(result.manifest.skipped).toEqual([
      { sourceTraceId: 't-2', sourceRunId: 'r-unrev', reasons: ['pii_not_approved'] },
      { sourceTraceId: 't-3', sourceRunId: 'r-trunc', reasons: ['truncated'] },
    ]);
    expect(result.manifest.traceIds).toEqual(['t-1']);
    expect(result.manifest.runIds).toEqual(['r-good']);
    expect(result.manifest.filter).toEqual({ split: 'train' });
    expect(result.manifest.exportedAt).toBe('2026-06-01T10:00:00.000Z');
  });

  it('guards joined tool runs for PII and truncation in neutral-jsonl exports', () => {
    const withUnapprovedTool = makeCall({
      sourceRunId: 'r-tool-pii',
      labels: { pii: 'freeOfPII' },
      toolResults: [
        {
          toolCallId: 'tc-1',
          runId: 'tool-pii-1',
          name: 'lookup_user',
          status: 'success',
          output: { ssn: '123-45-6789' },
          pii: 'containsPII',
        },
      ],
    });
    const withUnreviewedTool = makeCall({
      sourceRunId: 'r-tool-unrev',
      labels: { pii: 'freeOfPII' },
      toolResults: [
        {
          toolCallId: 'tc-2',
          runId: 'tool-unrev-1',
          name: 'lookup_user',
          status: 'success',
          output: { ok: true },
          pii: 'unreviewed',
        },
      ],
    });
    const withTruncatedTool = makeCall({
      sourceRunId: 'r-tool-trunc',
      labels: { pii: 'freeOfPII' },
      toolResults: [
        {
          toolCallId: 'tc-3',
          runId: 'tool-trunc-1',
          name: 'fetch_doc',
          status: 'success',
          output: { truncated: true, originalBytes: 9_000_000, preview: '{}' },
          pii: 'freeOfPII',
          truncated: { output: true },
        },
      ],
    });
    const withCleanTool = makeCall({
      sourceRunId: 'r-tool-ok',
      labels: { pii: 'freeOfPII' },
      toolResults: [
        {
          toolCallId: 'tc-4',
          runId: 'tool-clean-1',
          name: 'calculator',
          status: 'success',
          output: { result: 4 },
          pii: 'freeOfPII',
        },
      ],
    });

    try {
      exportDataset([withUnapprovedTool, withUnreviewedTool, withTruncatedTool], {
        format: 'neutral-jsonl',
      });
      expect.unreachable('Should have thrown DatasetExportGuardError');
    } catch (error) {
      expect(error).toBeInstanceOf(DatasetExportGuardError);
      const guardErr = error as DatasetExportGuardError;
      expect(guardErr.reasons).toEqual(['pii_not_approved', 'truncated']);
      expect(guardErr.message).toContain('tool-pii-1');
      expect(guardErr.message).toContain('containsPII');
      expect(guardErr.message).toContain('tool-unrev-1');
      expect(guardErr.message).toContain('unreviewed');
      expect(guardErr.message).toContain('tool-trunc-1');
    }

    // Passing call with clean joined tool run inheriting freeOfPII succeeds.
    const clean = exportDataset([withCleanTool], { format: 'neutral-jsonl' });
    expect(clean.manifest.recordCount).toBe(1);
    expect(clean.manifest.skippedCount).toBe(0);
  });
});

describe('exportDataset formats & manifest', () => {
  it('exports neutral-jsonl with accurate manifest hash, deduplicated traceIds, and labelSnapshot', () => {
    const call1 = makeCall({ sourceTraceId: 't-1', sourceRunId: 'r-1' });
    const call2 = makeCall({
      sourceTraceId: 't-1',
      sourceRunId: 'r-2',
      labels: { pii: 'redacted', split: 'validation' },
    });

    const result = exportDataset([call1, call2], { format: 'neutral-jsonl' });
    const parsed = result.jsonl.split('\n').map((line) => JSON.parse(line) as ModelCall);

    expect(parsed).toHaveLength(2);
    expect(parsed[0].sourceRunId).toBe('r-1');
    expect(parsed[1].sourceRunId).toBe('r-2');

    const expectedSha = createHash('sha256').update(result.jsonl, 'utf8').digest('hex');
    expect(result.manifest.sha256).toBe(expectedSha);
    expect(result.manifest.traceIds).toEqual(['t-1']);
    expect(result.manifest.runIds).toEqual(['r-1', 'r-2']);
    expect(result.manifest.labelSnapshot).toEqual({
      'r-1': call1.labels,
      'r-2': call2.labels,
    });
  });

  it('exports openai-sft-jsonl with tool calls, tool results, and correction override toggle', () => {
    const call = makeCall({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Compute 6 * 7' }] },
        {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'internal' }],
          toolCalls: [{ id: 'tc-1', name: 'calculator', args: { expr: '6*7' } }],
        },
        { role: 'tool', toolCallId: 'tc-1', content: [{ type: 'text', text: '42' }] },
      ],
      output: { content: [{ type: 'text', text: '41' }], toolCalls: [] },
      correction: {
        outputRef: 'corr-1',
        author: 'bob',
        createdAt: '2026-01-02T00:00:00.000Z',
        output: { text: 'The answer is 42.' },
      },
    });

    const withCorr = exportDataset([call], { format: 'openai-sft-jsonl' });
    const recordWithCorr = JSON.parse(withCorr.jsonl) as {
      messages: Array<Record<string, unknown>>;
      tools: Array<Record<string, unknown>>;
    };

    expect(recordWithCorr.messages).toEqual([
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'Compute 6 * 7' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'tc-1',
            type: 'function',
            function: { name: 'calculator', arguments: '{"expr":"6*7"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'tc-1', content: '42' },
      { role: 'assistant', content: 'The answer is 42.' },
    ]);
    expect(recordWithCorr.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'calculator',
          description: 'Evaluate math expressions',
          parameters: { type: 'object', properties: { expr: { type: 'string' } } },
        },
      },
    ]);

    const withoutCorr = exportDataset([call], {
      format: 'openai-sft-jsonl',
      useCorrection: false,
    });
    const recordWithoutCorr = JSON.parse(withoutCorr.jsonl) as {
      messages: Array<Record<string, unknown>>;
    };
    expect(recordWithoutCorr.messages.at(-1)).toEqual({ role: 'assistant', content: '41' });
  });

  it('exports anthropic-sft-jsonl with tool_use, merged tool_result user turns, and input_schema', () => {
    const call = makeCall({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Analyze this image' },
            { type: 'image', mediaType: 'image/png', data: 'PNGDATA' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Calling tool.' },
            { type: 'tool_use', id: 'tu_1', name: 'calculator', args: { expr: '1+1' } },
          ],
          toolCalls: [{ id: 'tu_1', name: 'calculator', args: { expr: '1+1' } }],
        },
        { role: 'tool', toolCallId: 'tu_1', content: [{ type: 'text', text: '2' }] },
      ],
      output: {
        content: [
          { type: 'thinking', thinking: 'Verify result', signature: 'sig' },
          { type: 'text', text: 'Result is 2.' },
        ],
        toolCalls: [],
      },
    });

    const result = exportDataset([call], { format: 'anthropic-sft-jsonl' });
    const record = JSON.parse(result.jsonl) as Record<string, unknown>;

    expect(record).toEqual({
      system: 'You are a helpful assistant.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Analyze this image' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'PNGDATA' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Calling tool.' },
            { type: 'tool_use', id: 'tu_1', name: 'calculator', input: { expr: '1+1' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '2' }],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Verify result', signature: 'sig' },
            { type: 'text', text: 'Result is 2.' },
          ],
        },
      ],
      tools: [
        {
          name: 'calculator',
          description: 'Evaluate math expressions',
          input_schema: { type: 'object', properties: { expr: { type: 'string' } } },
        },
      ],
    });
  });

  it('exports bedrock-sft-jsonl with bedrock-conversation-2024 schema, toolConfig, and Bedrock content blocks', () => {
    const call = makeCall({
      toolChoice: { auto: {} },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read PDF' },
            { type: 'document', mediaType: 'application/pdf', name: 'report.pdf', data: 'PDFB64' },
          ],
        },
      ],
      output: {
        content: [{ type: 'text', text: 'Summary.' }],
        toolCalls: [{ id: 'tu_9', name: 'calculator', args: { expr: '2+2' } }],
      },
    });

    const result = exportDataset([call], { format: 'bedrock-sft-jsonl' });
    const record = JSON.parse(result.jsonl) as Record<string, unknown>;

    expect(record).toEqual({
      schemaVersion: 'bedrock-conversation-2024',
      system: [{ text: 'You are a helpful assistant.' }],
      messages: [
        {
          role: 'user',
          content: [
            { text: 'Read PDF' },
            {
              document: {
                format: 'pdf',
                name: 'report.pdf',
                source: { bytes: 'PDFB64' },
              },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            { text: 'Summary.' },
            {
              toolUse: {
                toolUseId: 'tu_9',
                name: 'calculator',
                input: { expr: '2+2' },
              },
            },
          ],
        },
      ],
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: 'calculator',
              description: 'Evaluate math expressions',
              inputSchema: {
                json: { type: 'object', properties: { expr: { type: 'string' } } },
              },
            },
          },
        ],
        toolChoice: { auto: {} },
      },
    });
  });

  it('exports preference-jsonl with chosen (corrected) and rejected (original) outputs', () => {
    const call = makeCall({
      output: {
        content: [{ type: 'text', text: 'Wrong answer' }],
        toolCalls: [],
        stopReason: 'end_turn',
      },
      correction: {
        outputRef: 'corr-pref',
        author: 'carol',
        createdAt: '2026-03-01T00:00:00.000Z',
        note: 'Fixed arithmetic',
        output: { text: 'Correct answer', stopReason: 'end_turn' },
      },
    });

    const result = exportDataset([call], { format: 'preference-jsonl' });
    const record = JSON.parse(result.jsonl) as Record<string, unknown>;

    expect(record).toEqual({
      sourceTraceId: 'trace-1',
      sourceRunId: 'run-1',
      system: call.system,
      messages: call.messages,
      tools: call.tools,
      chosen: {
        content: [{ type: 'text', text: 'Correct answer' }],
        toolCalls: [],
        stopReason: 'end_turn',
      },
      rejected: {
        content: [{ type: 'text', text: 'Wrong answer' }],
        toolCalls: [],
        stopReason: 'end_turn',
      },
      metadata: {
        runName: 'ChatBedrockConverse',
        model: 'claude-sonnet-4-5',
        provider: 'bedrock',
        labels: call.labels,
        correction: {
          author: 'carol',
          createdAt: '2026-03-01T00:00:00.000Z',
          note: 'Fixed arithmetic',
        },
      },
    });
  });

  it('validates media sources, MIME formats, and toolChoice shapes in bedrock-sft-jsonl', () => {
    // 1. Accepts s3:// URLs and maps OpenAI/Anthropic/string toolChoice to Bedrock shapes.
    const s3AndMapped = makeCall({
      toolChoice: 'required',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/webp', url: 's3://bucket/chart.webp' },
            {
              type: 'document',
              mediaType: 'text/markdown',
              name: 'notes.md',
              url: 's3://bucket/notes.md',
            },
          ],
        },
      ],
    });
    const parsedS3 = JSON.parse(
      exportDataset([s3AndMapped], { format: 'bedrock-sft-jsonl' }).jsonl,
    ) as {
      messages: Array<{ content: unknown[] }>;
      toolConfig: { toolChoice?: unknown };
    };
    expect(parsedS3.messages[0].content).toEqual([
      { image: { format: 'webp', source: { s3Location: { uri: 's3://bucket/chart.webp' } } } },
      {
        document: {
          format: 'md',
          name: 'notes.md',
          source: { s3Location: { uri: 's3://bucket/notes.md' } },
        },
      },
    ]);
    expect(parsedS3.toolConfig.toolChoice).toEqual({ any: {} });

    // Named OpenAI function toolChoice maps to Bedrock { tool: { name } }; incompatible 'none' is omitted.
    const namedTool = JSON.parse(
      exportDataset(
        [makeCall({ toolChoice: { type: 'function', function: { name: 'calculator' } } })],
        { format: 'bedrock-sft-jsonl' },
      ).jsonl,
    ) as { toolConfig: { toolChoice?: unknown } };
    expect(namedTool.toolConfig.toolChoice).toEqual({ tool: { name: 'calculator' } });

    const incompatibleChoice = JSON.parse(
      exportDataset([makeCall({ toolChoice: 'none' })], { format: 'bedrock-sft-jsonl' }).jsonl,
    ) as { toolConfig: { toolChoice?: unknown } };
    expect(incompatibleChoice.toolConfig).not.toHaveProperty('toolChoice');

    // 2. Rejects unresolved blobRef (never emits source.blobRef).
    const blobImage = makeCall({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              mediaType: 'image/png',
              blobRef: `traces/t1/payloads/_blobs/${'a'.repeat(64)}.json`,
            },
          ],
        },
      ],
    });
    expect(() => exportDataset([blobImage], { format: 'bedrock-sft-jsonl' })).toThrow(
      /inlineMedia: true/,
    );

    // 3. Rejects non-s3:// URLs (never emits s3Location for https://).
    const httpsImage = makeCall({
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', mediaType: 'image/png', url: 'https://example.com/a.png' }],
        },
      ],
    });
    expect(() => exportDataset([httpsImage], { format: 'bedrock-sft-jsonl' })).toThrow(/s3:\/\//);

    // 4. Rejects unsupported image and document MIME types (no silent coercion to png/pdf).
    const svgImage = makeCall({
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', mediaType: 'image/svg+xml', data: 'U1ZH' }],
        },
      ],
    });
    expect(() => exportDataset([svgImage], { format: 'bedrock-sft-jsonl' })).toThrow(
      /Unsupported Bedrock image format/,
    );

    const zipDoc = makeCall({
      messages: [
        {
          role: 'user',
          content: [{ type: 'document', mediaType: 'application/zip', data: 'WklQ' }],
        },
      ],
    });
    expect(() => exportDataset([zipDoc], { format: 'bedrock-sft-jsonl' })).toThrow(
      /Unsupported Bedrock document format/,
    );
  });

  it('validates image URLs and tool_choice shapes in openai-sft-jsonl', () => {
    // 1. Accepts http(s):// image URLs and maps Bedrock toolChoice to OpenAI tool_choice.
    const valid = makeCall({
      toolChoice: { tool: { name: 'calculator' } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', url: 'https://example.com/photo.png' },
          ],
        },
      ],
    });
    const parsed = JSON.parse(
      exportDataset([valid], { format: 'openai-sft-jsonl' }).jsonl,
    ) as Record<string, unknown>;
    expect(parsed.tool_choice).toEqual({
      type: 'function',
      function: { name: 'calculator' },
    });

    // Maps 'any' -> 'required' and omits unknown shapes.
    const anyMapped = JSON.parse(
      exportDataset([makeCall({ toolChoice: { any: {} } })], { format: 'openai-sft-jsonl' }).jsonl,
    ) as Record<string, unknown>;
    expect(anyMapped.tool_choice).toBe('required');

    const unknownOmitted = JSON.parse(
      exportDataset([makeCall({ toolChoice: { custom: true } })], { format: 'openai-sft-jsonl' })
        .jsonl,
    ) as Record<string, unknown>;
    expect(unknownOmitted).not.toHaveProperty('tool_choice');

    // 2. Rejects unresolved blobRef (never emits internal blobRef as image_url.url).
    const blobImg = makeCall({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            {
              type: 'image',
              mediaType: 'image/png',
              blobRef: `traces/t1/payloads/_blobs/${'a'.repeat(64)}.json`,
            },
          ],
        },
      ],
    });
    expect(() => exportDataset([blobImg], { format: 'openai-sft-jsonl' })).toThrow(
      /inlineMedia: true/,
    );

    // 3. Rejects non-http(s) image URLs (e.g. s3:// without inline data).
    const s3Img = makeCall({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', mediaType: 'image/png', url: 's3://bucket/photo.png' },
          ],
        },
      ],
    });
    expect(() => exportDataset([s3Img], { format: 'openai-sft-jsonl' })).toThrow(
      /inlineMedia: true/,
    );
  });
});

describe('computeDatasetOverview', () => {
  it('returns zeroed metrics and standard label groups for an empty input', () => {
    const overview = computeDatasetOverview([]);

    expect(overview).toEqual({
      totalCalls: 0,
      exportEligibleCalls: 0,
      truncatedCalls: 0,
      correctedCalls: 0,
      duplicateInputCount: 0,
      duplicateInputGroups: [],
      tokens: { input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0, total: 0 },
      byLabel: { pii: {}, quality: {}, split: {}, task: {}, language: {} },
      byAgent: {},
    });
  });

  it('aggregates eligibility, truncation, corrections, duplicate inputs, token totals, and label distributions', () => {
    const calls: ModelCall[] = [
      makeCall({
        sourceTraceId: 't-1',
        sourceRunId: 'r-1',
        inputHash: 'hash-dup',
        usage: { input: 100, output: 20, cached: 30, cacheWrite: 10, reasoning: 5 },
        labels: {
          pii: 'freeOfPII',
          quality: 'gold',
          split: 'train',
          task: 'qa',
          language: 'en',
          issue: ['minor'],
        },
        correction: {
          outputRef: 'c-1',
          author: 'alice',
          createdAt: '2026-01-01T00:00:00.000Z',
          output: { text: 'better' },
        },
      }),
      makeCall({
        sourceTraceId: 't-2',
        sourceRunId: 'r-2',
        inputHash: 'hash-dup',
        usage: { input: 200, output: 40, cached: 50 },
        labels: {
          pii: 'redacted',
          quality: 'good',
          split: 'validation',
          task: 'qa',
          language: 'de',
          issue: ['minor', 'tone'],
        },
      }),
      makeCall({
        sourceTraceId: 't-3',
        sourceRunId: 'r-3',
        inputHash: 'hash-dup',
        truncated: true,
        usage: { input: 50, output: 10 },
        labels: {
          pii: 'freeOfPII',
          quality: 'bad',
          split: 'train',
          task: 'code',
          language: 'en',
        },
      }),
      makeCall({
        sourceTraceId: 't-4',
        sourceRunId: 'r-4',
        inputHash: 'hash-unique',
        usage: { input: 30, output: 5, cacheWrite: 15, reasoning: 2 },
        labels: {
          pii: 'unreviewed',
          split: 'test',
        },
      }),
    ];

    const overview = computeDatasetOverview(calls);

    expect(overview.totalCalls).toBe(4);
    expect(overview.exportEligibleCalls).toBe(2); // r-1 and r-2 (r-3 is truncated, r-4 is unreviewed)
    expect(overview.truncatedCalls).toBe(1);
    expect(overview.correctedCalls).toBe(1);
    expect(overview.duplicateInputCount).toBe(2); // 3 copies of hash-dup => 2 extra duplicates
    expect(overview.duplicateInputGroups).toEqual([
      {
        inputHash: 'hash-dup',
        count: 3,
        runIds: ['r-1', 'r-2', 'r-3'],
        traceIds: ['t-1', 't-2', 't-3'],
      },
    ]);
    expect(overview.tokens).toEqual({
      input: 380,
      output: 75,
      cached: 80,
      cacheWrite: 25,
      reasoning: 7,
      total: 455,
    });
    expect(overview.byLabel).toEqual({
      pii: { freeOfPII: 2, redacted: 1, unreviewed: 1 },
      quality: { gold: 1, good: 1, bad: 1 },
      split: { train: 2, validation: 1, test: 1 },
      task: { qa: 2, code: 1 },
      language: { en: 2, de: 1 },
      issue: { minor: 2, tone: 1 },
    });
    expect(overview.byAgent).toEqual({});
  });

  it('aggregates byAgent counts across overview calls', () => {
    const calls = [
      makeCall({ sourceRunId: 'r-1', agent: { name: 'planner', runId: 'a-1' } }),
      makeCall({ sourceRunId: 'r-2', agent: { name: 'planner', runId: 'a-2' } }),
      makeCall({ sourceRunId: 'r-3', agent: { name: 'writer', runId: 'a-3' } }),
      makeCall({ sourceRunId: 'r-4' }),
    ];

    const overview = computeDatasetOverview(calls);
    expect(overview.byAgent).toEqual({ planner: 2, writer: 1 });
  });
});

describe('filterModelCalls & agent-aware export', () => {
  it('filters by agent, runName, tags, metadata, metadata.<key>, and labels while ignoring provenance keys', () => {
    const plannerCall = makeCall({
      sourceRunId: 'r-planner',
      runName: 'planner · ChatBedrockConverse',
      agent: { name: 'planner', runId: 'a-1' },
      tags: ['prod', 'v2'],
      metadata: { env: 'prod', step: 1, retry: false },
      labels: { pii: 'freeOfPII', split: 'train', quality: 'gold' },
    });
    const writerCall = makeCall({
      sourceRunId: 'r-writer',
      runName: 'writer · ChatOpenAI',
      agent: { name: 'writer', runId: 'a-2' },
      tags: ['prod', 'draft'],
      metadata: { env: 'prod', step: 2, retry: true },
      labels: { pii: 'redacted', split: 'validation' },
    });
    const unassignedCall = makeCall({
      sourceRunId: 'r-none',
      runName: 'ChatOpenAI',
      tags: ['staging'],
      metadata: { env: 'staging' },
      labels: { pii: 'unreviewed' },
    });

    const all = [plannerCall, writerCall, unassignedCall];

    // agent: string, string[], null
    expect(filterModelCalls(all, { agent: 'planner' }).map((c) => c.sourceRunId)).toEqual([
      'r-planner',
    ]);
    expect(
      filterModelCalls(all, { agent: ['planner', 'writer'] }).map((c) => c.sourceRunId),
    ).toEqual(['r-planner', 'r-writer']);
    expect(filterModelCalls(all, { agent: null }).map((c) => c.sourceRunId)).toEqual(['r-none']);

    // runName: string, string[]
    expect(
      filterModelCalls(all, { runName: 'writer · ChatOpenAI' }).map((c) => c.sourceRunId),
    ).toEqual(['r-writer']);
    expect(
      filterModelCalls(all, { runName: ['ChatOpenAI', 'planner · ChatBedrockConverse'] }).map(
        (c) => c.sourceRunId,
      ),
    ).toEqual(['r-planner', 'r-none']);

    // tags: string and string[] (every tag must be present)
    expect(filterModelCalls(all, { tags: 'prod' }).map((c) => c.sourceRunId)).toEqual([
      'r-planner',
      'r-writer',
    ]);
    expect(filterModelCalls(all, { tags: ['prod', 'v2'] }).map((c) => c.sourceRunId)).toEqual([
      'r-planner',
    ]);

    // metadata object and top-level metadata.<key>
    expect(
      filterModelCalls(all, { metadata: { env: 'prod', retry: true } }).map((c) => c.sourceRunId),
    ).toEqual(['r-writer']);
    expect(
      filterModelCalls(all, { 'metadata.env': 'prod', 'metadata.step': 1 }).map(
        (c) => c.sourceRunId,
      ),
    ).toEqual(['r-planner']);

    // labels: regular and pii: null matching materialized 'unreviewed'
    expect(
      filterModelCalls(all, { labels: { split: 'train', quality: 'gold' } }).map(
        (c) => c.sourceRunId,
      ),
    ).toEqual(['r-planner']);
    expect(filterModelCalls(all, { labels: { pii: null } }).map((c) => c.sourceRunId)).toEqual([
      'r-none',
    ]);

    // Provenance-only keys are ignored so existing callers pass through untouched.
    expect(
      filterModelCalls(all, {
        projectId: 'proj-1',
        traceIds: ['t-999'],
        capped: true,
        status: 'error',
        hasTruncatedPayloads: false,
        keep: true,
        split: 'train',
      }).map((c) => c.sourceRunId),
    ).toEqual(['r-planner', 'r-writer', 'r-none']);
  });

  it('applies filter before eligibility guards so excluded calls do not throw or inflate skipped', () => {
    const cleanPlanner = makeCall({
      sourceTraceId: 't-1',
      sourceRunId: 'r-planner-ok',
      agent: { name: 'planner', runId: 'a-1' },
      labels: { pii: 'freeOfPII' },
    });
    const unreviewedOther = makeCall({
      sourceTraceId: 't-2',
      sourceRunId: 'r-other-unrev',
      agent: { name: 'critic', runId: 'a-2' },
      truncated: true,
      labels: { pii: 'unreviewed' },
    });

    const result = exportDataset([cleanPlanner, unreviewedOther], {
      format: 'neutral-jsonl',
      filter: { agent: 'planner', projectId: 'proj-1' },
    });

    expect(result.manifest.recordCount).toBe(1);
    expect(result.manifest.skippedCount).toBe(0);
    expect(result.manifest.skipped).toEqual([]);
    expect(result.manifest.runIds).toEqual(['r-planner-ok']);
    expect(result.manifest.byAgent).toEqual({ planner: 1 });
    expect(result.manifest.filter).toEqual({ agent: 'planner', projectId: 'proj-1' });

    // Filtering with labels: { pii: null } still selects unreviewed calls and triggers the guard.
    expect(() =>
      exportDataset([cleanPlanner, unreviewedOther], {
        format: 'neutral-jsonl',
        filter: { labels: { pii: null } },
      }),
    ).toThrow(DatasetExportGuardError);
  });

  it('preserves enriched fields in neutral-jsonl and preference-jsonl while keeping SFT formats strictly clean', () => {
    const enrichedCall = makeCall({
      sourceTraceId: 't-rich',
      sourceRunId: 'r-rich',
      runName: 'researcher · ChatBedrockConverse',
      agent: { name: 'researcher', runId: 'a-res' },
      tags: ['prod', 'agent-v2'],
      path: ['POST /chat', 'researcher', 'call_model'],
      metadata: { modelRole: 'planner', temperatureTag: 'low' },
      correction: {
        outputRef: 'corr-rich',
        author: 'alice',
        createdAt: '2026-04-01T00:00:00.000Z',
        output: { text: 'Corrected answer.' },
      },
    });

    // neutral-jsonl includes full ModelCall fields.
    const neutral = exportDataset([enrichedCall], { format: 'neutral-jsonl' });
    const neutralRecord = JSON.parse(neutral.jsonl) as ModelCall;
    expect(neutralRecord.runName).toBe('researcher · ChatBedrockConverse');
    expect(neutralRecord.agent).toEqual({ name: 'researcher', runId: 'a-res' });
    expect(neutralRecord.tags).toEqual(['prod', 'agent-v2']);
    expect(neutralRecord.path).toEqual(['POST /chat', 'researcher', 'call_model']);
    expect(neutralRecord.metadata).toEqual({ modelRole: 'planner', temperatureTag: 'low' });
    expect(neutral.manifest.byAgent).toEqual({ researcher: 1 });

    // preference-jsonl places enrichment fields inside its metadata envelope.
    const pref = exportDataset([enrichedCall], { format: 'preference-jsonl' });
    const prefRecord = JSON.parse(pref.jsonl) as { metadata: Record<string, unknown> };
    expect(prefRecord.metadata).toEqual({
      runName: 'researcher · ChatBedrockConverse',
      model: 'claude-sonnet-4-5',
      provider: 'bedrock',
      labels: enrichedCall.labels,
      agent: { name: 'researcher', runId: 'a-res' },
      tags: ['prod', 'agent-v2'],
      path: ['POST /chat', 'researcher', 'call_model'],
      runMetadata: { modelRole: 'planner', temperatureTag: 'low' },
      correction: {
        author: 'alice',
        createdAt: '2026-04-01T00:00:00.000Z',
      },
    });

    // SFT formats emit ZERO extra top-level keys and untouched messages.
    const openaiRecord = JSON.parse(
      exportDataset([enrichedCall], { format: 'openai-sft-jsonl' }).jsonl,
    ) as Record<string, unknown>;
    expect(Object.keys(openaiRecord).sort()).toEqual(['messages', 'tools']);

    const anthropicRecord = JSON.parse(
      exportDataset([enrichedCall], { format: 'anthropic-sft-jsonl' }).jsonl,
    ) as Record<string, unknown>;
    expect(Object.keys(anthropicRecord).sort()).toEqual(['messages', 'system', 'tools']);

    const bedrockRecord = JSON.parse(
      exportDataset([enrichedCall], { format: 'bedrock-sft-jsonl' }).jsonl,
    ) as Record<string, unknown>;
    expect(Object.keys(bedrockRecord).sort()).toEqual([
      'messages',
      'schemaVersion',
      'system',
      'toolConfig',
    ]);
  });
});
