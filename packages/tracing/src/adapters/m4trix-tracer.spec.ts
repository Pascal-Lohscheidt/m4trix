import { AIMessage } from '@langchain/core/messages';
import {
  Agent,
  AgentNetwork,
  AgentNetworkEvent,
  type AgentNetworkStore,
  createInMemoryNetworkStore,
  LoopAgent,
  type NetworkTracer,
  type NetworkUsageEvent,
  noopRunTraceScope,
  registerSSEStream,
  Tool,
  type UsageReport,
  UserMessage,
} from '@m4trix/core';
import { scriptedModel } from '@m4trix/core/testing';
import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  readAnnotationHistory,
  readLabels,
  TRACER_LABEL_AUTHOR,
  type TraceEvent,
  Tracer,
  type TracerOptions,
  type TraceStore,
} from '../index.js';
import { recordingTraceStore } from '../testing/recording-stores.js';
import { toM4trixTracer } from './m4trix-tracer.js';

const trigger = (runId: string) => ({
  name: 'message',
  meta: { runId, contextId: 'ctx-1' },
  payload: { message: 'hello' },
});

const firstRun = { runId: 'run-1', contextId: 'ctx-1', event: 'message' };

/** The run's usage so far, which the tracer has no use for. */
const runUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  byModel: {},
};

function setup(options: TracerOptions = {}) {
  const store = recordingTraceStore();
  const tracer = Tracer.from(store.traceStore, { onError: () => {}, ...options });
  return { ...store, tracer };
}

