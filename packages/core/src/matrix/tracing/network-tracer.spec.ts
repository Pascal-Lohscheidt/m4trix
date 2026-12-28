import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  consoleNetworkTracer,
  guardNetworkTracer,
  type NetworkRunStart,
  type NetworkTraceEndOptions,
  type NetworkTracer,
  type NetworkTraceStatus,
  noopNetworkTracer,
  noopRunTraceScope,
  type RunTraceScope,
} from './network-tracer.js';

const trigger = {
  name: 'message',
  meta: { runId: 'run-1', contextId: 'ctx-1' },
  payload: { text: 'hi' },
};
const start: NetworkRunStart = { ...trigger.meta, event: trigger.name };

describe('noopNetworkTracer', () => {
  it('returns a usable RunTraceScope from onAgentInvokeStart', async () => {
    const scope = await noopNetworkTracer.onAgentInvokeStart({
      agentId: 'agent-1',
      trigger: {
        name: 'message',
        meta: { runId: 'run-1', contextId: 'ctx-1' },
        payload: { text: 'hi' },
      },
    });

    expect(scope.runId).toBe('run-1');
    expect(scope.contextId).toBe('ctx-1');

    const child = scope.startRun('llm', 'gpt-4o', { prompt: 'hi' });
    await child.end({ text: 'hello' });
    await scope.flush();
  });

  it('noopRunTraceScope provides defaults', () => {
    const scope = noopRunTraceScope();
    expect(scope.runId).toBeTruthy();
    expect(scope.contextId).toBeTruthy();
  });
});

