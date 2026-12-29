import type {
  NetworkTraceEndOptions,
  NetworkTracer,
  NetworkUsageEvent,
  RunSpan,
  RunTraceScope,
  UsageReport,
} from '@m4trix/core';
import { type LlmCallDetails, readLlmOutput } from '../llm-output.js';
import type { EndRunInput, RunHandle } from '../recorder.js';
import type { Tracer } from '../tracer.js';
import type { LabelValue, TraceLabels, TraceTokens } from '../types.js';

export type M4trixTracerOptions = {
  /** Name of each network run's root run. Defaults to `agent-network`. */
  name?: string;
  projectId?: string;
  /** Record published events on the network run. Defaults to `true`. */
  captureEvents?: boolean;
  /**
   * Record whose run it is: the `id` of its principal becomes the `userId` of the trace, by which
   * `listTraces` can filter. An OpenTelemetry collector gets it as `user.id`. Defaults to `false`.
   */
  captureUser?: boolean;
  /** Record-time labels applied to each network run's root trace. */
  labels?: TraceLabels | Record<string, LabelValue | null | undefined>;
};

/** The model calls an invocation has a span for, while they go on. */
type OpenCalls = {
  count: number;
  /** Usage reported meanwhile, until the span takes it that it belongs to. */
  readonly reports: NetworkUsageEvent[];
};

/**
 * Adapts a {@link Tracer} to core's `NetworkTracer`. A network run becomes a trace whose session is
 * the run's context id; agent invocations nest under it, and published events are recorded on it.
 * A run begun in another one (`ctx.run`, `ctx.start`) has the name of the event it begins with, and
 * nests under the invocation that began it, or under the tool call that did. So one trace shows all
 * of them and what they cost together.
 *
 * Usage an agent reports before it ends the `llm` span of the call is recorded on that span. All
 * other usage is a finished `llm` run of its own, that of a tool under its call.
 */
export function toM4trixTracer(tracer: Tracer, options: M4trixTracerOptions = {}): NetworkTracer {
  const captureEvents = options.captureEvents ?? true;
  const openCalls = new WeakMap<RunTraceScope, OpenCalls>();

  /** Records what no span took. */
  const recordReports = async ({ reports }: OpenCalls): Promise<void> => {
    await Promise.all(reports.splice(0).map((report) => recordUsage(tracer, report)));
  };

  /** Adds an `llm` span to those `open` in its invocation: it takes the usage that is its own. */
  const trackCall = (span: RunHandle, open: OpenCalls): RunSpan => {
    open.count++;
    let isOpen = true;
    return {
      runId: span.runId,
      end: async (output, error, endOptions) => {
        if (!isOpen) return;
        isOpen = false;
        // LLM spans usually end with the model's message, which carries usage and the model.
        const details = readLlmOutput(output);
        const own = open.reports.findIndex(({ usage }) => isUsageOf(usage, details));
        const [report] = own < 0 ? [] : open.reports.splice(own, 1);
        open.count--;
        await Promise.all([
          span.end({
            output,
            ...endResult(error, endOptions),
            ...(report ? withUsage(report.usage, details) : details),
          }),
          // No call is left that it could be the usage of.
          ...(open.count === 0 ? [recordReports(open)] : []),
        ]);
      },
    };
  };

  return {
    onRunStart: async ({ runId, contextId, principalId, event, parent, detachedFrom, resumed }) => {
      if (parent) {
        // Session, user, project and labels are the trace's, which its first run has set.
        const parentRunId = placeOf(parent);
        const metadata = { contextId };
        tracer.startRun({ runId, type: 'chain', name: event, parentRunId, metadata, resumed });
        return;
      }
      tracer.startRun({
        runId,
        type: 'chain',
        name: options.name ?? 'agent-network',
        sessionId: contextId,
        ...(options.captureUser && principalId !== undefined ? { userId: principalId } : {}),
        resumed,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.labels ? { labels: options.labels } : {}),
        // It goes on after the trace of the run it was begun in, so the two are linked by ids only.
        ...(detachedFrom
          ? {
              metadata: {
                event,
                detachedFromRunId: detachedFrom.runId,
                detachedFromContextId: detachedFrom.contextId,
                agentId: detachedFrom.agentId,
                ...(detachedFrom.tool
                  ? { tool: detachedFrom.tool.name, toolCallId: detachedFrom.tool.toolCallId }
                  : {}),
              },
            }
          : {}),
      });
    },
    onRunEnd: async ({ runId }, error, endOptions) => {
      await tracer.endRun(runId, endResult(error, endOptions));
      await tracer.flush();
    },
    onEventPublish: async ({ channel, name, meta, payload }) => {
      if (captureEvents) tracer.addEvent(meta.runId, name, { channel, payload });
    },
    onAgentInvokeStart: async ({ agentId, channel, trigger }) => {
      const agentRun = tracer.startRun({
        type: 'agent',
        name: agentId,
        parentRunId: trigger.meta.runId,
        input: { event: trigger.name, payload: trigger.payload },
        metadata: { agentId, event: trigger.name, ...(channel ? { channel } : {}) },
      });

      const scope: RunTraceScope = {
        runId: agentRun.runId,
        contextId: trigger.meta.contextId,
        startRun: (type, name, input) => {
          const span = tracer.startRun({ type, name, input, parentRunId: agentRun.runId });
          return type === 'llm' ? trackCall(span, calls) : spanOf(span);
        },
        flush: () => tracer.flush(),
      };
      const calls: OpenCalls = { count: 0, reports: [] };
      openCalls.set(scope, calls);
      return scope;
    },
    onAgentInvokeEnd: async (scope, error, endOptions) => {
      const calls = openCalls.get(scope);
      if (calls) await recordReports(calls);
      await tracer.endRun(scope.runId, endResult(error, endOptions));
      await tracer.flush();
    },
    onUsage: async (event) => {
      const calls = event.scope && openCalls.get(event.scope);
      if (calls && calls.count > 0 && !event.tool) calls.reports.push(event);
      else await recordUsage(tracer, event);
    },
    flush: () => tracer.flush(),
  };
}

