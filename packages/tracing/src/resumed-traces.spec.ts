import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ratioSampler, type StartRunInput, Tracer, type TracerFailure } from './index.js';
import type { TracerOptions } from './recorder.js';
import { recordingTraceStore } from './testing/recording-stores.js';

/** A run that goes on in another process keeps its trace: one is told from beginning to end. */

const BEGIN = Date.parse('2026-01-01T00:00:00.000Z');
/** The time after so many seconds. */
const at = (seconds: number): string => new Date(BEGIN + seconds * 1_000).toISOString();
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000);

/** Processes that write to one store. */
function deployment(options: TracerOptions = {}) {
  const store = recordingTraceStore();
  const failures: TracerFailure[] = [];
  const reads = vi.spyOn(store.structure, 'getTrace');
  const start = (own: TracerOptions = {}): Tracer =>
    Tracer.from(store.traceStore, {
      onError: (failure) => failures.push(failure),
      ...options,
      ...own,
    });
  return { ...store, failures, reads, start };
}

const turn = { runId: 'turn', type: 'chain', name: 'support', sessionId: 'chat' } as const;
const goingOn = { ...turn, resumed: true } as const;

/** A model call of an agent in `parentRunId`, which goes on until it is ended. */
function work(tracer: Tracer, parentRunId = 'turn', model: Partial<StartRunInput> = {}) {
  const agent = tracer.startRun({ type: 'agent', name: 'planner', parentRunId });
  const call = tracer.startRun({ type: 'llm', name: 'm', parentRunId: agent.runId, ...model });
  const end = async (tokens: number): Promise<void> => {
    await call.end({ tokens: { input: tokens, output: 1 }, costUsd: tokens / 100 });
    await agent.end();
  };
  return { agent, call, end };
}

