import type { EventMeta } from '../agent-network/agent-network-event.js';
import type { Envelope } from '../agent-network/event-plane.js';
import { consoleNetworkLogger, type NetworkLogger } from '../logger.js';
import type { RunUsage, UsageReport } from '../usage.js';

export type TraceRunType = 'chain' | 'llm' | 'tool' | 'agent';

export type RunSpan = {
  runId: string;
  /**
   * `options` as for `onAgentInvokeEnd`: the runtime says `cancelled` for a call that fails because
   * its run is over here (somebody stopped it, or another process goes on with it).
   */
  end(output?: unknown, error?: Error, options?: NetworkTraceEndOptions): Promise<void>;
};

export type RunTraceScope = {
  runId: string;
  contextId: string;
  startRun(type: TraceRunType, name: string, input?: unknown): RunSpan;
  flush(): Promise<void>;
};

/**
 * How a traced run or agent invocation ended. `cancelled` is a client abort or a stream nobody
 * reads (or an invocation aborted because of one): not a failure, but not a success either.
 */
export type NetworkTraceStatus = 'ok' | 'error' | 'cancelled';

/**
 * Passed to `onRunEnd` and `onAgentInvokeEnd`, and to the `end` of a span that was cut off. Tracers
 * written before it existed can ignore it. For `cancelled`, `error` is still set (such as a
 * `RunCancelledError` or an `AgentAbortedError`) so such tracers keep flagging cancelled runs instead
 * of reporting success; tracers that read `status` should check it first.
 */
export type NetworkTraceEndOptions = {
  status: NetworkTraceStatus;
  /**
   * `onRunEnd` only: the run is not over, another process has it now, whose tracer is told how it
   * ends. For this one it is `cancelled`.
   */
  goesOnElsewhere?: true;
};

/** The call of a tool that reported usage or began a run. */
export type TracedToolCall = {
  name: string;
  toolCallId: string;
  /** The span that `startRun` of the invocation's trace scope returned for the call. */
  span?: RunSpan;
};

/** Passed to `onUsage` for every `reportUsage()` call of an agent or tool. */
export type NetworkUsageEvent = {
  runId: string;
  contextId: string;
  /** The agent whose invocation reported it (directly or through a tool). */
  agentId: string;
  /** Set when a tool reported it. */
  tool?: TracedToolCall;
  /** The report, without fields that were invalid. */
  usage: UsageReport;
  /** The run's usage so far, this report and those of the runs begun in it included. */
  runUsage: RunUsage;
  /** The trace scope `onAgentInvokeStart` returned for the reporting invocation. */
  scope?: RunTraceScope;
};

/** Passed to `onRunStart`. */
export type NetworkRunStart = {
  runId: string;
  contextId: string;
  /** The name of the event that the run begins with. */
  event: string;
  /** Whose run it is: the `id` of its principal. An anonymous run has none. */
  principalId?: string;
  /**
   * The run goes on here: the process that had it is gone, or has handed it over. That one may have
   * recorded a part of its trace already, under the same `runId`.
   */
  resumed?: true;
  /** Set for a run begun in another one (`ctx.run`, `ctx.start`): record it as a part of that. */
  parent?: {
    /** The run it was begun in. */
    runId: string;
    /** The agent that began it, itself or with one of its tools. */
    agentId: string;
    /** Set when a tool of the agent began it: the run is a part of this call. */
    tool?: TracedToolCall;
    /**
     * The trace scope `onAgentInvokeStart` returned for the invocation that began it. For a run that
     * is `resumed` it only has the ids of the run: that invocation was in another process.
     */
    scope?: RunTraceScope;
  };
  /**
   * Set for a detached run (`ctx.start(event, { detached: true })`), instead of `parent`: it has a
   * trace of its own, and may go on for long after the one it was begun in. Link the two.
   */
  detachedFrom?: {
    /** The run it was begun in, and its conversation. */
    runId: string;
    contextId: string;
    /** The agent that began it, itself or with one of its tools. */
    agentId: string;
    /** Set when a tool of the agent began it. */
    tool?: { name: string; toolCallId: string };
  };
};