describe('toM4trixTracer', () => {
  it('turns a network run into a trace with the context as its session', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer, { name: 'support-bot', projectId: 'support' });

    await network.onRunStart(firstRun);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    expect(structure.trace('run-1')).toMatchObject({
      name: 'support-bot',
      sessionId: 'ctx-1',
      projectId: 'support',
      status: 'success',
    });
  });

  it('records whose run it is, when it is told to', async () => {
    for (const captureUser of [true, false, undefined]) {
      const { tracer, structure } = setup();
      const network = toM4trixTracer(tracer, { captureUser });
      await network.onRunStart({ ...firstRun, principalId: 'user-1' });
      await network.onRunStart({ ...firstRun, runId: 'run-2' });
      await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });
      await network.onRunEnd({ runId: 'run-2', contextId: 'ctx-1' });

      expect(structure.trace('run-1')?.userId).toBe(captureUser ? 'user-1' : undefined);
      expect(structure.trace('run-2')).not.toHaveProperty('userId');
    }
  });

  it('gives a detached run a trace of its own, which says what began it', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer, { name: 'support-bot', labels: { source: 'prod' } });
    const build = { contextId: 'ctx-1/build', event: 'build' };
    const detachedFrom = { runId: 'run-1', contextId: 'ctx-1', agentId: 'planner' };
    const tool = { name: 'start_build', toolCallId: 'call-1' };

    await network.onRunStart(firstRun);
    await network.onRunStart({ ...build, runId: 'run-2', detachedFrom });
    await network.onRunStart({ ...build, runId: 'run-3', detachedFrom: { ...detachedFrom, tool } });
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });
    // Both go on after the trace of the run they were begun in is over.
    await network.onRunEnd({ runId: 'run-2', contextId: 'ctx-1/build' });
    await network.onRunEnd({ runId: 'run-3', contextId: 'ctx-1/build' });

    expect(structure.trace('run-1')).toMatchObject({ status: 'success', runCount: 1 });
    const from = { detachedFromRunId: 'run-1', detachedFromContextId: 'ctx-1', agentId: 'planner' };
    expect(structure.trace('run-2')).toMatchObject({
      name: 'support-bot',
      sessionId: 'ctx-1/build',
      status: 'success',
      runCount: 1,
    });
    expect(structure.run('run-2')?.metadata).toEqual({ ...from, event: 'build' });
    expect(structure.run('run-3')?.metadata).toEqual({
      ...from,
      event: 'build',
      tool: 'start_build',
      toolCallId: 'call-1',
    });
    // One that nothing began has none of it.
    expect(structure.run('run-1')?.metadata).toBeUndefined();
  });

  it('nests a run begun in another one under the invocation that began it', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer, { name: 'support-bot', labels: { source: 'prod' } });
    const parent = { runId: 'run-1', agentId: 'planner' };

    await network.onRunStart(firstRun);
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      trigger: trigger('run-1'),
    });
    const child = { contextId: 'ctx-2', event: 'research' };
    await network.onRunStart({ ...child, runId: 'run-2', parent: { ...parent, scope } });
    // Without a scope (e.g. the tracer failed on the invocation) it lands under the run itself.
    await network.onRunStart({ ...child, runId: 'run-3', parent });
    await network.onRunEnd({ runId: 'run-3', contextId: 'ctx-2' });
    await network.onRunEnd({ runId: 'run-2', contextId: 'ctx-2' }, new Error('gave up'));
    await network.onAgentInvokeEnd(scope);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    // Named after the event it was begun with: the name of the network is that of the trace.
    expect(structure.run('run-2')).toMatchObject({
      traceId: 'run-1',
      parentRunId: scope.runId,
      type: 'chain',
      name: 'research',
      metadata: { contextId: 'ctx-2' },
      status: 'error',
    });
    expect(structure.run('run-3')).toMatchObject({ traceId: 'run-1', parentRunId: 'run-1' });
    // The session, the project and the labels are those of the whole trace.
    expect(structure.run('run-2')?.annotation).toBeUndefined();
    expect(structure.trace('run-1')).toMatchObject({
      name: 'support-bot',
      sessionId: 'ctx-1',
      runCount: 4,
    });
  });

  it('nests what the call of a tool began or used under the span of the call', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer);

    await network.onRunStart(firstRun);
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      trigger: trigger('run-1'),
    });
    const calls = ['call-1', 'call-2'].map((toolCallId) => ({
      name: 'search',
      toolCallId,
      span: scope.startRun('tool', 'search', toolCallId),
    }));
    for (const [index, tool] of calls.entries()) {
      const run = { runId: `child-${index + 1}`, contextId: 'ctx-2' };
      const parent = { runId: 'run-1', agentId: 'planner', tool, scope };
      await network.onRunStart({ ...run, event: 'research', parent });
      await network.onUsage?.({
        runId: 'run-1',
        contextId: 'ctx-1',
        agentId: 'planner',
        tool,
        usage: { inputTokens: 5, model: tool.toolCallId },
        runUsage,
        scope,
      });
      // A run that goes on when the call is over is a part of it, too.
      await tool.span.end('found');
      await network.onRunEnd(run);
    }
    await network.onAgentInvokeEnd(scope);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    const runs = (await structure.getTrace('run-1'))?.runs ?? [];
    for (const [index, { span, toolCallId }] of calls.entries()) {
      expect(structure.run(`child-${index + 1}`)).toMatchObject({ parentRunId: span.runId });
      expect(runs.find(({ model }) => model === toolCallId)).toMatchObject({
        parentRunId: span.runId,
        name: 'search',
        metadata: { source: 'reportUsage', agentId: 'planner', tool: 'search', toolCallId },
      });
    }
    expect(structure.trace('run-1')).toMatchObject({ tokens: { input: 10, output: 0 } });
  });

  it('nests agent invocations and their spans, reading usage from LLM span output', async () => {
    const { tracer, structure, payloads } = setup();
    const network = toM4trixTracer(tracer);

    await network.onRunStart(firstRun);
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      channel: 'main',
      trigger: trigger('run-1'),
    });
    const llm = scope.startRun('llm', 'gpt-4o', { message: 'hello' });
    await llm.end(
      new AIMessage({
        content: 'hi',
        usage_metadata: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
        response_metadata: { model_name: 'gpt-4o-2024-08-06' },
      }),
    );
    const search = scope.startRun('tool', 'search', 'query');
    await search.end(undefined, new Error('search down'));
    await network.onAgentInvokeEnd(scope);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    expect(scope).toMatchObject({ contextId: 'ctx-1' });
    expect(structure.run(scope.runId)).toMatchObject({
      type: 'agent',
      name: 'planner',
      parentRunId: 'run-1',
      metadata: { agentId: 'planner', channel: 'main', event: 'message' },
      status: 'success',
    });
    expect(payloads.payloads.get(structure.run(scope.runId)?.inputRef ?? '')).toEqual({
      event: 'message',
      payload: { message: 'hello' },
    });
    expect(structure.run(llm.runId)).toMatchObject({
      type: 'llm',
      parentRunId: scope.runId,
      model: 'gpt-4o-2024-08-06',
      tokens: { input: 12, output: 3 },
    });
    expect(structure.run(search.runId)).toMatchObject({
      status: 'error',
      error: { message: 'search down' },
    });
    expect(structure.trace('run-1')).toMatchObject({
      runCount: 4,
      status: 'error',
      tokens: { input: 12, output: 3 },
    });
  });

  it('records reported usage as an llm run under the reporting invocation', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer);
    await network.onRunStart(firstRun);
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      trigger: trigger('run-1'),
    });
    await network.onUsage?.({
      runId: 'run-1',
      contextId: 'ctx-1',
      agentId: 'planner',
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        cacheReadTokens: 4,
        cacheWriteTokens: 2,
        costUsd: 0.25,
        model: 'gpt-x',
      },
      runUsage,
      scope,
    });
    // Without a scope (e.g. the tracer never saw the invocation) it lands on the network run.
    await network.onUsage?.({
      runId: 'run-1',
      contextId: 'ctx-1',
      agentId: 'planner',
      tool: { name: 'embed', toolCallId: 'call-1' },
      usage: { inputTokens: 3 },
      runUsage,
    });
    await network.onAgentInvokeEnd(scope);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    const record = await structure.getTrace(structure.trace('run-1')?.traceId ?? '');
    const usageRuns = record?.runs.filter((run) => run.type === 'llm') ?? [];
    expect(usageRuns).toEqual([
      expect.objectContaining({
        parentRunId: scope.runId,
        name: 'gpt-x',
        model: 'gpt-x',
        status: 'success',
        tokens: { input: 20, output: 5, cached: 4, cacheCreation: 2 },
        costUsd: 0.25,
        metadata: { source: 'reportUsage', agentId: 'planner' },
      }),
      expect.objectContaining({
        parentRunId: 'run-1',
        name: 'embed',
        tokens: { input: 3, output: 0 },
        metadata: {
          source: 'reportUsage',
          agentId: 'planner',
          tool: 'embed',
          toolCallId: 'call-1',
        },
      }),
    ]);
    expect(structure.trace('run-1')).toMatchObject({
      tokens: { input: 23, output: 5, cached: 4, cacheCreation: 2 },
      costUsd: 0.25,
    });
  });

  describe('usage reported while a model call is traced', () => {
    /** An agent at work, whose usage reports go to the tracer as core passes them on. */
    async function invocation() {
      const { tracer, structure } = setup();
      const network = toM4trixTracer(tracer);
      await network.onRunStart(firstRun);
      const scope = await network.onAgentInvokeStart({
        agentId: 'planner',
        trigger: trigger('run-1'),
      });
      return {
        scope,
        report: (usage: UsageReport, tool?: NetworkUsageEvent['tool']) => {
          void network.onUsage?.({
            runId: 'run-1',
            contextId: 'ctx-1',
            agentId: 'planner',
            ...(tool && { tool }),
            usage,
            runUsage,
            scope,
          });
        },
        /** Ends everything; the model calls the trace has, and what it adds up. */
        end: async () => {
          await network.onAgentInvokeEnd(scope);
          await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });
          const record = await structure.getTrace('run-1');
          return {
            calls: record?.runs.filter(({ type }) => type === 'llm') ?? [],
            trace: structure.trace('run-1'),
          };
        },
      };
    }

    it('is that of the call, and counted once', async () => {
      const { scope, report, end } = await invocation();

      const call = scope.startRun('llm', 'small', { prompt: 'Hi' });
      report({
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 400,
        costUsd: 0.01,
        model: 'gpt-x',
      });
      await call.end({ text: 'Hello' });

      const { calls, trace } = await end();
      expect(calls).toEqual([
        expect.objectContaining({
          runId: call.runId,
          name: 'small',
          model: 'gpt-x',
          tokens: { input: 1000, output: 100, cached: 400 },
          costUsd: 0.01,
        }),
      ]);
      expect(trace).toMatchObject({ tokens: { input: 1000, output: 100 }, costUsd: 0.01 });
    });

    it('is not added to the same numbers in the output of the call', async () => {
      const { scope, report, end } = await invocation();

      const call = scope.startRun('llm', 'small');
      report({ inputTokens: 12, outputTokens: 3, costUsd: 0.5 });
      await call.end(
        new AIMessage({
          content: 'hi',
          usage_metadata: {
            input_tokens: 12,
            output_tokens: 3,
            total_tokens: 15,
            output_token_details: { reasoning: 2 },
          },
          response_metadata: { model_name: 'gpt-4o' },
        }),
      );

      const { calls, trace } = await end();
      expect(calls).toEqual([
        expect.objectContaining({
          runId: call.runId,
          model: 'gpt-4o',
          tokens: { input: 12, output: 3, reasoning: 2 },
          costUsd: 0.5,
        }),
      ]);
      expect(trace?.tokens).toEqual({ input: 12, output: 3, reasoning: 2 });
    });

    it('is a call of its own when the output of the traced one has other numbers', async () => {
      const { scope, report, end } = await invocation();

      const call = scope.startRun('llm', 'large');
      report({ inputTokens: 50, model: 'embedder' });
      await call.end({ usage: { prompt_tokens: 900, completion_tokens: 90 } });

      const { calls, trace } = await end();
      expect(calls.map(({ name, tokens }) => [name, tokens])).toEqual([
        ['large', { input: 900, output: 90 }],
        ['embedder', { input: 50, output: 0 }],
      ]);
      expect(trace?.tokens).toEqual({ input: 950, output: 90 });
    });

    it('goes to the right one of several calls at once', async () => {
      const { scope, report, end } = await invocation();

      const slow = scope.startRun('llm', 'slow');
      const quick = scope.startRun('llm', 'quick');
      report({ inputTokens: 1, model: 'quick' });
      await quick.end({ text: '…' });
      report({ inputTokens: 2, model: 'slow' });
      await slow.end({ text: '…' });

      const { calls } = await end();
      expect(calls.map(({ name, tokens }) => [name, tokens?.input])).toEqual([
        ['slow', 2],
        ['quick', 1],
      ]);
    });

    it('goes to a call that goes on after another one was ended twice', async () => {
      const { scope, report, end } = await invocation();

      const long = scope.startRun('llm', 'long');
      const short = scope.startRun('llm', 'short');
      await short.end({ text: '…' });
      await short.end({ text: '…' });
      report({ inputTokens: 4 });
      await long.end({ text: '…' });

      const { calls } = await end();
      expect(calls.map(({ name, tokens }) => [name, tokens?.input])).toEqual([
        ['long', 4],
        ['short', undefined],
      ]);
    });

    it('is not lost with a call that never ends', async () => {
      const { scope, report, end } = await invocation();

      const call = scope.startRun('llm', 'small');
      report({ inputTokens: 7, model: 'gpt-x' });

      const { calls, trace } = await end();
      expect(calls).toEqual([
        expect.objectContaining({ runId: call.runId }),
        expect.objectContaining({ name: 'gpt-x', tokens: { input: 7, output: 0 } }),
      ]);
      expect(trace?.tokens).toEqual({ input: 7, output: 0 });
    });

    it('stays apart when a tool reports it, or when the call is over', async () => {
      const { scope, report, end } = await invocation();

      const call = scope.startRun('llm', 'small');
      report({ inputTokens: 3 }, { name: 'embed', toolCallId: 'call-1' });
      await call.end({ text: 'Hello' });
      report({ inputTokens: 5, model: 'gpt-x' });

      const { calls } = await end();
      expect(calls.map(({ name, tokens }) => [name, tokens?.input])).toEqual([
        ['small', undefined],
        ['embed', 3],
        ['gpt-x', 5],
      ]);
    });
  });

  it('records published events on the network run, unless turned off', async () => {
    for (const captureEvents of [true, false]) {
      const { tracer, structure, payloads } = setup();
      const network = toM4trixTracer(tracer, { captureEvents });

      await network.onRunStart(firstRun);
      await network.onEventPublish({
        channel: 'main',
        name: 'message',
        meta: { runId: 'run-1', contextId: 'ctx-1' },
        payload: { message: 'hello' },
      });
      await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

      const eventsRef = structure.run('run-1')?.eventsRef;
      if (captureEvents) {
        expect(payloads.payloads.get(eventsRef ?? '')).toEqual([
          {
            name: 'message',
            time: expect.any(String),
            data: { channel: 'main', payload: { message: 'hello' } },
          },
        ]);
      } else {
        expect(eventsRef).toBeUndefined();
      }
    }
  });

  it('ends failed agent invocations and runs as errors', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer);

    await network.onRunStart(firstRun);
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      trigger: trigger('run-1'),
    });
    await network.onAgentInvokeEnd(scope, new Error('agent crashed'));
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' }, new Error('run failed'));

    expect(structure.run(scope.runId)).toMatchObject({
      status: 'error',
      error: { message: 'agent crashed' },
    });
    expect(structure.run('run-1')).toMatchObject({
      status: 'error',
      error: { message: 'run failed' },
    });
  });

  it('records cancelled runs and invocations as cancelled, not as errors', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer);

    await network.onRunStart(firstRun);
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      trigger: trigger('run-1'),
    });
    // Core still passes an error for tracers that predate the status; the status wins.
    await network.onAgentInvokeEnd(scope, new Error('Agent invocation aborted'), {
      status: 'cancelled',
    });
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' }, new Error('Run cancelled'), {
      status: 'cancelled',
    });

    expect(structure.run(scope.runId)).toMatchObject({ status: 'cancelled' });
    expect(structure.run(scope.runId)?.error).toBeUndefined();
    expect(structure.run('run-1')).toMatchObject({ status: 'cancelled' });
    expect(structure.run('run-1')?.error).toBeUndefined();
    expect(structure.trace('run-1')).toMatchObject({ status: 'cancelled' });
  });

  it('goes on with the runs that another process had, in their traces', async () => {
    const { traceStore, structure } = recordingTraceStore();
    const [there, here] = [1, 2].map(() =>
      toM4trixTracer(Tracer.from(traceStore, { onError: () => {} })),
    ) as [NetworkTracer, NetworkTracer];
    const parent = { runId: 'run-1', agentId: 'planner' };
    const child = { runId: 'run-2', contextId: 'ctx-2', event: 'research', parent };
    const detachedFrom = { ...parent, contextId: 'ctx-1' };
    const detached = { runId: 'run-3', contextId: 'ctx-3', event: 'build', detachedFrom };
    const invoked = { agentId: 'planner', trigger: trigger('run-1') };

    await there.onRunStart(firstRun);
    const scope = await there.onAgentInvokeStart(invoked);
    await there.onRunStart({ ...child, parent: { ...parent, scope } });
    await there.onRunStart(detached);
    const lost = new Error('It goes on in another process');
    await there.onAgentInvokeEnd(scope, lost, { status: 'cancelled' });
    for (const run of [child, firstRun, detached]) {
      await there.onRunEnd(run, lost, { status: 'cancelled', goesOnElsewhere: true });
    }
    for (const { runId } of [child, firstRun, detached]) {
      expect(structure.run(runId)).toMatchObject({ status: 'running' });
    }

    await here.onRunStart({ ...firstRun, resumed: true });
    // Of the invocation that began it, this process only knows the run.
    const standIn = { ...parent, scope: noopRunTraceScope(firstRun) };
    await here.onRunStart({ ...child, resumed: true, parent: standIn });
    await here.onRunStart({ ...detached, resumed: true });
    await here.onAgentInvokeEnd(await here.onAgentInvokeStart(invoked));
    for (const run of [child, firstRun, detached]) await here.onRunEnd(run);

    expect(structure.trace('run-1')).toMatchObject({ status: 'success', runCount: 4 });
    expect(structure.run('run-2')).toMatchObject({
      traceId: 'run-1',
      parentRunId: scope.runId,
      status: 'success',
    });
    expect(structure.trace('run-3')).toMatchObject({ status: 'success', runCount: 1 });
  });

  it('still records errors passed with an explicit error status', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer);

    await network.onRunStart(firstRun);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' }, new Error('boom'), {
      status: 'error',
    });

    expect(structure.trace('run-1')).toMatchObject({ status: 'error' });
  });

  it('forwards record-time labels to the root trace and populates run.agent on model runs inside agents', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer, {
      name: 'support-network',
      projectId: 'support',
      labels: { pii: 'containsPII', source: 'network' },
    });

    await network.onRunStart(firstRun);
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      channel: 'main',
      trigger: trigger('run-1'),
    });
    const llm = scope.startRun('llm', 'gpt-4o', { message: 'hello' });
    await llm.end(
      new AIMessage({
        content: 'hi',
        usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }),
    );
    await network.onAgentInvokeEnd(scope);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    const trace = structure.trace('run-1');
    expect(readLabels(trace?.annotation)).toEqual({ pii: 'containsPII', source: 'network' });
    const history = readAnnotationHistory(trace?.annotation);
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: 'labels.pii',
          newValue: 'containsPII',
          author: TRACER_LABEL_AUTHOR,
        }),
        expect.objectContaining({
          target: 'labels.source',
          newValue: 'network',
          author: TRACER_LABEL_AUTHOR,
        }),
      ]),
    );
    // Record-time root labels are attached only to Trace.annotation, never duplicated on rootRun.
    expect(structure.run('run-1')?.annotation).toBeUndefined();

    // Model runs inside `type: 'agent'` automatically inherit `run.agent`.
    expect(structure.run(llm.runId)?.agent).toEqual({
      name: 'planner',
      runId: scope.runId,
    });
  });
});

