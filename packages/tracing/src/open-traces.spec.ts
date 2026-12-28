import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tracer, type TracerFailure, type TracerOptions } from './index.js';
import { recordingTraceStore } from './testing/recording-stores.js';

/** What is recorded of a trace that goes on is not lost when the process dies. */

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

describe('Tracer with a trace that goes on', () => {
  it('writes what is recorded of it after 5 seconds', async () => {
    const { tracer, structure } = setup();
    const turn = tracer.startRun({ type: 'chain', name: 'turn' });
    const call = tracer.startRun({ type: 'llm', name: 'model', parentRunId: turn.runId });
    await call.end({ tokens: { input: 10, output: 2 } });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(structure.traces).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(structure.trace(turn.runId)).toMatchObject({
      status: 'running',
      runCount: 2,
      tokens: { input: 10, output: 2 },
    });
    expect(structure.run(turn.runId)).toMatchObject({ status: 'running' });
    expect(structure.run(call.runId)).toMatchObject({ status: 'success' });
  });

  it('writes again only what is new since', async () => {
    const { tracer, structure } = setup();
    const turn = tracer.startRun({ type: 'chain', name: 'turn' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(structure.batches).toHaveLength(1);
    // Nothing happens, so there is nothing to wait for either.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(structure.batches).toHaveLength(1);

    const call = tracer.startRun({ type: 'tool', name: 'search', parentRunId: turn.runId });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(structure.batches[1]?.map(({ runId }) => runId)).toEqual([call.runId]);
    expect(structure.trace(turn.runId)).toMatchObject({ status: 'running', runCount: 2 });
  });

  it('writes one that is over at once, and only then', async () => {
    const { tracer, structure } = setup();
    const turn = tracer.startRun({ type: 'chain', name: 'turn' });
    await vi.advanceTimersByTimeAsync(4_000);
    await turn.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(structure.trace(turn.runId)).toMatchObject({ status: 'success' });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(structure.batches).toHaveLength(1);
  });

  it('writes a run that comes when its trace is written and forgotten', async () => {
    const { tracer, structure } = setup();
    const turn = tracer.startRun({ type: 'chain', name: 'turn' });
    await turn.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(tracer.activeTraceCount).toBe(0);

    const late = tracer.startRun({ type: 'tool', name: 'late', parentRunId: turn.runId });
    await late.end();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(structure.run(late.runId)).toMatchObject({ traceId: turn.runId, status: 'success' });
    expect(tracer.activeTraceCount).toBe(0);
  });

  it('waits as long as it is told to', async () => {
    const { tracer, structure } = setup({ flushIntervalMs: 200 });
    tracer.startRun({ type: 'chain', name: 'turn' });
    await vi.advanceTimersByTimeAsync(199);
    expect(structure.batches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(structure.batches).toHaveLength(1);
  });

  it.each([
    ['flushIntervalMs is Infinity', { flushIntervalMs: Number.POSITIVE_INFINITY }],
    ['autoFlush is off', { autoFlush: false }],
  ])('writes nothing before the trace is over when %s', async (_, options) => {
    const { tracer, structure } = setup(options);
    const turn = tracer.startRun({ type: 'chain', name: 'turn' });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(structure.batches).toHaveLength(0);

    await turn.end();
    await tracer.flush();
    expect(structure.trace(turn.runId)).toMatchObject({ status: 'success' });
  });

  it.each([0, -1, Number.NaN])('takes %s for the default', async (flushIntervalMs) => {
    const { tracer, structure } = setup({ flushIntervalMs });
    tracer.startRun({ type: 'chain', name: 'turn' });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(structure.batches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(structure.batches).toHaveLength(1);
  });

  it('leaves it to the retry when the store fails', async () => {
    const { tracer, structure, failures } = setup({ flushIntervalMs: 100 });
    const writes = vi.spyOn(structure, 'upsertRunBatch');
    structure.unavailable = true;
    const turn = tracer.startRun({ type: 'chain', name: 'turn' });
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toHaveBeenCalledTimes(1);

    // What comes meanwhile does not ask the store more often than the retry does.
    const call = tracer.startRun({ type: 'tool', name: 'search', parentRunId: turn.runId });
    await vi.advanceTimersByTimeAsync(999);
    expect(writes).toHaveBeenCalledTimes(1);
    structure.unavailable = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(structure.run(turn.runId)).toMatchObject({ status: 'running' });
    expect(structure.run(call.runId)).toMatchObject({ status: 'running' });
    expect(failures.map(({ kind }) => kind)).toEqual(['flush']);

    // From here on it goes on as before.
    await call.end();
    await vi.advanceTimersByTimeAsync(100);
    expect(structure.run(call.runId)).toMatchObject({ status: 'success' });
  });

  it('writes many of them side by side', async () => {
    const { tracer, structure } = setup();
    structure.writeDelayMs = 100;
    for (let index = 0; index < 100; index++) {
      tracer.startRun({ type: 'chain', name: `turn-${index}` });
    }
    // One write for all runs, and five times 20 traces.
    await vi.advanceTimersByTimeAsync(5_000 + 100 + 4 * 100);
    expect(structure.traces).toHaveLength(80);
    await vi.advanceTimersByTimeAsync(100);
    expect(structure.traces).toHaveLength(100);
    expect(structure.maxActiveWrites).toBe(20);
  });

  it('writes no trace a second time before the first write of it is answered', async () => {
    const { tracer, structure } = setup({ flushIntervalMs: 10 });
    const names = ['fails', 'slow'];
    const turns = names.map((name) => tracer.startRun({ type: 'chain', name }));
    const write = structure.upsertTrace.bind(structure);
    let failures = 0;
    vi.spyOn(structure, 'upsertTrace').mockImplementation(async (trace) => {
      if (trace.name === 'fails' && failures++ === 0) throw new Error('store unavailable');
      if (trace.status === 'running') await new Promise((resolve) => setTimeout(resolve, 5_000));
      await write(trace);
    });
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all(turns.map((turn) => turn.end()));
    await vi.advanceTimersByTimeAsync(60_000);
    // An older version never lands after a newer one.
    const slow = structure.traces.filter(({ name }) => name === 'slow');
    expect(slow.map(({ status }) => status)).toEqual(['running', 'success']);
    expect(tracer.activeTraceCount).toBe(0);
  });

  it('waits for nothing any more once it is closed', async () => {
    const { tracer, structure } = setup();
    const turn = tracer.startRun({ type: 'chain', name: 'turn' });
    await tracer.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(structure.run(turn.runId)).toMatchObject({ status: 'cancelled' });
  });

  it('does not keep the process alive', () => {
    const unref = vi.fn();
    const setTimer = vi.spyOn(globalThis, 'setTimeout').mockReturnValue({ unref } as never);
    const { tracer } = setup();
    tracer.startRun({ type: 'chain', name: 'turn' });
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
  });
});