/**
 * Is told what happens in a network, which waits for each hook but `onUsage`. One that fails is
 * logged and does no harm. One that takes longer than 5 seconds is logged as well, and nothing waits
 * for a hook until it has answered.
 */
export type NetworkTracer = {
  onRunStart(run: NetworkRunStart): Promise<void>;
  onRunEnd(
    meta: { runId: string; contextId: string },
    error?: Error,
    options?: NetworkTraceEndOptions,
  ): Promise<void>;
  /**
   * An event was published: once per channel it went to. A fold checkpoint
   * (`m4trix:fold.checkpoint:*`) goes to no channel: it is reported once, with `channel` `''`.
   */
  onEventPublish(event: {
    channel: string;
    name: string;
    meta: EventMeta;
    payload: unknown;
  }): Promise<void>;
  onAgentInvokeStart(ctx: {
    agentId: string;
    channel?: string;
    trigger: Envelope;
  }): Promise<RunTraceScope>;
  onAgentInvokeEnd(
    scope: RunTraceScope,
    error?: Error,
    options?: NetworkTraceEndOptions,
  ): Promise<void>;
  /** Usage an agent or tool reported with `reportUsage()`. Optional. */
  onUsage?(event: NetworkUsageEvent): Promise<void>;
  flush(): Promise<void>;
};

/** The status of an end hook call, for tracers that may be called without `options`. */
export function traceEndStatus(
  error?: Error,
  options?: NetworkTraceEndOptions,
): NetworkTraceStatus {
  return options?.status ?? (error ? 'error' : 'ok');
}

function payloadForLog(payload: unknown, maxLen = 120): string {
  try {
    const s = JSON.stringify(payload);
    return s.length > maxLen ? `${s.slice(0, maxLen)}...` : s;
  } catch {
    return String(payload);
  }
}

export function noopRunTraceScope(meta?: { runId?: string; contextId?: string }): RunTraceScope {
  const runId = meta?.runId ?? crypto.randomUUID();
  const contextId = meta?.contextId ?? crypto.randomUUID();
  return {
    runId,
    contextId,
    startRun: () => ({
      runId: crypto.randomUUID(),
      end: async () => {},
    }),
    flush: async () => {},
  };
}

export const noopNetworkTracer: NetworkTracer = {
  onRunStart: async () => {},
  onRunEnd: async () => {},
  onEventPublish: async () => {},
  onAgentInvokeStart: async ({ trigger }) => noopRunTraceScope(trigger.meta),
  onAgentInvokeEnd: async () => {},
  flush: async () => {},
};

export const consoleNetworkTracer: NetworkTracer = {
  onRunStart: async ({ runId, contextId, event, parent, detachedFrom, resumed }) => {
    // eslint-disable-next-line no-console
    console.log(
      `[trace] run.start runId=${runId} contextId=${contextId} event=${event}` +
        (parent ? ` parentRunId=${parent.runId} agentId=${parent.agentId}` : '') +
        (detachedFrom
          ? ` detachedFrom=${detachedFrom.runId} agentId=${detachedFrom.agentId}`
          : '') +
        ((parent ?? detachedFrom)?.tool ? ` tool=${(parent ?? detachedFrom)?.tool?.name}` : '') +
        (resumed ? ' resumed=true' : ''),
    );
  },
  onRunEnd: async ({ runId, contextId }, error, options) => {
    // eslint-disable-next-line no-console
    console.log(
      `[trace] run.end runId=${runId} contextId=${contextId} status=${traceEndStatus(error, options)}` +
        (options?.goesOnElsewhere ? ' goesOnElsewhere=true' : ''),
      error ? error.message : '',
    );
  },
  onEventPublish: async ({ channel, name, meta, payload }) => {
    // eslint-disable-next-line no-console
    console.log(
      `[trace] event.publish channel=${channel} name=${name} runId=${meta.runId}`,
      payloadForLog(payload),
    );
  },
  onAgentInvokeStart: async ({ agentId, channel, trigger }) => {
    // eslint-disable-next-line no-console
    console.log(
      `[trace] agent.invoke.start agentId=${agentId} channel=${channel ?? '-'} event=${trigger.name}`,
    );
    return noopRunTraceScope(trigger.meta);
  },
  onAgentInvokeEnd: async (scope, error, options) => {
    // eslint-disable-next-line no-console
    console.log(
      `[trace] agent.invoke.end runId=${scope.runId} status=${traceEndStatus(error, options)}`,
      error ? error.message : '',
    );
  },
  onUsage: async ({ runId, agentId, tool, usage }) => {
    // eslint-disable-next-line no-console
    console.log(
      `[trace] usage runId=${runId} agentId=${agentId}${tool ? ` tool=${tool.name}` : ''}`,
      payloadForLog(usage),
    );
  },
  flush: async () => {},
};