describe('guardNetworkTracer', () => {
  const failing = (mode: 'throw' | 'reject'): NetworkTracer => {
    const fail = (): never => {
      throw new Error(`${mode} failure`);
    };
    const hook = mode === 'throw' ? fail : async () => fail();
    return {
      onRunStart: hook,
      onRunEnd: hook,
      onEventPublish: hook,
      onAgentInvokeStart: hook,
      onAgentInvokeEnd: hook,
      flush: hook,
    };
  };

  it.each([
    'throw',
    'reject',
  ] as const)('resolves every hook and reports the failure when the tracer fails (%s)', async (mode) => {
    const onError = vi.fn();
    const guarded = guardNetworkTracer(failing(mode), onError);

    await expect(guarded.onRunStart(start)).resolves.toBeUndefined();
    await expect(
      guarded.onEventPublish({ channel: 'main', name: 'message', meta: trigger.meta, payload: 1 }),
    ).resolves.toBeUndefined();
    const scope = await guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
    await expect(
      guarded.onAgentInvokeEnd(scope, new Error('agent failed')),
    ).resolves.toBeUndefined();
    await expect(guarded.onRunEnd(trigger.meta)).resolves.toBeUndefined();
    await expect(guarded.flush()).resolves.toBeUndefined();

    // A stand-in with its own run id, so nothing nests under (or ends) the trigger's run; its
    // end is not forwarded, since the tracer never started that invocation.
    expect(scope.contextId).toBe('ctx-1');
    expect(scope.runId).not.toBe('run-1');
    expect(onError.mock.calls.map(([, hook]) => hook)).toEqual([
      'onRunStart',
      'onEventPublish',
      'onAgentInvokeStart',
      'onRunEnd',
      'flush',
    ]);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('guards the run scope and spans the tracer hands out', async () => {
    const onError = vi.fn();
    const tracer: NetworkTracer = {
      ...noopNetworkTracer,
      onAgentInvokeStart: async () => ({
        runId: 'agent-run',
        contextId: 'ctx-1',
        startRun: (type) => {
          if (type === 'tool') throw new Error('cannot start');
          return {
            runId: 'llm-run',
            end: async () => {
              throw new Error('cannot end');
            },
          };
        },
        flush: async () => {
          throw new Error('cannot flush');
        },
      }),
    };
    const scope = await guardNetworkTracer(tracer, onError).onAgentInvokeStart({
      agentId: 'agent-1',
      trigger,
    });

    const llm = scope.startRun('llm', 'model', {});
    await expect(llm.end('output')).resolves.toBeUndefined();
    const tool = scope.startRun('tool', 'search', {});
    await expect(tool.end()).resolves.toBeUndefined();
    await expect(scope.flush()).resolves.toBeUndefined();

    expect(scope.runId).toBe('agent-run');
    expect(llm.runId).toBe('llm-run');
    expect(typeof tool.runId).toBe('string');
    expect(onError.mock.calls.map(([, hook]) => hook)).toEqual([
      'span.end',
      'scope.startRun',
      'scope.flush',
    ]);
  });

  it('reports a failing onAgentInvokeEnd for an invocation it started', async () => {
    const onError = vi.fn();
    const guarded = guardNetworkTracer(
      {
        ...noopNetworkTracer,
        onAgentInvokeEnd: async () => {
          throw new Error('end failed');
        },
      },
      onError,
    );

    const scope = await guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
    await expect(guarded.onAgentInvokeEnd(scope)).resolves.toBeUndefined();

    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'onAgentInvokeEnd');
  });

  it('hands the tracer its own scope back, getters and identity intact', async () => {
    class ClassScope implements RunTraceScope {
      contextId = 'ctx-1';
      get runId(): string {
        return 'agent-run';
      }
      startRun() {
        return { runId: 'span', end: async () => {} };
      }
      async flush(): Promise<void> {}
    }
    const created: RunTraceScope[] = [];
    const ended: RunTraceScope[] = [];
    const guarded = guardNetworkTracer({
      ...noopNetworkTracer,
      onAgentInvokeStart: async () => {
        const scope = new ClassScope();
        created.push(scope);
        return scope;
      },
      onAgentInvokeEnd: async (scope) => {
        ended.push(scope);
      },
    });

    const scope = await guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
    await guarded.onAgentInvokeEnd(scope);

    expect(scope.runId).toBe('agent-run');
    expect(scope.contextId).toBe('ctx-1');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toBe(created[0]);
  });

  it('does not end any run for an invocation whose start failed', async () => {
    const onAgentInvokeEnd = vi.fn(async () => {});
    const guarded = guardNetworkTracer(
      {
        ...noopNetworkTracer,
        onAgentInvokeStart: async () => {
          throw new Error('start failed');
        },
        onAgentInvokeEnd,
      },
      () => {},
    );

    const scope = await guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
    await guarded.onAgentInvokeEnd(scope, new Error('agent failed'));

    expect(onAgentInvokeEnd).not.toHaveBeenCalled();
  });

  it('stays safe when the error handler itself throws', async () => {
    const guarded = guardNetworkTracer(failing('reject'), () => {
      throw new Error('handler broke');
    });

    await expect(guarded.onRunStart(start)).resolves.toBeUndefined();
  });

  it('passes results through untouched when the tracer works', async () => {
    const onRunStart = vi.fn(async () => {});
    const guarded = guardNetworkTracer({ ...noopNetworkTracer, onRunStart });

    await guarded.onRunStart(start);

    expect(onRunStart).toHaveBeenCalledWith(start);
  });

  it('hands over what began a run, with the scope and the span the tracer made', async () => {
    const ownSpan = { runId: 'span-1', end: async () => {} };
    const own = { ...noopRunTraceScope(), startRun: () => ownSpan };
    const starts: NetworkRunStart[] = [];
    const guarded = guardNetworkTracer(
      {
        ...noopNetworkTracer,
        onRunStart: async (run) => void starts.push(run),
        onAgentInvokeStart: async ({ agentId }) => {
          if (agentId === 'broken') throw new Error('start failed');
          return own;
        },
      },
      () => {},
    );
    const child = { runId: 'run-2', contextId: 'ctx-2', event: 'research' };
    const call = { name: 'search', toolCallId: 'call-1' };
    const scope = await guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
    const tool = { ...call, span: scope.startRun('tool', 'search') };
    await guarded.onRunStart({
      ...child,
      parent: { runId: 'run-1', agentId: 'agent-1', tool, scope },
    });
    // It knows nothing of these: it never made any for this invocation.
    const fallback = await guarded.onAgentInvokeStart({ agentId: 'broken', trigger });
    const parent = { runId: 'run-1', agentId: 'broken' };
    const unknown = { ...call, span: fallback.startRun('tool', 'search') };
    await guarded.onRunStart({ ...child, parent: { ...parent, tool: unknown, scope: fallback } });

    expect(starts[0]?.parent?.scope).toBe(own);
    expect(starts[0]?.parent?.tool?.span).toBe(ownSpan);
    expect(starts[1]).toEqual({ ...child, parent: { ...parent, tool: call } });
  });

  describe('waits for a hook, but not for long', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A promise with its resolver. */
    const held = <T = void>() => {
      let letGo = (_value: T): void => {};
      const promise = new Promise<T>((resolve) => {
        letGo = resolve;
      });
      return { promise, letGo };
    };
    const stateOf = async (promise: Promise<unknown>): Promise<string> => {
      let state = 'waits';
      void promise.then(() => {
        state = 'goes on';
      });
      await vi.advanceTimersByTimeAsync(0);
      return state;
    };

    it('goes on after five seconds, and says so once', async () => {
      const onError = vi.fn();
      const first = held();
      const second = held();
      const guarded = guardNetworkTracer(
        {
          ...noopNetworkTracer,
          onRunStart: () => first.promise,
          onRunEnd: () => second.promise,
          flush: async () => {
            throw new Error('cannot flush');
          },
        },
        onError,
      );
      const starts = [guarded.onRunStart(start), guarded.onRunStart(start)];
      await vi.advanceTimersByTimeAsync(4_999);
      expect(await stateOf(Promise.race(starts))).toBe('waits');
      expect(onError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await stateOf(Promise.all(starts))).toBe('goes on');
      expect(onError.mock.calls).toEqual([
        [
          new Error(
            'It did not answer within 5 seconds. Nothing waits for the tracer until it does',
          ),
          'onRunStart',
        ],
      ]);

      // As long as it does not answer, no hook is waited for. Each is called, and can fail.
      expect(await stateOf(guarded.onRunEnd(trigger.meta))).toBe('goes on');
      expect(await stateOf(guarded.flush())).toBe('goes on');
      expect(onError.mock.calls.slice(1)).toEqual([[new Error('cannot flush'), 'flush']]);

      first.letGo();
      await vi.advanceTimersByTimeAsync(0);
      expect(await stateOf(guarded.onRunEnd(trigger.meta))).toBe('waits');
      second.letGo();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(onError).toHaveBeenCalledTimes(2);
    });

    it('ends an invocation that the tracer began too late', async () => {
      const own = held<RunTraceScope>();
      const onAgentInvokeEnd = vi.fn(async () => {});
      const guarded = guardNetworkTracer(
        { ...noopNetworkTracer, onAgentInvokeStart: () => own.promise, onAgentInvokeEnd },
        vi.fn(),
      );
      const starting = guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
      await vi.advanceTimersByTimeAsync(5_000);
      const scope = await starting;
      // The agent can use it all the same: it goes nowhere.
      await scope.startRun('llm', 'model').end();
      const error = new Error('agent failed');
      await guarded.onAgentInvokeEnd(scope, error, { status: 'error' });
      expect(onAgentInvokeEnd).not.toHaveBeenCalled();

      const tracers = noopRunTraceScope(trigger.meta);
      own.letGo(tracers);
      await vi.advanceTimersByTimeAsync(0);
      expect(onAgentInvokeEnd.mock.calls).toEqual([[tracers, error, { status: 'error' }]]);
    });

    it('ends nothing when the tracer fails in the end', async () => {
      const onError = vi.fn();
      const onAgentInvokeEnd = vi.fn(async () => {});
      const guarded = guardNetworkTracer(
        {
          ...noopNetworkTracer,
          onAgentInvokeStart: async () => {
            await new Promise((resolve) => setTimeout(resolve, 6_000));
            throw new Error('cannot start');
          },
          onAgentInvokeEnd,
        },
        onError,
      );
      const starting = guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
      await vi.advanceTimersByTimeAsync(5_000);
      await guarded.onAgentInvokeEnd(await starting);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(onAgentInvokeEnd).not.toHaveBeenCalled();
      expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
        expect.stringContaining('within 5 seconds'),
        'cannot start',
      ]);
    });
  });

  it('does not wrap a tracer twice', () => {
    const guarded = guardNetworkTracer(noopNetworkTracer);

    expect(guardNetworkTracer(guarded)).toBe(guarded);
    expectTypeOf(guarded).toEqualTypeOf<NetworkTracer>();
  });
});

