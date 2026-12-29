import { Agent, AgentNetwork, AgentNetworkEvent, S } from '@m4trix/core';

/** Your logger. */
declare const log: {
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
};
/** Your metrics library, e.g. a meter of OpenTelemetry. */
declare const meter: {
  createCounter(
    name: string,
    options: { unit: string },
  ): { add(value: number, attributes: object): void };
  createHistogram(
    name: string,
    options: { unit: string },
  ): { record(value: number, attributes: object): void };
};

const Question = AgentNetworkEvent.of('question', S.Struct({ text: S.String }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const setup: Parameters<typeof AgentNetwork.setup>[0] = () => {};

// #region logger
export const logged = AgentNetwork.setup(setup, {
  logger: {
    warn: (message, data) => log.warn({ data }, message),
    error: (message, data, about) => log.error({ err: data, ...about }, message),
  },
});
// #endregion logger

// #region metrics
const instruments = new Map<string, (value: number, attributes: object) => void>();

export const measured = AgentNetwork.setup(setup, {
  onMetric: ({ name, kind, unit, value, attributes }) => {
    let record = instruments.get(name);
    if (!record) {
      if (kind === 'counter') {
        const counter = meter.createCounter(name, { unit });
        record = (by, labels) => counter.add(by, labels);
      } else {
        const histogram = meter.createHistogram(name, { unit });
        record = (by, labels) => histogram.record(by, labels);
      }
      instruments.set(name, record);
    }
    record(value, attributes);
  },
});
// #endregion metrics

// #region tracer
import {
  FsPayloadStoreAdapter,
  FsStructureStoreAdapter,
  toM4trixTracer,
  Tracer,
  TraceStore,
} from '@m4trix/tracing';

const path = './tmp/traces';
const tracer = Tracer.from(
  TraceStore.of({
    structureStoreAdapter: new FsStructureStoreAdapter({ path }),
    payloadStoreAdapter: new FsPayloadStoreAdapter({ path }),
  }),
);

export const traced = AgentNetwork.setup(setup, {
  networkTracer: toM4trixTracer(tracer),
});
// #endregion tracer

// #region otlp
import { OtlpHttpExporter, withOtlpExport } from '@m4trix/tracing/otel';

export const traces = withOtlpExport(
  new FsStructureStoreAdapter({ path }),
  new OtlpHttpExporter({
    url: 'https://collector.example.com/v1/traces',
    headers: { authorization: `Bearer ${process.env.OTLP_TOKEN}` },
    serviceName: 'support',
  }),
);
// #endregion otlp

/** Your model, e.g. `aiSdkModel(…)`. */
declare const model: ChatModel;

// #region span
import { type ChatModel, completeModel } from '@m4trix/core';

export const assistant = Agent.of('assistant')
  .listensTo([Question])
  .emits([Answer])
  .logic(async ({ triggerEvent, emit, tracing, reportUsage, signal }) => {
    const request = {
      messages: [{ role: 'user' as const, content: triggerEvent.payload.text }],
    };
    const span = tracing.startRun('llm', model.id, request);
    try {
      const { text, message, usage } = await completeModel(model, request, { signal });
      reportUsage(usage); // before the span ends, so that the span has it
      emit(Answer.make({ text }));
      await span.end({ message });
    } catch (error) {
      await span.end(undefined, error as Error);
      throw error;
    }
  });
// #endregion span

// #region log-agent
/** Without `listensTo` an agent gets every event of its channels, whichever type it has. */
export const auditLog = Agent.of('audit-log').logic(({ triggerEvent }) => {
  const { name, meta } = triggerEvent;
  console.log(name, { run: meta.runId, by: meta.agentId ?? 'outside', depth: meta.depth });
});
// #endregion log-agent