const GUARDED = Symbol.for('m4trix/GuardedNetworkTracer');
/** The scope each guarded scope wraps, so the tracer gets its own scope back at invoke end. */
const originalScopes = new WeakMap<RunTraceScope, RunTraceScope>();
/** The span each guarded span wraps. Those the tracer never made are not in here. */
const originalSpans = new WeakMap<RunSpan, RunSpan>();
/** The signal of the invocation that a guarded scope is for. */
const signals = new WeakMap<RunTraceScope, AbortSignal>();
/** `scope`, for an invocation with `signal`: what fails in it after that aborts was cut off. */
export function traceUntil(scope: RunTraceScope, signal: AbortSignal): RunTraceScope {
  signals.set(scope, signal);
  return scope;
}
/**
 * Stand-in scopes handed out when `onAgentInvokeStart` failed or took too long, which the tracer
 * never saw. For one that took too long: the scope it makes in the end.
 */
const fallbackScopes = new WeakMap<RunTraceScope, Promise<RunTraceScope> | undefined>();

/** Receives failures of a guarded tracer's hooks. */
export type NetworkTracerErrorHandler = (error: unknown, hook: string) => void;

/** Reports tracer hook failures as warnings to `logger`. */
export function tracerFailureLogger(
  logger: Pick<NetworkLogger, 'warn'>,
): NetworkTracerErrorHandler {
  return (error, hook) => {
    logger.warn(`[m4trix] network tracer ${hook} failed; continuing without it:`, error);
  };
}

const warnTracerFailure = tracerFailureLogger(consoleNetworkLogger);

/** How long the network waits for a hook, in milliseconds. */
const HOOK_TIMEOUT = 5_000;

/**
 * Wraps a tracer so none of its hooks can fail the network, or hold it up: errors (thrown or
 * rejected) are reported to `onError` and the network carries on as if tracing were off for that
 * call. So it does when a hook does not answer in time, and waits for none until that one has.
 * Wrapping an already guarded tracer returns it unchanged.
 */
