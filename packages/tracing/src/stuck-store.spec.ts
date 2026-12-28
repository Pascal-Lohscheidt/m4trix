import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tracer, type TracerFailure, type TracerOptions } from './index.js';
import { recordingTraceStore } from './testing/recording-stores.js';

/** A store that does not answer must not end tracing for good. */

const never = (): Promise<never> => new Promise(() => {});

function setup(options: TracerOptions = {}) {
  const store = recordingTraceStore();
  const failures: TracerFailure[] = [];
  const tracer = Tracer.from(store.traceStore, {
    onError: (failure) => failures.push(failure),
    ...options,
  });
  return { ...store, tracer, failures };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Tracer with a store that does not answer', () => {
  it('gives a write up after a minute, reports it, and writes again', async () => {
    const { tracer, structure, failures } = setup();
    vi.spyOn(structure, 'upsertRunBatch').mockImplementationOnce(never);

    await tracer.startRun({ type: 'chain', name: 'first' }).end();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(failures).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(failures).toEqual([
      {
        kind: 'flush',
        message: 'Failed to write traces; will retry',
        error: new Error('The trace store did not answer "upsertRunBatch" within 60000ms'),
      },
    ]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(structure.traces.map((trace) => trace.name)).toEqual(['first']);
    expect(tracer.stats()).toMatchObject({ activeTraces: 0, failedFlushes: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does the same with the write of a trace', async () => {
    const { tracer, structure, failures } = setup();
    vi.spyOn(structure, 'upsertTrace').mockImplementationOnce(never);

    await tracer.startRun({ type: 'chain', name: 'first' }).end();
    await vi.advanceTimersByTimeAsync(61_000);

    expect(failures.map(({ error }) => String(error))).toEqual([
      'Error: The trace store did not answer "upsertTrace" within 60000ms',
    ]);
    expect(structure.traces.map((trace) => trace.name)).toEqual(['first']);
  });

  it('writes a run without the payload that could not be stored', async () => {
    const { tracer, structure, payloads, failures } = setup();
    vi.spyOn(payloads, 'putJson').mockImplementationOnce(never);

    const run = tracer.startRun({ type: 'chain', name: 'request', input: { q: 1 } });
    void run.end({ output: { a: 1 } });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(failures).toMatchObject([
      { kind: 'payload', message: 'Failed to store input payload', runId: run.runId },
    ]);
    expect(structure.run(run.runId)).toMatchObject({ status: 'success' });
    expect(structure.run(run.runId)).toHaveProperty('outputRef');
    expect(structure.run(run.runId)).not.toHaveProperty('inputRef');
  });

  it('keeps labels as they are when the tag groups of the project do not come', async () => {
    const { tracer, structure } = setup();
    Object.assign(structure, { getProjectTagGroups: never });

    const run = tracer.startRun({ type: 'chain', name: 'request', labels: { tier: 'gold' } });
    void run.end();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(structure.trace(run.runId)?.annotation).toMatchObject({ labels: { tier: 'gold' } });
  });

  it('closes', async () => {
    const { tracer, structure } = setup();
    vi.spyOn(structure, 'upsertRunBatch').mockImplementation(never);
    tracer.startRun({ type: 'chain', name: 'open' });

    const onClosed = vi.fn();
    void tracer.close().then(onClosed);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('takes a store that answers without a promise', async () => {
    const { tracer, structure, failures } = setup();
    const writes = vi.spyOn(structure, 'upsertTrace').mockReturnValue(undefined as never);
    await tracer.startRun({ type: 'chain', name: 'request' }).end();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(failures).toEqual([]);
  });

  it('writes many runs in parts, and none of them again that is written', async () => {
    const { tracer, structure, failures } = setup({ autoFlush: false });
    for (let index = 0; index < 450; index++) {
      await tracer.startRun({ type: 'chain', name: `request-${index}` }).end();
    }
    const write = structure.upsertRunBatch.bind(structure);
    vi.spyOn(structure, 'upsertRunBatch')
      .mockImplementationOnce(write)
      .mockImplementationOnce(never);

    void tracer.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failures.map(({ kind }) => kind)).toEqual(['flush']);
    expect(structure.batches.map((runs) => runs.length)).toEqual([200]);

    await tracer.flush();
    expect(structure.batches.map((runs) => runs.length)).toEqual([200, 200, 50]);
    expect(new Set(structure.batches.flat().map((run) => run.runId)).size).toBe(450);
    expect(structure.traces).toHaveLength(450);
    expect(tracer.stats()).toMatchObject({ activeTraces: 0, pendingRuns: 0 });
  });

  it('writes traces that finish meanwhile together with the retry', async () => {
    const { tracer, structure } = setup();
    const writes = vi.spyOn(structure, 'upsertRunBatch').mockImplementationOnce(never);
    for (let index = 0; index < 10; index++) {
      await tracer.startRun({ type: 'chain', name: `request-${index}` }).end();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(structure.traces).toHaveLength(10);
  });

  it('answers all who ask for a flush meanwhile with one', async () => {
    const { tracer, structure } = setup({ autoFlush: false });
    const writes = vi.spyOn(structure, 'upsertRunBatch').mockImplementation(never);
    await tracer.startRun({ type: 'chain', name: 'request' }).end();
    const onFlushed = vi.fn();
    void tracer.flush().then(onFlushed);
    await vi.advanceTimersByTimeAsync(1);
    for (let index = 0; index < 10; index++) void tracer.flush().then(onFlushed);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onFlushed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onFlushed).toHaveBeenCalledTimes(11);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it('waits as long as it is told to', async () => {
    const { tracer, structure, failures } = setup({ storeTimeoutMs: 100 });
    vi.spyOn(structure, 'upsertRunBatch').mockImplementationOnce(never);
    await tracer.startRun({ type: 'chain', name: 'request' }).end();
    await vi.advanceTimersByTimeAsync(100);
    expect(failures.map(({ error }) => String(error))).toEqual([
      'Error: The trace store did not answer "upsertRunBatch" within 100ms',
    ]);

    const patient = setup({ storeTimeoutMs: Number.POSITIVE_INFINITY });
    vi.spyOn(patient.structure, 'upsertRunBatch').mockImplementationOnce(never);
    await patient.tracer.startRun({ type: 'chain', name: 'request' }).end();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(patient.failures).toEqual([]);
  });

  it.each([Number.NaN, 0, -1])('takes %s for no limit of yours', async (storeTimeoutMs) => {
    const { tracer, structure, failures } = setup({ storeTimeoutMs });
    vi.spyOn(structure, 'upsertRunBatch').mockImplementationOnce(never);
    await tracer.startRun({ type: 'chain', name: 'request' }).end();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(failures).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(failures).toHaveLength(1);
  });
});