beforeEach(() => {
  vi.useFakeTimers({ now: BEGIN });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a trace whose process is gone', () => {
  it('goes on in the next one, with all that the first has recorded', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun({ ...turn, input: 'hi' });
    const { call, agent } = work(first);
    await call.end({ tokens: { input: 10, output: 1 }, costUsd: 0.1 });
    // This is written, and the process is killed.
    await seconds(10);

    const second = start();
    second.startRun(goingOn);
    const more = work(second);
    await seconds(5);
    expect(structure.trace('turn')).toMatchObject({
      status: 'running',
      startTime: at(0),
      runCount: 5,
      tokens: { input: 10, output: 1 },
    });

    await seconds(5);
    await more.end(20);
    await second.endRun('turn', { output: 'hello' });
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({
      sessionId: 'chat',
      status: 'success',
      startTime: at(0),
      endTime: at(20),
      latencyMs: 20_000,
      runCount: 5,
      tokens: { input: 30, output: 2 },
      costUsd: expect.closeTo(0.3),
    });
    const { startTime, latencyMs, inputRef, outputRef } = structure.run('turn') ?? {};
    expect({ startTime, latencyMs }).toEqual({ startTime: at(0), latencyMs: 20_000 });
    expect(inputRef).toEqual(expect.any(String));
    expect(outputRef).toEqual(expect.any(String));
    // Nobody else can say that this is over.
    expect(structure.run(agent.runId)).toMatchObject({
      status: 'cancelled',
      startTime: at(0),
      endTime: at(10),
      latencyMs: 10_000,
      extra: { closeReason: 'process_gone' },
    });
    expect(second.activeTraceCount).toBe(0);
  });

  it('goes on in a third one', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    await work(first).end(10);
    await seconds(10);
    const second = start();
    second.startRun(goingOn);
    await work(second).end(20);
    work(second);
    await seconds(10);
    const third = start();
    third.startRun(goingOn);
    await work(third).end(30);
    await third.endRun('turn');
    await seconds(0);

    expect(structure.trace('turn')).toMatchObject({
      status: 'success',
      startTime: at(0),
      latencyMs: 20_000,
      runCount: 9,
      tokens: { input: 60, output: 3 },
    });
    const { runs = [] } = (await structure.getTrace('turn')) ?? {};
    expect(runs.filter(({ status }) => status === 'running')).toEqual([]);
    expect(runs.filter(({ status }) => status === 'cancelled')).toHaveLength(2);
  });

  it('has failed when something in the first process has', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    await first
      .startRun({ type: 'tool', name: 'search', parentRunId: 'turn' })
      .end({ error: new Error('down') });
    await seconds(5);
    const second = start();
    second.startRun(goingOn);
    await second.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({ status: 'error', runCount: 2 });
    expect(structure.run('turn')).toMatchObject({ status: 'success' });
  });

  it('keeps the place and the beginning of a run inside of it', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    const { agent } = work(first);
    const child = { runId: 'child', type: 'chain', name: 'research' } as const;
    await seconds(1);
    first.startRun({ ...child, parentRunId: agent.runId, input: 'a question' });
    await seconds(9);

    const second = start();
    second.startRun(goingOn);
    // All that it knows is the run in which the other one was begun.
    second.startRun({ ...child, parentRunId: 'turn', resumed: true });
    await work(second, 'child').end(5);
    await second.endRun('child', { output: 'an answer' });
    await second.endRun('turn');
    await seconds(0);
    expect(structure.run('child')).toMatchObject({
      parentRunId: agent.runId,
      agent: { name: 'planner', runId: agent.runId },
      status: 'success',
      startTime: at(1),
      endTime: at(10),
      latencyMs: 9_000,
      inputRef: expect.any(String),
      outputRef: expect.any(String),
    });
    expect(structure.trace('turn')).toMatchObject({ status: 'success', runCount: 6 });
  });

  it('keeps the beginning of a run inside of it that goes on later', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    const child = { runId: 'child', type: 'chain', name: 'research', parentRunId: 'turn' } as const;
    await seconds(1);
    first.startRun(child);
    const { agent } = work(first, 'child');
    await seconds(9);

    const second = start();
    second.startRun(goingOn);
    await seconds(5);
    second.startRun({ ...child, resumed: true });
    await seconds(5);
    expect(structure.run('child')).toMatchObject({ status: 'running', startTime: at(1) });
    await second.endRun('child');
    await second.endRun('turn');
    await seconds(0);
    expect(structure.run('child')).toMatchObject({ startTime: at(1), latencyMs: 19_000 });
    // It was over when the second process took over.
    expect(structure.run(agent.runId)).toMatchObject({ endTime: at(10), latencyMs: 9_000 });
  });

  it('says that the input of the first process was too large', async () => {
    const { structure, start } = deployment({ maxPayloadBytes: 100 });
    start().startRun({ ...turn, input: 'x'.repeat(200) });
    await seconds(5);
    const second = start();
    second.startRun(goingOn);
    await second.endRun('turn', { output: 'y'.repeat(200) });
    await seconds(0);
    expect(structure.run('turn')).toMatchObject({ truncated: { input: true, output: true } });
    expect(structure.trace('turn')).toMatchObject({ hasTruncatedPayloads: true });
  });

  it('takes no less than no time when the clocks differ', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    await seconds(20);
    const { agent } = work(first);
    await seconds(5);
    vi.setSystemTime(at(10));
    const second = start();
    second.startRun(goingOn);
    await second.endRun('turn');
    await seconds(0);
    expect(structure.run(agent.runId)).toMatchObject({ endTime: at(20), latencyMs: 0 });
  });

  it('is one from here on when the first has written nothing', async () => {
    const { structure, start } = deployment();
    start().startRun(turn);
    vi.clearAllTimers();
    await seconds(10);
    const second = start();
    second.startRun(goingOn);
    await second.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({
      status: 'success',
      startTime: at(10),
      runCount: 1,
    });
  });

  it('is read when it goes on, and once more when it is over', async () => {
    const { structure, reads, start } = deployment();
    const first = start();
    first.startRun(turn);
    await seconds(5);
    expect(reads).not.toHaveBeenCalled();
    const second = start();
    second.startRun(goingOn);
    for (let round = 0; round < 10; round++) {
      await work(second).end(1);
      await seconds(5);
    }
    expect(reads).toHaveBeenCalledTimes(1);
    await second.endRun('turn');
    await seconds(0);
    expect(reads).toHaveBeenCalledTimes(2);
    // What is stored already is not written once more.
    expect(structure.batches.at(-1)?.map(({ runId }) => runId)).toEqual(['turn']);
  });

  it('is written without what the store does not tell', async () => {
    const { structure, reads, failures, start } = deployment();
    const first = start();
    first.startRun(turn);
    await work(first).end(10);
    await seconds(5);
    reads.mockRejectedValue(new Error('no permission to read'));
    const second = start();
    second.startRun(goingOn);
    await work(second).end(20);
    await second.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({
      status: 'success',
      runCount: 3,
      tokens: { input: 20, output: 1 },
    });
    expect(failures).toEqual([
      {
        kind: 'flush',
        message: 'Could not read what another process has recorded of a trace',
        error: new Error('no permission to read'),
        traceId: 'turn',
      },
    ]);
    expect(second.activeTraceCount).toBe(0);
  });

  it('keeps what it has read when it cannot be read once more', async () => {
    const { structure, reads, start } = deployment();
    const first = start();
    first.startRun(turn);
    await work(first).end(10);
    await seconds(5);
    const second = start();
    second.startRun(goingOn);
    await seconds(5);
    reads.mockRejectedValue(new Error('down'));
    await work(second).end(20);
    await second.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({
      status: 'success',
      startTime: at(0),
      runCount: 5,
      tokens: { input: 30, output: 2 },
    });
  });

  it('is written once the store works again', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    const { agent } = work(first);
    await seconds(5);
    const second = start();
    second.startRun(goingOn);
    await second.endRun('turn');
    structure.failNextWrites = 2;
    await seconds(10);
    expect(structure.trace('turn')).toMatchObject({ status: 'success', startTime: at(0) });
    expect(structure.run(agent.runId)).toMatchObject({ status: 'cancelled', endTime: at(5) });
    expect(second.activeTraceCount).toBe(0);
  });

  it('has an end when the next process stops as well', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    const { agent } = work(first);
    await seconds(5);
    const second = start();
    second.startRun(goingOn);
    await second.close();
    expect(structure.trace('turn')).toMatchObject({ status: 'cancelled', startTime: at(0) });
    expect(structure.run('turn')).toMatchObject({ extra: { closeReason: 'open_at_close' } });
    expect(structure.run(agent.runId)).toMatchObject({ extra: { closeReason: 'process_gone' } });
  });

  it('is not asked for when it is not recorded', async () => {
    const { structure, reads, start } = deployment({ sampler: ratioSampler(0) });
    const second = start();
    expect(second.startRun(goingOn).recorded).toBe(false);
    await second.endRun('turn');
    await second.flush();
    expect(reads).not.toHaveBeenCalled();
    expect(structure.traces).toEqual([]);
  });

  it('is found by many at once, and by one that comes while others are read', async () => {
    const { structure, reads, start } = deployment();
    const first = start();
    for (const runId of ['a', 'b', 'c']) first.startRun({ ...turn, runId });
    await seconds(5);
    const second = start();
    reads.mockImplementationOnce(async (traceId) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      second.startRun({ ...goingOn, runId: 'c' });
      return structure.getTrace(traceId);
    });
    for (const runId of ['a', 'b']) second.startRun({ ...goingOn, runId });
    void second.flush();
    await vi.advanceTimersByTimeAsync(100);
    // None was written with the time at which it goes on here.
    expect(structure.traces.map(({ startTime }) => startTime)).toEqual(Array(6).fill(at(0)));
  });
});

