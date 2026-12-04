import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PII_TAG_GROUP,
  isTruncatedPayload,
  type PayloadContext,
  type ProjectTagGroupsConfig,
  parentBasedSampler,
  ratioSampler,
  readAnnotationHistory,
  readLabels,
  type StructureStoreAdapter,
  Tracer,
  type TracerFailure,
  type TracerOptions,
  tracerLabelHistoryId,
} from './index.js';
import {
  isPayloadBlobRef,
  isStoredMediaBlob,
  type PayloadBlobRef,
  resolvePayloadBlobs,
} from './payload-blobs.js';
import { recordingTraceStore } from './testing/recording-stores.js';

function setup(options: TracerOptions = {}) {
  const store = recordingTraceStore();
  const failures: TracerFailure[] = [];
  const tracer = Tracer.from(store.traceStore, {
    onError: (failure) => failures.push(failure),
    ...options,
  });
  return { ...store, tracer, failures };
}

describe('Tracer fails open', () => {
  it('keeps recording runs when payloads cannot be stored', async () => {
    const { tracer, structure, payloads, failures } = setup();
    payloads.unavailable = true;

    await expect(tracer.handleChainStart({}, { q: 1 }, 'root')).resolves.toBeUndefined();
    await expect(tracer.handleChainEnd({ a: 1 }, 'root')).resolves.toBeUndefined();
    await tracer.flush();

    expect(structure.run('root')).toMatchObject({ status: 'success' });
    expect(structure.run('root')).not.toHaveProperty('inputRef');
    expect(structure.run('root')).not.toHaveProperty('outputRef');
    expect(failures.map((failure) => failure.kind)).toEqual(['payload', 'payload']);
    expect(failures[0]).toMatchObject({ traceId: 'root', runId: 'root' });
    expect(tracer.stats().failedPayloads).toBe(2);
  });

  it('never rejects a flush, and writes everything once the store recovers', async () => {
    const { tracer, structure, failures } = setup({ autoFlush: false });
    structure.unavailable = true;

    await tracer.handleChainStart({}, {}, 'root');
    await tracer.handleChainEnd({}, 'root');
    await expect(tracer.flush()).resolves.toBeUndefined();
    await expect(tracer.flush()).resolves.toBeUndefined();
    expect(failures.map((failure) => failure.kind)).toEqual(['flush', 'flush']);

    structure.unavailable = false;
    await tracer.flush();

    expect(structure.trace('root')).toMatchObject({ status: 'success' });
    expect(tracer.stats()).toMatchObject({ failedFlushes: 2, activeTraces: 0, pendingRuns: 0 });
  });

  it('serializes payloads JSON cannot hold instead of throwing', async () => {
    const { tracer, payloads } = setup();
    const input: Record<string, unknown> = { count: 10n, error: new Error('boom') };
    input.self = input;

    await tracer.handleChainStart({}, input, 'root');
    await tracer.flush();

    expect(payloads.payloads.get('traces/root/payloads/root/input.json')).toMatchObject({
      count: '10',
      error: { name: 'Error', message: 'boom' },
      self: '[Circular]',
    });
  });

  it('survives an error handler that throws', async () => {
    const { traceStore, payloads } = recordingTraceStore();
    payloads.unavailable = true;
    const tracer = Tracer.from(traceStore, {
      onError: () => {
        throw new Error('handler broke');
      },
    });

    await expect(tracer.handleChainStart({}, {}, 'root')).resolves.toBeUndefined();
  });

  it('keeps flushing after a flush failed unexpectedly', async () => {
    const { tracer, traceStore, structure, failures } = setup({ autoFlush: false });
    const upsertRunBatch = vi.spyOn(traceStore, 'upsertRunBatch').mockImplementationOnce(() => {
      throw new TypeError('bug outside the store');
    });

    await tracer.handleChainStart({}, {}, 'root');
    await tracer.handleChainEnd({}, 'root');
    await expect(tracer.flush()).resolves.toBeUndefined();
    await tracer.flush();

    expect(upsertRunBatch).toHaveBeenCalledTimes(2);
    expect(failures.map((failure) => failure.kind)).toEqual(['flush']);
    expect(structure.trace('root')).toMatchObject({ status: 'success' });
  });

  it('ignores ends and events for runs it never saw', async () => {
    const { tracer, structure } = setup();

    await expect(tracer.handleChainEnd({}, 'unknown')).resolves.toBeUndefined();
    tracer.addEvent('unknown', 'event');
    await tracer.flush();

    expect(structure.batches).toEqual([]);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Tracer during a store outage', () => {
  it('retries with backoff instead of re-sending the backlog for every finished trace', async () => {
    vi.useFakeTimers();
    const { tracer, structure } = setup();
    structure.unavailable = true;
    const writes = vi.spyOn(structure, 'upsertRunBatch');

    for (let index = 0; index < 50; index++) {
      await tracer.startRun({ type: 'chain', name: `request-${index}` }).end();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(writes).toHaveBeenCalledTimes(2);

    structure.unavailable = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveBeenCalledTimes(3);
    expect(new Set(structure.traces.map((trace) => trace.traceId)).size).toBe(50);
    expect(tracer.stats()).toMatchObject({ activeTraces: 0, failedFlushes: 2 });

    // Back to normal: the next finished trace is written right away.
    await tracer.startRun({ type: 'chain', name: 'after' }).end();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveBeenCalledTimes(4);
  });

  it('stops backing off as soon as an explicit flush gets through', async () => {
    vi.useFakeTimers();
    const { tracer, structure } = setup();
    structure.unavailable = true;
    await tracer.startRun({ type: 'chain', name: 'during' }).end();
    await vi.advanceTimersByTimeAsync(0);

    structure.unavailable = false;
    await tracer.flush();
    await tracer.startRun({ type: 'chain', name: 'after' }).end();
    await vi.advanceTimersByTimeAsync(0);

    expect(structure.traces.map((trace) => trace.name)).toEqual(['during', 'after']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('warns at most once a minute per kind of failure by default', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { traceStore, structure } = recordingTraceStore();
    structure.unavailable = true;
    const tracer = Tracer.from(traceStore, { autoFlush: false });

    await tracer.startRun({ type: 'chain', name: 'request' }).end();
    for (let index = 0; index < 5; index++) await tracer.flush();
    expect(warn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    await tracer.flush();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain('4 similar failures not shown');
  });
});

describe('Tracer memory bound', () => {
  it('drops the oldest traces instead of growing while the store is down', async () => {
    const { tracer, structure, failures } = setup({ maxBufferedRuns: 4, autoFlush: false });
    structure.unavailable = true;

    for (let index = 0; index < 5; index++) {
      await tracer.handleChainStart({}, {}, `root-${index}`);
      await tracer.handleToolStart({}, 'q', `tool-${index}`, `root-${index}`);
      await tracer.handleToolEnd({}, `tool-${index}`);
      await tracer.handleChainEnd({}, `root-${index}`);
      await tracer.flush();
    }

    expect(tracer.stats()).toMatchObject({
      activeTraces: 2,
      bufferedRuns: 4,
      droppedTraces: 3,
      droppedRuns: 6,
    });
    expect(failures.filter((failure) => failure.kind === 'dropped').map((f) => f.traceId)).toEqual([
      'root-0',
      'root-1',
      'root-2',
    ]);

    structure.unavailable = false;
    await tracer.flush();
    expect(structure.traces.map((trace) => trace.traceId).sort()).toEqual(['root-3', 'root-4']);
  });

  it('drops finished traces waiting to be written before running ones', async () => {
    const { tracer, structure, failures } = setup({ maxBufferedRuns: 4, autoFlush: false });
    structure.unavailable = true;

    const live = tracer.startRun({ type: 'chain', name: 'live' });
    tracer.startRun({ type: 'tool', name: 'live-tool', parentRunId: live.runId });
    await tracer.startRun({ type: 'chain', name: 'finished' }).end();
    const next = tracer.startRun({ type: 'chain', name: 'next' });
    tracer.startRun({ type: 'tool', name: 'next-tool', parentRunId: next.runId });

    expect(failures.filter((failure) => failure.kind === 'dropped')).toEqual([
      expect.objectContaining({ message: expect.stringContaining('finished trace') }),
    ]);
    expect(tracer.stats()).toMatchObject({ activeTraces: 2, bufferedRuns: 4, droppedTraces: 1 });
  });

  it('never drops the trace that is being recorded', async () => {
    const { tracer } = setup({ maxBufferedRuns: 2, autoFlush: false });

    await tracer.handleChainStart({}, {}, 'root');
    for (let index = 0; index < 4; index++) {
      await tracer.handleToolStart({}, 'q', `tool-${index}`, 'root');
    }

    expect(tracer.stats()).toMatchObject({ activeTraces: 1, bufferedRuns: 5, droppedTraces: 0 });
  });
});

describe('Tracer payload policy', () => {
  it('stores what the redactor returns, telling it what each payload is', async () => {
    const contexts: PayloadContext[] = [];
    const { tracer, payloads } = setup({
      redact: (payload, context) => {
        contexts.push(context);
        return JSON.parse(JSON.stringify(payload).replace(/alice@example\.com/g, '[email]'));
      },
    });

    await tracer.handleChainStart(
      {},
      { email: 'alice@example.com' },
      'root',
      undefined,
      [],
      {},
      'chain',
      'Root',
    );
    tracer.addEvent('root', 'lookup', { email: 'alice@example.com' });
    await tracer.handleChainEnd({ reply: 'mailed alice@example.com' }, 'root');
    await tracer.flush();

    const stored = JSON.stringify([...payloads.payloads.values()]);
    expect(stored).not.toContain('alice@example.com');
    expect(payloads.payloads.get('traces/root/payloads/root/input.json')).toEqual({
      email: '[email]',
    });
    expect(contexts.map((context) => context.kind).sort()).toEqual([
      'events',
      'extra',
      'input',
      'output',
    ]);
    expect(contexts[0]).toMatchObject({
      traceId: 'root',
      runId: 'root',
      runType: 'chain',
      runName: 'Root',
    });
  });

  it('redacts run.extra (including invocation_params.system / extraParams) before persisting to the structure store', async () => {
    const { tracer, structure } = setup({
      redact: (payload) =>
        JSON.parse(JSON.stringify(payload).replace(/secret-customer@example\.com/g, '[REDACTED]')),
    });

    await tracer.handleChatModelStart(
      { id: ['langchain', 'ChatBedrockConverse'] },
      [[{ role: 'user', content: 'Hello' }]],
      'llm-extra',
      undefined,
      {
        invocation_params: {
          system: [{ text: 'Customer email is secret-customer@example.com' }],
          modelId: 'claude-sonnet-4-5',
        },
      },
    );
    await tracer.handleLLMEnd({ text: 'ok' }, 'llm-extra');
    await tracer.flush();

    const storedRun = structure.run('llm-extra');
    expect(JSON.stringify(storedRun?.extra)).not.toContain('secret-customer@example.com');
    expect(storedRun?.extra).toMatchObject({
      extraParams: {
        invocation_params: {
          system: [{ text: 'Customer email is [REDACTED]' }],
        },
      },
    });
  });

  it('drops a payload rather than storing it unredacted when the redactor throws', async () => {
    const { tracer, structure, payloads, failures } = setup({
      redact: () => {
        throw new Error('redactor bug');
      },
    });

    await tracer.handleChainStart({}, { secret: 'value' }, 'root');
    await tracer.handleChainEnd({}, 'root');
    await tracer.flush();

    expect(payloads.payloads.size).toBe(0);
    expect(structure.run('root')).toMatchObject({ status: 'success' });
    expect(structure.run('root')).not.toHaveProperty('extra');
    expect(failures.map((failure) => failure.kind)).toEqual(['redact', 'redact', 'redact']);
  });

  it('stores a truncated preview of payloads over the size limit and flags run and trace', async () => {
    const { tracer, structure, payloads } = setup({ maxPayloadBytes: 100 });

    await tracer.handleChainStart({}, { text: 'x'.repeat(500) }, 'root');
    tracer.addEvent('root', 'big-event', { detail: 'e'.repeat(200) });
    await tracer.handleChainEnd({ ok: true }, 'root');
    await tracer.flush();

    const input = payloads.payloads.get('traces/root/payloads/root/input.json');
    expect(isTruncatedPayload(input)).toBe(true);
    expect(input).toMatchObject({ truncated: true, originalBytes: 511 });
    expect((input as { preview: string }).preview.startsWith('{"text":"xxx')).toBe(true);
    expect(payloads.payloads.get('traces/root/payloads/root/output.json')).toEqual({ ok: true });
    expect(structure.run('root')?.truncated).toEqual({ input: true, events: true });
    expect(structure.trace('root')?.hasTruncatedPayloads).toBe(true);
  });

  it('sets hasTruncatedPayloads on the trace when a child run output is truncated, and omits it otherwise', async () => {
    const { tracer, structure } = setup({ maxPayloadBytes: 100 });

    await tracer.handleChainStart({}, { ok: 1 }, 'root-trunc');
    await tracer.handleToolStart({}, 'small', 'child-trunc', 'root-trunc');
    await tracer.handleToolEnd({ body: 'y'.repeat(300) }, 'child-trunc');
    await tracer.handleChainEnd({ ok: 1 }, 'root-trunc');

    await tracer.handleChainStart({}, { ok: 1 }, 'root-clean');
    await tracer.handleChainEnd({ ok: 1 }, 'root-clean');
    await tracer.flush();

    expect(structure.run('root-trunc')?.truncated).toBeUndefined();
    expect(structure.run('child-trunc')?.truncated).toEqual({ output: true });
    expect(structure.trace('root-trunc')?.hasTruncatedPayloads).toBe(true);

    expect(structure.run('root-clean')?.truncated).toBeUndefined();
    expect(structure.trace('root-clean')).not.toHaveProperty('hasTruncatedPayloads');
  });

  it('extracts media blobs before checking maxPayloadBytes so large images are not truncated', async () => {
    const { tracer, structure, payloads } = setup({ maxPayloadBytes: 600 });
    const imageBase64 = Buffer.from('img-bytes-'.repeat(200)).toString('base64');

    await tracer.handleChatModelStart(
      {},
      [
        [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: `data:image/png;base64,${imageBase64}` } },
            ],
          },
        ],
      ],
      'llm-img',
    );
    await tracer.handleLLMEnd({ text: 'nice photo' }, 'llm-img');
    await tracer.flush();

    expect(structure.run('llm-img')?.truncated).toBeUndefined();
    expect(structure.trace('llm-img')).not.toHaveProperty('hasTruncatedPayloads');

    const storedInput = payloads.payloads.get('traces/llm-img/payloads/llm-img/input.json') as [
      [{ content: [{ image_url: { url: unknown } }] }],
    ];
    const ref = storedInput[0][0].content[0].image_url.url;
    expect(isPayloadBlobRef(ref)).toBe(true);
    const blobRef = ref as PayloadBlobRef;
    expect(blobRef.$m4trixBlob).toMatch(/^traces\/llm-img\/payloads\/_blobs\/[0-9a-f]{64}\.json$/);
    const blob = payloads.payloads.get(blobRef.$m4trixBlob);
    expect(isStoredMediaBlob(blob)).toBe(true);
  });

  it('runs redaction before blob extraction so blobs never store unredacted data', async () => {
    const { tracer, payloads, failures } = setup({
      minPartBytes: 64,
      redact: (payload) => {
        const text = JSON.stringify(payload);
        if (text.includes('FORBIDDEN')) throw new Error('must drop');
        return JSON.parse(text.replace(/secret-token/g, '[REDACTED]'));
      },
    });

    const largeMessage = {
      role: 'user',
      content: `Contains secret-token ${'padding '.repeat(30)}`,
    };
    await tracer.handleChainStart({}, { messages: [largeMessage] }, 'root-redacted');
    await tracer.handleChainEnd({}, 'root-redacted');

    const forbiddenMessage = {
      role: 'user',
      content: `Contains FORBIDDEN ${'padding '.repeat(30)}`,
    };
    await tracer.handleChainStart({}, { messages: [forbiddenMessage] }, 'root-dropped');
    await tracer.handleChainEnd({}, 'root-dropped');
    await tracer.flush();

    const allStored = JSON.stringify([...payloads.payloads.values()]);
    expect(allStored).not.toContain('secret-token');
    expect(allStored).not.toContain('FORBIDDEN');
    expect(allStored).toContain('[REDACTED]');
    // No blobs were written for the trace whose redactor threw.
    expect(
      [...payloads.payloads.keys()].filter((k) =>
        k.startsWith('traces/root-dropped/payloads/_blobs/'),
      ),
    ).toEqual([]);
    expect(failures).toEqual([
      expect.objectContaining({ kind: 'redact', traceId: 'root-dropped' }),
    ]);
  });

  it('deduplicates repeated large payload parts per trace and allows disabling blob extraction', async () => {
    const { tracer, payloads } = setup();
    const putJsonSpy = vi.spyOn(payloads, 'putJson');
    const largeMessage = { role: 'system', content: 'System instruction block. '.repeat(60) };

    await tracer.handleChainStart({}, { messages: [largeMessage] }, 'trace-1');
    await tracer.handleChatModelStart(
      {},
      [[largeMessage, { role: 'user', content: 'hi' }]],
      'llm-1',
      'trace-1',
    );
    await tracer.handleLLMEnd({ text: 'ok' }, 'llm-1');
    await tracer.handleChainEnd({}, 'trace-1');
    await tracer.flush();

    const blobWrites = putJsonSpy.mock.calls.filter(([path]) =>
      path.startsWith('traces/trace-1/payloads/_blobs/'),
    );
    expect(blobWrites).toHaveLength(1);

    const storedRoot = payloads.payloads.get('traces/trace-1/payloads/trace-1/input.json') as {
      messages: unknown[];
    };
    const storedLlm = payloads.payloads.get('traces/trace-1/payloads/llm-1/input.json') as [
      unknown[],
    ];
    expect(isPayloadBlobRef(storedRoot.messages[0])).toBe(true);
    expect(storedLlm[0][0]).toEqual(storedRoot.messages[0]);

    const resolved = await resolvePayloadBlobs(storedLlm, (ref) => payloads.getJson(ref));
    expect(resolved[0][0]).toEqual(largeMessage);

    // When disabled, neither media nor parts are extracted.
    const disabled = setup({ extractMediaBlobs: false, dedupePayloadParts: false });
    const dataUrl = `data:image/png;base64,${Buffer.from('raw').toString('base64')}`;
    await disabled.tracer.handleChainStart(
      {},
      { messages: [largeMessage], img: dataUrl },
      'trace-off',
    );
    await disabled.tracer.handleChainEnd({}, 'trace-off');
    await disabled.tracer.flush();

    expect(
      disabled.payloads.payloads.get('traces/trace-off/payloads/trace-off/input.json'),
    ).toEqual({ messages: [largeMessage], img: dataUrl });
  });
});

describe('Tracer sampling', () => {
  it('records nothing for a sampled-out trace, including its child runs and events', async () => {
    const { tracer, structure, payloads } = setup({ sampler: () => false });

    await tracer.handleChainStart({}, {}, 'root');
    await tracer.handleChatModelStart({}, [], 'llm', 'root');
    await tracer.handleToolStart({}, 'q', 'tool', 'llm');
    tracer.addEvent('tool', 'event');
    await tracer.handleToolEnd({}, 'tool');
    await tracer.handleLLMEnd({}, 'llm');
    await tracer.handleChainEnd({}, 'root');
    await tracer.flush();

    expect(structure.batches).toEqual([]);
    expect(payloads.payloads.size).toBe(0);
    expect(tracer.stats()).toMatchObject({ sampledOutTraces: 1, activeTraces: 0 });
  });

  it('asks the sampler once per trace, with the root run', async () => {
    const sampler = vi.fn(() => true);
    const { tracer } = setup({ sampler });

    await tracer.handleChainStart({}, {}, 'root', undefined, [], { env: 'prod' }, 'chain', 'Root');
    await tracer.handleToolStart({}, 'q', 'tool', 'root');

    expect(sampler).toHaveBeenCalledTimes(1);
    expect(sampler).toHaveBeenCalledWith({
      traceId: 'root',
      type: 'chain',
      name: 'Root',
      metadata: { env: 'prod' },
    });
  });

  it('records the trace and reports it when the sampler throws', async () => {
    const { tracer, structure, failures } = setup({
      sampler: () => {
        throw new Error('sampler bug');
      },
    });

    await tracer.handleChainStart({}, {}, 'root');
    await tracer.handleChainEnd({}, 'root');
    await tracer.flush();

    expect(structure.trace('root')).toBeDefined();
    expect(failures).toEqual([expect.objectContaining({ kind: 'hook' })]);
  });

  it('names runs with nameRun and falls back cleanly on undefined or thrown errors', async () => {
    const { tracer, structure, failures } = setup({
      nameRun(run) {
        if (run.type === 'chat_model' && typeof run.metadata?.modelRole === 'string') {
          return `${run.metadata.modelRole} (${run.model ?? run.name})`;
        }
        if (run.type === 'tool') throw new Error('namer bug');
        return undefined;
      },
    });

    await tracer.handleChainStart({}, {}, 'root', undefined, [], undefined, 'chain', 'Agent');
    await tracer.handleChatModelStart(
      { id: ['langchain', 'ChatBedrockConverse'] },
      [],
      'llm-1',
      'root',
      { invocation_params: { model: 'claude-sonnet-4-5' } },
      ['model:main'],
      { modelRole: 'main', ls_provider: 'bedrock' },
    );
    await tracer.handleToolStart({ name: 'search' }, '{}', 'tool-1', 'root');
    await tracer.handleToolEnd('ok', 'tool-1');
    await tracer.handleLLMEnd({}, 'llm-1');
    await tracer.handleChainEnd({}, 'root');
    await tracer.flush();

    expect(structure.run('llm-1')?.name).toBe('main (claude-sonnet-4-5)');
    expect(structure.run('tool-1')?.name).toBe('search');
    expect(structure.trace('root')?.name).toBe('Agent');
    expect(failures).toEqual([expect.objectContaining({ kind: 'hook', runId: 'tool-1' })]);
  });

  it('propagates a sampled-out decision downstream, so parent-based services follow it', async () => {
    const upstream = setup({ sampler: () => false });
    const downstream = setup({ sampler: parentBasedSampler() });

    const request = upstream.tracer.startRun({ type: 'chain', name: 'request' });
    const call = upstream.tracer.startRun({
      type: 'tool',
      name: 'call',
      parentRunId: request.runId,
    });
    const header = call.traceparent();
    const handled = downstream.tracer.startRun({
      type: 'chain',
      name: 'handler',
      traceparent: header,
    });

    expect(header).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
    expect(header?.split('-')[1]).toBe(request.traceparent()?.split('-')[1]);
    expect(handled.recorded).toBe(false);
  });

  it('keeps about the requested share of traces with a ratio sampler', async () => {
    const { tracer, structure } = setup({ sampler: ratioSampler(0.2) });

    for (let index = 0; index < 1000; index++) {
      const run = tracer.startRun({ type: 'chain', name: 'request' });
      await run.end();
    }
    await tracer.flush();

    // A trace may be written more than once (running, then finished); count distinct traces.
    const recorded = new Set(structure.traces.map((trace) => trace.traceId)).size;
    expect(recorded).toBeGreaterThan(150);
    expect(recorded).toBeLessThan(250);
    expect(tracer.stats().sampledOutTraces).toBe(1000 - recorded);
  });
});

describe('Tracer cancelled runs', () => {
  it('ends a run as cancelled, and lets an error take precedence', async () => {
    const { tracer, structure } = setup();

    tracer.startRun({ runId: 'root', type: 'chain', name: 'request' });
    const child = tracer.startRun({
      runId: 'child',
      type: 'agent',
      name: 'a',
      parentRunId: 'root',
    });
    await tracer.endRun(child.runId, { cancelled: true });
    await tracer.endRun('root', { cancelled: true });
    tracer.startRun({ runId: 'other', type: 'chain', name: 'request' });
    await tracer.endRun('other', { cancelled: true, error: new Error('boom') });
    await tracer.flush();

    expect(structure.run('child')).toMatchObject({ status: 'cancelled' });
    expect(structure.trace('root')).toMatchObject({ status: 'cancelled' });
    expect(structure.run('other')).toMatchObject({ status: 'error', error: { message: 'boom' } });
  });
});

describe('Tracer record-time label validation', () => {
  it('reports invalid pii synchronously at construction and startRun while keeping valid sibling labels', async () => {
    const { tracer, structure, failures } = setup({
      defaultLabels: { pii: 'not-a-pii-value', env: 'prod' },
    });

    // Synchronous error fired during Tracer.from(...) construction.
    expect(failures).toEqual([
      expect.objectContaining({
        kind: 'label',
        message: expect.stringContaining('pii'),
      }),
    ]);

    const root = tracer.startRun({
      runId: 'root-invalid',
      type: 'chain',
      name: 'request',
      labels: { pii: 'invalid-again', source: 'web' },
    });

    // Synchronous error fired during startRun(...) with traceId & runId.
    expect(failures).toHaveLength(2);
    expect(failures[1]).toMatchObject({
      kind: 'label',
      traceId: 'root-invalid',
      runId: 'root-invalid',
    });

    const child = tracer.startRun({
      runId: 'child-invalid',
      type: 'llm',
      name: 'model',
      parentRunId: root.runId,
      labels: { pii: 'bogus', stage: 'draft' },
    });
    expect(failures).toHaveLength(3);
    expect(failures[2]).toMatchObject({
      kind: 'label',
      traceId: 'root-invalid',
      runId: 'child-invalid',
    });

    await child.end();
    await root.end();
    await tracer.flush();

    expect(readLabels(structure.trace('root-invalid')?.annotation)).toEqual({
      env: 'prod',
      source: 'web',
    });
    expect(readLabels(structure.run('child-invalid')?.annotation)).toEqual({
      stage: 'draft',
    });
  });

  it('validates custom tag groups against the store on flush, coerces multiple: true, caches for 60s, and keeps labels when config is null', async () => {
    vi.useFakeTimers();
    const { tracer, structure, failures } = setup({ autoFlush: false });

    const configs = new Map<string, ProjectTagGroupsConfig | null>([
      [
        'strict-proj',
        {
          schemaVersion: 1,
          projectId: 'strict-proj',
          version: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
          groups: [
            BUILTIN_PII_TAG_GROUP,
            { name: 'issue', values: ['tone', 'format'], multiple: true },
            { name: 'split', values: ['train', 'eval'] },
          ],
        },
      ],
      ['open-proj', null],
    ]);

    const getProjectTagGroups = vi.fn(async (projectId: string) => configs.get(projectId) ?? null);
    (structure as StructureStoreAdapter).getProjectTagGroups = getProjectTagGroups;

    const r1 = tracer.startRun({
      runId: 't-strict',
      type: 'chain',
      name: 'strict-root',
      projectId: 'strict-proj',
      labels: {
        issue: 'tone', // coerced to ['tone'] because multiple: true
        split: 'invalid-split', // dropped + reported
        freeform: 'kept', // not defined in config -> kept
      },
    });
    const c1 = tracer.startRun({
      runId: 'c-strict',
      type: 'llm',
      name: 'strict-child',
      parentRunId: r1.runId,
      labels: {
        issue: 'format',
        split: 'bad-child-split',
      },
    });
    await c1.end();
    await r1.end();

    const r2 = tracer.startRun({
      runId: 't-open',
      type: 'chain',
      name: 'open-root',
      projectId: 'open-proj',
      labels: { split: 'anything-goes', issue: 'single-string' },
    });
    await r2.end();

    await tracer.flush();

    const strictTrace = structure.trace('t-strict');
    expect(readLabels(strictTrace?.annotation)).toEqual({
      issue: ['tone'],
      freeform: 'kept',
    });
    // Rebuilt history keeps the original startTime and coerced value.
    const strictHistory = readAnnotationHistory(strictTrace?.annotation);
    expect(strictHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tracerLabelHistoryId('issue'),
          newValue: ['tone'],
          timestamp: strictTrace?.startTime,
        }),
      ]),
    );

    const strictChild = structure.run('c-strict');
    expect(readLabels(strictChild?.annotation)).toEqual({
      issue: ['format'],
    });
    expect(readAnnotationHistory(strictChild?.annotation)).toEqual([
      expect.objectContaining({
        id: tracerLabelHistoryId('issue'),
        newValue: ['format'],
        timestamp: strictChild?.startTime,
      }),
    ]);

    // Project with null config keeps custom labels as-is.
    expect(readLabels(structure.trace('t-open')?.annotation)).toEqual({
      split: 'anything-goes',
      issue: 'single-string',
    });

    // Two invalid split errors (trace + child) reported.
    expect(failures.filter((f) => f.kind === 'label')).toHaveLength(2);
    expect(getProjectTagGroups).toHaveBeenCalledTimes(2);

    // Second trace within 60s reuses cached tag groups without hitting the store again.
    const r3 = tracer.startRun({
      runId: 't-cached',
      type: 'chain',
      name: 'cached-root',
      projectId: 'strict-proj',
      labels: { issue: 'tone' },
    });
    await r3.end();
    await tracer.flush();
    expect(getProjectTagGroups).toHaveBeenCalledTimes(2);
    expect(readLabels(structure.trace('t-cached')?.annotation)).toEqual({ issue: ['tone'] });

    // After 60s TTL expires, cache refreshes.
    vi.advanceTimersByTime(60_001);
    const r4 = tracer.startRun({
      runId: 't-refreshed',
      type: 'chain',
      name: 'refreshed-root',
      projectId: 'strict-proj',
      labels: { issue: 'format' },
    });
    await r4.end();
    await tracer.flush();
    expect(getProjectTagGroups).toHaveBeenCalledTimes(3);
  });

  it('ignores getProjectTagGroups adapter errors during flush and keeps labels', async () => {
    const { tracer, structure, failures } = setup({ autoFlush: false });
    (structure as StructureStoreAdapter).getProjectTagGroups = vi.fn(async () => {
      throw new Error('store hiccup');
    });

    const r = tracer.startRun({
      runId: 't-err',
      type: 'chain',
      name: 'root',
      projectId: 'proj-err',
      labels: { custom: 'val' },
    });
    await r.end();
    await expect(tracer.flush()).resolves.toBeUndefined();

    expect(readLabels(structure.trace('t-err')?.annotation)).toEqual({ custom: 'val' });
    expect(failures).toEqual([]);
  });
});