/** Where in the trace something belongs: to the call of a tool, the invocation or the network run. */
const placeOf = ({
  runId,
  tool,
  scope,
}: Pick<NetworkUsageEvent, 'runId' | 'tool' | 'scope'>): string =>
  tool?.span?.runId ?? scope?.runId ?? runId;

/**
 * Records a `reportUsage()` call as a finished `llm` run, so its tokens and cost count toward the
 * trace's totals.
 */
async function recordUsage(tracer: Tracer, event: NetworkUsageEvent): Promise<void> {
  const { usage, tool } = event;
  const run = tracer.startRun({
    type: 'llm',
    name: tool?.name ?? usage.model ?? 'usage',
    parentRunId: placeOf(event),
    ...(usage.model ? { model: usage.model } : {}),
    metadata: {
      source: 'reportUsage',
      agentId: event.agentId,
      ...(tool ? { tool: tool.name, toolCallId: tool.toolCallId } : {}),
    },
  });
  await run.end(withUsage(usage));
}

/** `details` of a call, completed with the usage reported for it. */
function withUsage(usage: UsageReport, details: LlmCallDetails = {}): EndRunInput {
  const tokens = usageTokens(usage);
  return {
    ...details,
    ...(tokens ? { tokens: { ...details.tokens, ...tokens } } : {}),
    ...(usage.model ? { model: usage.model } : {}),
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
  };
}

/** Whether `usage` can be that of a call with `details`: its output may say that it used other numbers. */
function isUsageOf(usage: UsageReport, { tokens }: LlmCallDetails): boolean {
  const reported = usageTokens(usage);
  if (!tokens || !reported) return true;
  return tokens.input === reported.input && tokens.output === reported.output;
}

function usageTokens(usage: UsageReport): TraceTokens | undefined {
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return undefined;
  return {
    input: usage.inputTokens ?? 0,
    output: usage.outputTokens ?? 0,
    ...(usage.cacheReadTokens !== undefined ? { cached: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheCreation: usage.cacheWriteTokens } : {}),
  };
}

/** What is cancelled is recorded as cancelled even though core passes an error for older tracers. */
function endResult(error: Error | undefined, options?: NetworkTraceEndOptions): EndRunInput {
  if (options?.goesOnElsewhere) return { goesOnElsewhere: true };
  if (options?.status === 'cancelled') return { cancelled: true };
  return error ? { error } : {};
}

const spanOf = (span: RunHandle): RunSpan => ({
  runId: span.runId,
  end: (output, error, options) => span.end({ output, ...endResult(error, options) }),
});