describe('a trace that goes on elsewhere', () => {
  it('counts what the first process writes when the next one has it already', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    const { agent, call } = work(first);
    await seconds(7);

    await first.endRun('turn', { goesOnElsewhere: true });
    const second = start();
    second.startRun(goingOn);
    await work(second).end(20);
    await second.flush();
    // The first process is still there, and says itself how this ends.
    expect(structure.run(agent.runId)).toMatchObject({ status: 'running' });
    await call.end({ tokens: { input: 10, output: 1 }, costUsd: 0.1 });
    await agent.end({ cancelled: true });
    await seconds(1);
    expect(first.activeTraceCount).toBe(0);
    expect(structure.trace('turn')).toMatchObject({ status: 'running', startTime: at(0) });

    await second.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({
      status: 'success',
      startTime: at(0),
      latencyMs: 8_000,
      runCount: 5,
      tokens: { input: 30, output: 2 },
      costUsd: expect.closeTo(0.3),
    });
    // The first process has said how it ended.
    const { status, extra } = structure.run(agent.runId) ?? {};
    expect({ status, extra }).toEqual({ status: 'cancelled', extra: undefined });
  });

  it('has begun with what the first process did, though that had not said so yet', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    const { agent, end } = work(first);
    await seconds(2);
    await first.endRun('turn', { goesOnElsewhere: true });
    const second = start();
    second.startRun(goingOn);
    await second.flush();
    await end(10);
    await agent.end();
    await seconds(1);
    await second.endRun('turn');
    await seconds(0);
    expect(structure.run('turn')).toMatchObject({ startTime: at(0), latencyMs: 3_000 });
    expect(structure.trace('turn')).toMatchObject({
      startTime: at(0),
      latencyMs: 3_000,
      runCount: 3,
      tokens: { input: 10, output: 1 },
    });
  });

  it('has the end that the last process gives it, whatever the first one still writes', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun({ ...turn, input: 'hi' });
    const { end } = work(first);
    const child = first.startRun({ type: 'chain', name: 'research', parentRunId: 'turn' });
    await seconds(5);
    structure.failNextWrites = 1;
    const late = work(first, child.runId);
    void first.flush();
    await seconds(0);
    // The first write of it has failed and is to be done again, when the run is lost.
    await child.end({ goesOnElsewhere: true });
    await first.endRun('turn', { goesOnElsewhere: true });
    const second = start();
    second.startRun(goingOn);
    second.startRun({ ...turn, runId: child.runId, parentRunId: 'turn', resumed: true });
    await second.endRun(child.runId);
    await second.endRun('turn', { output: 'hello' });
    await second.flush();
    const last = structure.traces.length;
    const written = structure.batches.length;

    await end(10);
    await late.end(10);
    await seconds(60);
    expect(structure.traces).toHaveLength(last);
    const afterwards = structure.batches.slice(written).flat();
    expect(afterwards.map(({ type }) => type).sort()).toEqual(['agent', 'agent', 'llm', 'llm']);
    expect(structure.run('turn')).toMatchObject({ status: 'success' });
    expect(structure.run(child.runId)).toMatchObject({ status: 'success' });
    expect(first.activeTraceCount).toBe(0);
  });

  it('is left to the last process by all that had it before', async () => {
    const { structure, reads, start } = deployment();
    const first = start();
    first.startRun(turn);
    const { agent } = work(first);
    await seconds(5);
    const second = start();
    second.startRun(goingOn);
    await work(second).end(10);
    await second.endRun('turn', { goesOnElsewhere: true });
    await seconds(5);
    expect(second.activeTraceCount).toBe(0);
    expect(reads).not.toHaveBeenCalled();
    expect(structure.run(agent.runId)).toMatchObject({ status: 'running' });
    expect(structure.trace('turn')).toMatchObject({ status: 'running', runCount: 3 });

    const third = start();
    third.startRun(goingOn);
    await third.endRun('turn');
    await seconds(0);
    expect(structure.run(agent.runId)).toMatchObject({ status: 'cancelled', endTime: at(10) });
    expect(structure.trace('turn')).toMatchObject({ status: 'success', runCount: 5 });
  });

  it('comes back with what another process has done meanwhile', async () => {
    const { structure, start } = deployment();
    const first = start();
    first.startRun(turn);
    // This one does not listen when it is told to stop, so the trace is not forgotten.
    const { end } = work(first);
    await seconds(5);
    await first.endRun('turn', { goesOnElsewhere: true });
    const second = start();
    second.startRun(goingOn);
    await work(second).end(20);
    await second.endRun('turn', { goesOnElsewhere: true });
    await seconds(5);

    first.startRun(goingOn);
    await end(10);
    await first.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({
      status: 'success',
      startTime: at(0),
      latencyMs: 10_000,
      runCount: 5,
      tokens: { input: 30, output: 2 },
    });
    expect(first.activeTraceCount).toBe(0);
  });

  it.each([
    ['before', 0],
    ['after', 1],
  ])('comes back to the same tracer %s that has written it', async (_, wait) => {
    const { structure, start } = deployment();
    const tracer = start();
    tracer.startRun(turn);
    await work(tracer).end(10);
    await seconds(5);
    await tracer.endRun('turn', { goesOnElsewhere: true });
    if (wait > 0) await seconds(wait);
    expect(tracer.activeTraceCount).toBe(wait === 0 ? 1 : 0);
    tracer.startRun(goingOn);
    await work(tracer).end(20);
    await tracer.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({
      status: 'success',
      startTime: at(0),
      latencyMs: (5 + wait) * 1_000,
      runCount: 5,
      tokens: { input: 30, output: 2 },
    });
    expect(tracer.activeTraceCount).toBe(0);
  });

  it('stays the same in a tracer that never heard of an end', async () => {
    const { structure, start } = deployment();
    const tracer = start();
    tracer.startRun(turn);
    await seconds(5);
    tracer.startRun(goingOn);
    await tracer.endRun('turn');
    await seconds(0);
    expect(structure.trace('turn')).toMatchObject({ status: 'success', runCount: 1 });
    expect(tracer.activeTraceCount).toBe(0);
  });
});
