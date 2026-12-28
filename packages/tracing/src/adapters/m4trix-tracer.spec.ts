import { AIMessage } from '@langchain/core/messages';
import { Agent, AgentNetwork, AgentNetworkEvent, registerSSEStream } from '@m4trix/core';
import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  readAnnotationHistory,
  readLabels,
  TRACER_LABEL_AUTHOR,
  type TraceEvent,
  Tracer,
  type TracerOptions,
} from '../index.js';
import { recordingTraceStore } from '../testing/recording-stores.js';
import { toM4trixTracer } from './m4trix-tracer.js';

const trigger = (runId: string) => ({
  name: 'message',
  meta: { runId, contextId: 'ctx-1' },
  payload: { message: 'hello' },
});

function setup(options: TracerOptions = {}) {
  const store = recordingTraceStore();
  const tracer = Tracer.from(store.traceStore, { onError: () => {}, ...options });
  return { ...store, tracer };
}

describe('toM4trixTracer', () => {
  it('turns a network run into a trace with the context as its session', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer, { name: 'support-bot', projectId: 'support' });

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    expect(structure.trace('run-1')).toMatchObject({
      name: 'support-bot',
      sessionId: 'ctx-1',
      projectId: 'support',
      status: 'success',
    });
  });

  it('nests a run begun in another one under the invocation that began it', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer, { name: 'support-bot', labels: { source: 'prod' } });
    const parent = { runId: 'run-1', agentId: 'planner' };

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
    const scope = await network.onAgentInvokeStart({
      agentId: 'planner',
      trigger: trigger('run-1'),
    });
    await network.onRunStart({
      runId: 'run-2',
      contextId: 'ctx-2',
      parent: { ...parent, scope },
    });
    // Without a scope (e.g. the tracer failed on the invocation) it lands under the run itself.
    await network.onRunStart({ runId: 'run-3', contextId: 'ctx-3', parent });
    await network.onRunEnd({ runId: 'run-3', contextId: 'ctx-3' });
    await network.onRunEnd({ runId: 'run-2', contextId: 'ctx-2' }, new Error('gave up'));
    await network.onAgentInvokeEnd(scope);
    await network.onRunEnd({ runId: 'run-1', contextId: 'ctx-1' });

    expect(structure.run('run-2')).toMatchObject({
      traceId: 'run-1',
      parentRunId: scope.runId,
      type: 'chain',
      name: 'support-bot',
      metadata: { contextId: 'ctx-2' },
      status: 'error',
    });
    expect(structure.run('run-3')).toMatchObject({ traceId: 'run-1', parentRunId: 'run-1' });
    // The session, the project and the labels are those of the whole trace.
    expect(structure.run('run-2')?.annotation).toBeUndefined();
    expect(structure.trace('run-1')).toMatchObject({ sessionId: 'ctx-1', runCount: 4 });
  });

  it('nests agent invocations and their spans, reading usage from LLM span output', async () => {
    const { tracer, structure, payloads } = setup();
    const network = toM4trixTracer(tracer);

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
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
    const runUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      byModel: {},
    };

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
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

  it('records published events on the network run, unless turned off', async () => {
    for (const captureEvents of [true, false]) {
      const { tracer, structure, payloads } = setup();
      const network = toM4trixTracer(tracer, { captureEvents });

      await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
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

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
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

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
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

  it('still records errors passed with an explicit error status', async () => {
    const { tracer, structure } = setup();
    const network = toM4trixTracer(tracer);

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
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

    await network.onRunStart({ runId: 'run-1', contextId: 'ctx-1' });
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
    const branch = ['agent-network', 'lead', 'agent-network', 'researcher'];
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
        [...branch, 'agent-network', 'researcher'],
        [...branch, 'agent-network', 'researcher'],
      ].map((names) => names.join(' > ')),
    );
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

  it('keeps answering requests when the trace store is down', async () => {
    const { tracer, structure, payloads } = setup();
    structure.unavailable = true;
    payloads.unavailable = true;

    await expect(ask(tracer)).resolves.toMatchObject({ payload: { response: 'pong' } });
  });
});

async function expectEventually(assertion: () => void, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