export function guardNetworkTracer(
  tracer: NetworkTracer,
  onError: NetworkTracerErrorHandler = warnTracerFailure,
): NetworkTracer {
  if ((tracer as { [GUARDED]?: true })[GUARDED] || tracer === noopNetworkTracer) return tracer;

  const report = (error: unknown, hook: string): void => {
    try {
      onError(error, hook);
    } catch {
      // A failing error handler must not fail the network either.
    }
  };
  const answerOf = async <T>(hook: string, call: () => Promise<T>, fallback: () => T) => {
    try {
      return await call();
    } catch (error) {
      report(error, hook);
      return fallback();
    }
  };
  /** Hooks that took too long and have not answered yet. */
  let late = 0;
  /** What `answer` gives, which never rejects, or `instead` when it takes too long. */
  const inTime = <T>(hook: string, answer: Promise<T>, instead: () => T): Promise<T> =>
    new Promise((resolve) => {
      if (late > 0) return resolve(instead());
      const timer = setTimeout(() => {
        if (late++ === 0) {
          const wait = `It did not answer within ${HOOK_TIMEOUT / 1_000} seconds`;
          report(new Error(`${wait}. Nothing waits for the tracer until it does`), hook);
        }
        void answer.then(() => late--);
        resolve(instead());
      }, HOOK_TIMEOUT);
      void answer.then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  const attempt = <T>(hook: string, call: () => Promise<T>, fallback: () => T): Promise<T> =>
    inTime(hook, answerOf(hook, call, fallback), fallback);
  const nothing = (): void => undefined;

  // Inherit from the tracer's scope rather than copying it, so getters and extra members keep
  // working; only the two methods are overridden.
  const guardScope = (scope: RunTraceScope): RunTraceScope => {
    const startRun: RunTraceScope['startRun'] = (type, name, input) => {
      try {
        const span = scope.startRun(type, name, input);
        const guardedSpan: RunSpan = {
          runId: span.runId,
          end: (output, error, options) => {
            const isCutOff = error && signals.get(guardedScope)?.aborted;
            const how = options ?? (isCutOff ? { status: 'cancelled' as const } : undefined);
            return attempt('span.end', () => span.end(output, error, how), nothing);
          },
        };
        originalSpans.set(guardedSpan, span);
        return guardedSpan;
      } catch (error) {
        report(error, 'scope.startRun');
        return { runId: crypto.randomUUID(), end: async () => {} };
      }
    };
    const flush = () => attempt('scope.flush', () => scope.flush(), nothing);
    const guardedScope = Object.create(scope, {
      startRun: { value: startRun, enumerable: true },
      flush: { value: flush, enumerable: true },
    }) as RunTraceScope;
    originalScopes.set(guardedScope, scope);
    return guardedScope;
  };
  const fallbackScope = (
    ctx: Parameters<NetworkTracer['onAgentInvokeStart']>[0],
    late?: Promise<RunTraceScope>,
  ) => {
    const scope = noopRunTraceScope({ contextId: ctx.trigger.meta.contextId });
    fallbackScopes.set(scope, late);
    return scope;
  };

  /** The tracer's own scope behind a guarded one; it never saw a fallback scope. */
  const ownScope = (scope: RunTraceScope | undefined): RunTraceScope | undefined =>
    scope && !fallbackScopes.has(scope) ? (originalScopes.get(scope) ?? scope) : undefined;

  /** `tool` with the tracer's own span, if it made one for the call. */
  const ownCall = ({ span, ...call }: TracedToolCall): TracedToolCall => {
    const original = span && originalSpans.get(span);
    return { ...call, ...(original && { span: original }) };
  };

  const guarded: NetworkTracer & { [GUARDED]: true } = {
    [GUARDED]: true,
    onRunStart: (run) => {
      let start = run;
      if (run.parent) {
        const { scope, tool, ...parent } = run.parent;
        const original = ownScope(scope);
        start = {
          ...run,
          parent: {
            ...parent,
            ...(tool && { tool: ownCall(tool) }),
            ...(original && { scope: original }),
          },
        };
      }
      return attempt('onRunStart', () => tracer.onRunStart(start), nothing);
    },
    onRunEnd: (meta, error, options) =>
      attempt('onRunEnd', () => tracer.onRunEnd(meta, error, options), nothing),
    onEventPublish: (event) =>
      attempt('onEventPublish', () => tracer.onEventPublish(event), nothing),
    onAgentInvokeStart: (ctx) => {
      const hook = 'onAgentInvokeStart';
      const start = async () => guardScope(await tracer.onAgentInvokeStart(ctx));
      const answer = answerOf(hook, start, () => fallbackScope(ctx));
      return inTime(hook, answer, () => fallbackScope(ctx, answer));
    },
    onAgentInvokeEnd: async (scope, error, options) => {
      if (fallbackScopes.has(scope)) {
        // One that the tracer never started is not ended: that would end some other run.
        const begun = fallbackScopes.get(scope);
        void begun?.then((own) => guarded.onAgentInvokeEnd(own, error, options));
        return;
      }
      const original = originalScopes.get(scope) ?? scope;
      await attempt(
        'onAgentInvokeEnd',
        () => tracer.onAgentInvokeEnd(original, error, options),
        nothing,
      );
    },
    onUsage: async ({ scope, tool, ...event }) => {
      if (!tracer.onUsage) return;
      const original = ownScope(scope);
      const report: NetworkUsageEvent = {
        ...event,
        ...(tool && { tool: ownCall(tool) }),
        ...(original && { scope: original }),
      };
      await attempt('onUsage', () => tracer.onUsage?.(report) ?? Promise.resolve(), nothing);
    },
    flush: () => attempt('flush', () => tracer.flush(), nothing),
  };
  return guarded;
}