describe('toM4trixTracer in an agent network', () => {
  const request = AgentNetworkEvent.of('request', S.Struct({ request: S.String }));
  const response = AgentNetworkEvent.of('response', S.Struct({ response: S.String }));

  function network(tracer: Tracer) {
    return AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent, endsOn }) => {
        const client = createChannel('client').proxy(proxy.sse());
        endsOn(response);
        registerAgent(
          Agent.of('answerer')
            .listensTo([request])
            .emits([response])
            .logic(async ({ triggerEvent, emit, tracing }) => {
              const llm = tracing.startRun('llm', 'answer', triggerEvent.payload);
              await llm.end(
                new AIMessage({
                  content: 'pong',
                  usage_metadata: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
                }),
              );
              emit({ name: 'response', payload: { response: 'pong' } });
            }),
        )
          .subscribe(mainChannel)
          .publishTo(client);
      },
      { networkTracer: toM4trixTracer(tracer) },
    );
  }

  async function ask(tracer: Tracer): Promise<unknown> {
    const app = await network(tracer).start();
    const api = app.expose(
      registerSSEStream({
        channel: 'client',
        triggerEvents: [request],
        onRequest: ({ emitStartEvent, payload }) =>
          emitStartEvent({
            contextId: 'conversation-1',
            runId: crypto.randomUUID(),
            event: request.fromJson(payload),
          }),
      }),
    );
    const httpRequest = new Request('http://test/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: 'ping' }),
    });
    const received = await api.createStream({ request: httpRequest }, async (stream) => {
      // Read until the run ends; stopping early would cancel the run.
      const events = [];
      for await (const event of stream) events.push(event);
      return events[0];
    });
    await app.stop();
    return received;
  }

  it('records the whole request as one trace: run, agent, LLM span, and events', async () => {
    const { tracer, structure, payloads } = setup();

    const received = await ask(tracer);
    await expectEventually(() => expect(structure.traces.at(-1)?.status).toBe('success'));

    expect(received).toMatchObject({ name: 'response', payload: { response: 'pong' } });
    expect(structure.traces.map((trace) => trace.traceId)).toSatisfy(
      (ids: string[]) => new Set(ids).size === 1,
    );
    const trace = structure.traces.at(-1);
    expect(trace).toMatchObject({
      name: 'agent-network',
      sessionId: 'conversation-1',
      runCount: 3,
      tokens: { input: 7, output: 1 },
    });
    const record = await structure.getTrace(trace?.traceId ?? '');
    const agent = record?.runs.find((run) => run.type === 'agent');
    expect(agent).toMatchObject({ parentRunId: trace?.rootRunId, name: 'answerer' });
    expect(record?.runs.find((run) => run.type === 'llm')).toMatchObject({
      parentRunId: agent?.runId,
    });

    const events = payloads.payloads.get(
      structure.run(trace?.rootRunId ?? '')?.eventsRef ?? '',
    ) as TraceEvent[];
    expect(events.map((event) => event.name)).toEqual(
      expect.arrayContaining(['request', 'response']),
    );
  });

  const ping = () =>
    new Request('http://test/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: 'ping' }),
    });

  /** request -> worker: says it started, then works until its signal aborts. */
  function workingNetwork(tracer: Tracer) {
    const progress = AgentNetworkEvent.of('progress', S.Struct({ step: S.Number }));
    return AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent }) => {
        const client = createChannel('client').proxy(proxy.sse());
        registerAgent(
          Agent.of('worker')
            .listensTo([request])
            .emits([progress])
            .logic(async ({ emit, signal }) => {
              emit(progress.make({ step: 1 }));
              await new Promise((resolve) => signal.addEventListener('abort', resolve));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(client);
      },
      { networkTracer: toM4trixTracer(tracer) },
    );
  }

  it('records the runs an agent begins as parts of one trace, with what they cost', async () => {
    const { tracer, structure } = setup();
    const research = AgentNetworkEvent.of('research', S.Struct({ depth: S.Number }));
    const report = AgentNetworkEvent.of('report', S.Struct({ text: S.String }));
    const agents = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('lead')
            .listensTo([request])
            .emits([research, response])
            .logic(async ({ run, reportUsage, emit }) => {
              const answers = [1, 1].map((depth) =>
                run(research.make({ depth }), { until: report }),
              );
              reportUsage({ inputTokens: 1, costUsd: 0.5 });
              const texts = (await Promise.all(answers)).map(({ text }) => text);
              emit(response.make({ response: texts.join() }));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(mainChannel);
        registerAgent(
          Agent.of('researcher')
            .listensTo([research])
            .emits([research, report])
            .logic(async ({ triggerEvent, run, reportUsage, emit }) => {
              const { depth } = triggerEvent.payload;
              reportUsage({ inputTokens: 10, costUsd: 1 });
              if (depth > 0) await run(research.make({ depth: depth - 1 }), { until: report });
              emit(report.make({ text: `level ${depth}` }));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(mainChannel);
      },
      { networkTracer: toM4trixTracer(tracer) },
    );
    const app = await agents.start();
    const answer = await app.run(request.make({ request: 'ping' }), {
      until: response,
      runId: 'run-1',
      contextId: 'conversation-1',
    });
    await app.stop();

    expect(answer).toEqual({ response: 'level 1,level 1' });
    expect(new Set(structure.traces.map(({ traceId }) => traceId))).toEqual(new Set(['run-1']));
    expect(structure.trace('run-1')).toMatchObject({
      sessionId: 'conversation-1',
      status: 'success',
      tokens: { input: 41, output: 0 },
      costUsd: 4.5,
    });
    const runs = (await structure.getTrace('run-1'))?.runs ?? [];
    const path = (runId: string | undefined): string[] => {
      const run = runs.find((candidate) => candidate.runId === runId);
      return run ? [...path(run.parentRunId), run.name] : [];
    };
    const branch = ['agent-network', 'lead', 'research', 'researcher'];
    expect(
      runs
        .filter(({ type }) => type === 'agent')
        .map(({ runId }) => path(runId).join(' > '))
        .sort(),
    ).toEqual(
      [
        branch.slice(0, 2),
        branch,
        branch,
        [...branch, 'research', 'researcher'],
        [...branch, 'research', 'researcher'],
      ].map((names) => names.join(' > ')),
    );
  });

  it('counts what the model calls of a loop agent used once, on their spans', async () => {
    const { tracer, structure } = setup();
    const usage = { model: 'gpt-x', inputTokens: 1000, outputTokens: 100, costUsd: 0.01 };
    const model = scriptedModel([
      { toolCalls: [{ toolCallId: 'c1', toolName: 'now', input: {} }], usage },
      { text: 'It is noon.', usage },
    ]);
    const now = Tool.of({ name: 'now', description: 'The time' }).define(() => '12:00');
    const support = LoopAgent.of('support', { model, tools: [now] });
    const app = await LoopAgent.network(support, {
      networkTracer: toM4trixTracer(tracer),
    }).start();
    const run = await app.start(UserMessage.make({ text: 'What time is it?' }));
    const { payload } = await run.outcome();
    await app.stop();

    const trace = structure.trace(run.runId);
    expect(trace).toMatchObject({ tokens: { input: 2000, output: 200 }, costUsd: 0.02 });
    expect(payload.usage).toMatchObject({ inputTokens: 2000, outputTokens: 200, costUsd: 0.02 });
    const runs = (await structure.getTrace(run.runId))?.runs ?? [];
    expect(runs.filter(({ type }) => type === 'llm').map(({ model }) => model)).toEqual([
      'gpt-x',
      'gpt-x',
    ]);
  });

  it('records a request whose client stopped reading as a cancelled trace', async () => {
    const { tracer, structure } = setup();
    const agents = workingNetwork(tracer);
    // Without a reconnect window, the run is cancelled as soon as its stream is dropped.
    const api = agents.expose(registerSSEStream({ triggerEvents: [request], reconnectWindow: 0 }));

    await api.createStream({ request: ping() }, async (stream) => {
      for await (const event of stream) return event;
      return undefined;
    });
    await expectEventually(() => expect(structure.traces.at(-1)?.status).toBe('cancelled'));

    const record = await structure.getTrace(structure.traces.at(-1)?.traceId ?? '');
    expect(record?.runs.map((run) => [run.type, run.status])).toEqual(
      expect.arrayContaining([
        ['chain', 'cancelled'],
        ['agent', 'cancelled'],
      ]),
    );
  });

  it('records a run stopped on request as a cancelled trace', async () => {
    const { tracer, structure } = setup();
    const api = workingNetwork(tracer).expose(registerSSEStream({ triggerEvents: [request] }));

    await api.createStream({ request: ping(), runId: 'run-1' }, async (stream) => {
      for await (const event of stream) {
        if (event.name === 'progress') expect(await api.cancel('run-1')).toBe(true);
      }
    });
    await expectEventually(() => expect(structure.traces.at(-1)?.status).toBe('cancelled'));

    const record = await structure.getTrace(structure.traces.at(-1)?.traceId ?? '');
    expect(record?.runs.map((run) => [run.type, run.name, run.status])).toEqual(
      expect.arrayContaining([
        ['chain', 'agent-network', 'cancelled'],
        ['agent', 'worker', 'cancelled'],
      ]),
    );
  });

  it('records a run that goes on in another process as one trace', async () => {
    const { traceStore, structure } = recordingTraceStore();
    const shared = createInMemoryNetworkStore({ durable: true });
    let isSilent = false;
    /** A process whose agent calls a model, and then answers once `work` is done. */
    const start = (store: AgentNetworkStore, work: () => Promise<void> | void) =>
      AgentNetwork.setup(
        ({ mainChannel, registerAgent, endsOn }) => {
          endsOn(response);
          registerAgent(
            Agent.of('answerer')
              .listensTo([request])
              .emits([response])
              .logic(async ({ emit, tracing }) => {
                await tracing.startRun('llm', 'answer').end(
                  new AIMessage({
                    content: 'pong',
                    usage_metadata: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
                  }),
                );
                await work();
                emit(response.make({ response: 'pong' }));
              }),
          )
            .subscribe(mainChannel)
            .publishTo(mainChannel);
        },
        {
          ...{ name: 'support', store, lease: 200, logger: { warn: () => {}, error: () => {} } },
          networkTracer: toM4trixTracer(Tracer.from(traceStore, { flushIntervalMs: 20 })),
        },
      ).start();

    const first = await start(
      answeredUntil(shared, () => isSilent),
      () => new Promise(() => {}),
    );
    const run = await first.start(request.make({ request: 'ping' }), { contextId: 'chat' });
    await expectEventually(() =>
      expect(structure.trace(run.runId)).toMatchObject({
        status: 'running',
        tokens: { input: 7, output: 1 },
      }),
    );
    isSilent = true;
    const second = await start(shared, () => {});

    await expectEventually(
      () => expect(structure.trace(run.runId)).toMatchObject({ status: 'success' }),
      10_000,
    );
    expect(structure.trace(run.runId)).toMatchObject({
      runCount: 5,
      tokens: { input: 14, output: 2 },
    });
    const { runs = [] } = (await structure.getTrace(run.runId)) ?? {};
    expect(runs.map(({ type, status }) => `${type} ${status}`).sort()).toEqual([
      ...['agent cancelled', 'agent success', 'chain success', 'llm success', 'llm success'],
    ]);
    isSilent = false;
    await Promise.all([first.stop(), second.stop()]);
  });

  /**
   * An app whose agent calls a model, then a tool, then the model again. In the first process the
   * `cutOff` call never ends by itself.
   */
  const startChat = (
    traceStore: TraceStore,
    store: AgentNetworkStore,
    cutOff?: 'model' | 'tool',
  ) => {
    const never = new Promise<never>(() => {});
    const lookUp = Tool.of({ name: 'look_up', description: 'Looks something up' })
      .input(S.Struct({}))
      .output(S.String)
      .define(({ signal }) =>
        cutOff !== 'tool'
          ? 'found'
          : new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason));
            }),
      );
    const model = scriptedModel(({ messages }) =>
      messages.at(-1)?.role === 'tool'
        ? { text: 'Here it is.', ...(cutOff === 'model' && { waitFor: never }) }
        : { toolCalls: [{ toolName: 'look_up' }] },
    );
    return AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(LoopAgent.of('assistant', { model, tools: [lookUp] }))
          .subscribe(mainChannel)
          .publishTo(mainChannel);
      },
      {
        ...{ name: 'support', store, logger: { warn: () => {}, error: () => {} } },
        networkTracer: toM4trixTracer(Tracer.from(traceStore, { flushIntervalMs: 20 })),
      },
    ).start();
  };
  const CUT_OFF = { model: 'llm', tool: 'tool' } as const;

  it.each([
    'model',
    'tool',
  ] as const)('has no error in the trace of a run that is stopped while its %s is at work', async (cutOff) => {
    const { traceStore, structure } = recordingTraceStore();
    const app = await startChat(traceStore, createInMemoryNetworkStore(), cutOff);
    const run = await app.start(UserMessage.make({ text: 'Hi' }), { contextId: 'chat' });
    const statuses = async () =>
      ((await structure.getTrace(run.runId))?.runs ?? []).map(
        ({ type, status }) => `${type} ${status}`,
      );
    await expectEventually(async () =>
      expect(await statuses()).toContain(`${CUT_OFF[cutOff]} running`),
    );
    await run.cancel();
    await app.stop();
    expect(structure.trace(run.runId)).toMatchObject({ status: 'cancelled' });
    expect(await statuses()).toContain(`${CUT_OFF[cutOff]} cancelled`);
  });

  it.each([
    'model',
    'tool',
  ] as const)('has no error in the trace of a run that moves to another server while its %s is at work', async (cutOff) => {
    const { traceStore, structure } = recordingTraceStore();
    const store = createInMemoryNetworkStore({ durable: true });
    const first = await startChat(traceStore, store, cutOff);
    const run = await first.start(UserMessage.make({ text: 'Hi' }), { contextId: 'chat' });
    const statuses = async () =>
      ((await structure.getTrace(run.runId))?.runs ?? []).map(
        ({ type, status }) => `${type} ${status}`,
      );
    await expectEventually(async () =>
      expect(await statuses()).toContain(`${CUT_OFF[cutOff]} running`),
    );
    const second = await startChat(traceStore, store);
    await first.stop();
    await expectEventually(
      () => expect(structure.trace(run.runId)).toMatchObject({ status: 'success' }),
      10_000,
    );
    expect(await statuses()).toContain(`${CUT_OFF[cutOff]} cancelled`);
    await second.stop();
  });

  it('keeps answering requests when the trace store is down', async () => {
    const { tracer, structure, payloads } = setup();
    structure.unavailable = true;
    payloads.unavailable = true;

    await expect(ask(tracer)).resolves.toMatchObject({ payload: { response: 'pong' } });
  });
});

/** `target` as a process has it that is cut off from it while `isSilent` says so. */
function answeredUntil<T extends object>(target: T, isSilent: () => boolean): T {
  return new Proxy(target, {
    get: (_, name) => {
      const member = Reflect.get(target, name);
      if (typeof member === 'object' && member !== null) return answeredUntil(member, isSilent);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) =>
        isSilent() ? new Promise(() => {}) : member.apply(target, args);
    },
  });
}

async function expectEventually(
  assertion: () => void | Promise<void>,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