describe('trace end status', () => {
  it('forwards the end status through a guarded tracer', async () => {
    const onRunEnd = vi.fn(async () => {});
    const onAgentInvokeEnd = vi.fn(async () => {});
    const guarded = guardNetworkTracer({ ...noopNetworkTracer, onRunEnd, onAgentInvokeEnd });
    const cancelled = new Error('cancelled');

    await guarded.onRunEnd(trigger.meta, cancelled, { status: 'cancelled' });
    const scope = await guarded.onAgentInvokeStart({ agentId: 'agent-1', trigger });
    await guarded.onAgentInvokeEnd(scope, undefined, { status: 'ok' });

    expect(onRunEnd).toHaveBeenCalledWith(trigger.meta, cancelled, { status: 'cancelled' });
    expect(onAgentInvokeEnd).toHaveBeenCalledWith(expect.anything(), undefined, { status: 'ok' });
  });

  it('logs cancelled runs as cancelled, not as errors', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await consoleNetworkTracer.onRunEnd(trigger.meta, new Error('client went away'), {
        status: 'cancelled',
      });
      await consoleNetworkTracer.onRunEnd(trigger.meta, new Error('boom'));

      expect(log.mock.calls[0]?.[0]).toContain('status=cancelled');
      expect(log.mock.calls[1]?.[0]).toContain('status=error');
    } finally {
      log.mockRestore();
    }
  });

  it('logs that a run goes on in another process, and that one of another process goes on here', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const options = { status: 'cancelled', goesOnElsewhere: true } as const;
      await consoleNetworkTracer.onRunEnd(trigger.meta, new Error('lost it'), options);
      await consoleNetworkTracer.onRunStart({ ...start, resumed: true });
      expect(log.mock.calls).toEqual([
        [
          '[trace] run.end runId=run-1 contextId=ctx-1 status=cancelled goesOnElsewhere=true',
          'lost it',
        ],
        ['[trace] run.start runId=run-1 contextId=ctx-1 event=message resumed=true'],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('logs the event of a run, and what began it in another one', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const parent = { runId: 'run-0', agentId: 'agent-1' };
      const tool = { name: 'search', toolCallId: 'call-1' };
      await consoleNetworkTracer.onRunStart(start);
      await consoleNetworkTracer.onRunStart({ ...start, parent });
      await consoleNetworkTracer.onRunStart({ ...start, parent: { ...parent, tool } });
      const detachedFrom = { ...parent, contextId: 'ctx-0' };
      await consoleNetworkTracer.onRunStart({ ...start, detachedFrom });
      await consoleNetworkTracer.onRunStart({ ...start, detachedFrom: { ...detachedFrom, tool } });

      const line = '[trace] run.start runId=run-1 contextId=ctx-1 event=message';
      expect(log.mock.calls).toEqual([
        [line],
        [`${line} parentRunId=run-0 agentId=agent-1`],
        [`${line} parentRunId=run-0 agentId=agent-1 tool=search`],
        [`${line} detachedFrom=run-0 agentId=agent-1`],
        [`${line} detachedFrom=run-0 agentId=agent-1 tool=search`],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('types the status option and keeps two-argument tracers assignable', () => {
    expectTypeOf<NetworkTraceStatus>().toEqualTypeOf<'ok' | 'error' | 'cancelled'>();
    expectTypeOf<NetworkTraceEndOptions>().toEqualTypeOf<{
      status: NetworkTraceStatus;
      goesOnElsewhere?: true;
    }>();
    expectTypeOf<NetworkRunStart['resumed']>().toEqualTypeOf<true | undefined>();
    expectTypeOf<Parameters<NetworkTracer['onRunEnd']>>().toEqualTypeOf<
      [meta: { runId: string; contextId: string }, error?: Error, options?: NetworkTraceEndOptions]
    >();
    expectTypeOf<Parameters<NetworkTracer['onAgentInvokeEnd']>>().toEqualTypeOf<
      [scope: RunTraceScope, error?: Error, options?: NetworkTraceEndOptions]
    >();
    // Tracers written before the status option still satisfy the type.
    const legacy: NetworkTracer = {
      ...noopNetworkTracer,
      onRunStart: async (_meta: { runId: string; contextId: string }) => {},
      onRunEnd: async (_meta, _error) => {},
      onAgentInvokeEnd: async (_scope, _error) => {},
    };
    expectTypeOf(legacy).toEqualTypeOf<NetworkTracer>();
  });
});
