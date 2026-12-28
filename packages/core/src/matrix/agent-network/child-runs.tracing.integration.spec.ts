import { Schema as S } from 'effect';
import { expect, expectTypeOf, test } from 'vitest';
import { Agent } from '../agent.js';
import { Tool } from '../tool.js';
import {
  type NetworkRunStart,
  type NetworkTracer,
  type NetworkUsageEvent,
  noopNetworkTracer,
  noopRunTraceScope,
  type RunSpan,
  type RunTraceScope,
} from '../tracing/network-tracer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({}));
const Research = AgentNetworkEvent.of('research', S.Struct({ topic: S.String }));
const Report = AgentNetworkEvent.of('report', S.Struct({ topic: S.String }));

/** Keeps what it was told of runs and usage, and the spans it made, by what the tool was given. */
function recordingTracer() {
  const starts: NetworkRunStart[] = [];
  const reports: NetworkUsageEvent[] = [];
  const spans = new Map<string, RunSpan>();
  const scopes = new Map<string, RunTraceScope>();
  const tracer: NetworkTracer = {
    ...noopNetworkTracer,
    onRunStart: async (run) => void starts.push(run),
    onUsage: async (event) => void reports.push(event),
    onAgentInvokeStart: async ({ agentId, trigger }) => {
      const scope: RunTraceScope = {
        ...noopRunTraceScope(trigger.meta),
        startRun: (_type, _name, input) => {
          const { topic } = input as { topic: string };
          if (topic === 'untraced') throw new Error('no room for a span');
          const span = { runId: `span of ${topic}`, end: async () => {} };
          spans.set(topic, span);
          return span;
        },
      };
      scopes.set(agentId, scope);
      return scope;
    },
  };
  return { tracer, starts, reports, spans, scopes };
}

test('a tracer is told with which event a run begins, and which call of a tool began it', async () => {
  const { tracer, starts, reports, spans, scopes } = recordingTracer();
  const research = Tool.of({ name: 'research', description: 'Researches a topic' })
    .input(S.Struct({ topic: S.String }))
    .output(S.String)
    .emits([Research])
    .define(async ({ input, run, start, reportUsage }) => {
      reportUsage({ inputTokens: 1, model: input.topic });
      if (input.topic === 'started') return (await start(Research.make(input))).runId;
      return (await run(Research.make(input), { until: Report })).topic;
    });
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('lead')
          .listensTo([Go])
          .emits([Research, Done])
          .tools(research)
          .logic(async ({ tools, run, emit }) => {
            const [tool] = tools.toTools();
            await Promise.all(
              ['bees', 'ants', 'started', 'untraced'].map((topic) =>
                tool?.execute({ topic }, { toolCallId: `call for ${topic}` }),
              ),
            );
            await run(Research.make({ topic: 'by the agent' }), { until: Report });
            emit(Done.make({}));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
      registerAgent(
        Agent.of('researcher')
          .listensTo([Research])
          .emits([Report])
          .logic(async ({ triggerEvent, reportUsage, emit }) => {
            reportUsage({ inputTokens: 1, model: 'its own' });
            emit(Report.make(triggerEvent.payload));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    },
    { networkTracer: tracer, logger: { warn: () => {}, error: () => {} } },
  );
  const app = await network.start();
  await app.run(Go.make({}), { until: Done, runId: 'top', contextId: 'chat' });
  await app.stop();

  expect(starts[0]).toEqual({ runId: 'top', contextId: 'chat', event: 'go' });
  const callFor = (topic: string) => ({
    name: 'research',
    toolCallId: `call for ${topic}`,
    ...(spans.has(topic) && { span: spans.get(topic) }),
  });
  const scope = scopes.get('lead');
  const parent = { runId: 'top', agentId: 'lead', scope };
  const children = starts.slice(1).map(({ event, parent }) => ({ event, parent }));
  expect(children).toHaveLength(5);
  expect(children).toEqual(
    expect.arrayContaining([
      { event: 'research', parent: { ...parent, tool: callFor('bees') } },
      { event: 'research', parent: { ...parent, tool: callFor('ants') } },
      { event: 'research', parent: { ...parent, tool: callFor('started') } },
      // The tracer made no span for this one: it is not given another.
      { event: 'research', parent: { ...parent, tool: callFor('untraced') } },
      { event: 'research', parent },
    ]),
  );
  // What the tracer gets back are the objects it made.
  const ofBees = starts.find(({ parent }) => parent?.tool?.toolCallId === 'call for bees');
  expect(ofBees?.parent?.tool?.span).toBe(spans.get('bees'));
  expect(ofBees?.parent?.scope).toBe(scope);

  const toolReports = reports.filter(({ tool }) => tool);
  expect(new Map(toolReports.map(({ usage, tool }) => [usage.model, tool]))).toEqual(
    new Map(['bees', 'ants', 'started', 'untraced'].map((topic) => [topic, callFor(topic)])),
  );
  expect(toolReports.find(({ usage }) => usage.model === 'bees')?.tool?.span).toBe(
    spans.get('bees'),
  );
});

test('the types of what a tracer is told', () => {
  expectTypeOf<NetworkRunStart['event']>().toEqualTypeOf<string>();
  type Parent = NonNullable<NetworkRunStart['parent']>;
  expectTypeOf<NonNullable<Parent['tool']>>().toEqualTypeOf<{
    name: string;
    toolCallId: string;
    span?: RunSpan;
  }>();
  expectTypeOf<NetworkUsageEvent['tool']>().toEqualTypeOf<Parent['tool']>();
});
