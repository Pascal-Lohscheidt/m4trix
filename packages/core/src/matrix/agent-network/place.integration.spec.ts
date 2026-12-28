import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { type AnyToolDefinition, type BoundTool, Tool } from '../tool.js';
import { ToolTimeoutError } from '../tool-errors.js';
import { codeTool } from '../tool-sources/code-tool.js';
import { type NetworkTracer, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { inspectEventPlane } from './event-plane.js';
import type { RunningNetwork } from './running-network.js';

/**
 * `.concurrency(n)` as its agents see it: how many of them are in a model call at once, whatever
 * their tools and the runs they begin do.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({ n: S.Number }));
const Done = AgentNetworkEvent.of('done', S.Struct({ result: S.String }));
const Work = AgentNetworkEvent.of('work', S.Struct({ millis: S.Number }));
const Worked = AgentNetworkEvent.of('worked', S.Struct({}));

const sleep = (millis: number) => new Promise<void>((resolve) => setTimeout(resolve, millis));

function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const CLOCK: NonNullable<Parameters<typeof vi.useFakeTimers>[0]>['toFake'] = [
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'performance',
];
/** Lets the faked clock go on for a moment, in which `promise` has to settle. */
const soon = async <A>(promise: Promise<A>): Promise<A> => {
  await vi.advanceTimersByTimeAsync(50);
  return promise;
};

/** What `use` comes to on a faked clock: the same however busy the machine is. */
const onFakedClock = async <A>(use: () => Promise<A>): Promise<A> => {
  vi.useFakeTimers({ toFake: CLOCK });
  try {
    const result = use();
    await vi.advanceTimersByTimeAsync(5_000);
    return await result;
  } finally {
    vi.useRealTimers();
  }
};

const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener('abort', () => resolve());
  });

/** A model that says how many calls it had at once. */
function modelOf() {
  let now = 0;
  const model = {
    peak: 0,
    isIdle: () => now === 0,
    call: async (millis = 3) => {
      model.peak = Math.max(model.peak, ++now);
      await sleep(millis);
      now--;
    },
  };
  return model;
}

type AnyBuilder = AnyAgent | { produce: () => AnyAgent };
const apps: RunningNetwork[] = [];
const start = async (agents: AnyBuilder[], options?: AgentNetworkSetupOptions) => {
  const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
  }, options);
  const app = await network.start();
  apps.push(app);
  return app;
};
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.stop();
    expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 0, childRuns: 0 });
  }
  await sleep(0);
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** Works for as long as it is told, or until its run ends. */
const worker = Agent.of('worker')
  .listensTo([Work])
  .emits([Worked])
  .logic(async ({ triggerEvent, emit, signal }) => {
    const { millis } = triggerEvent.payload;
    if (Number.isFinite(millis)) await sleep(millis);
    else await untilAborted(signal);
    emit(Worked.make({}));
  });
const FOR_EVER = Number.POSITIVE_INFINITY;

const working = Tool.of({ name: 'work', description: 'Has work done in a run of its own' })
  .input(S.Struct({ millis: S.Number }))
  .output(S.String)
  .emits([Work]);

/** `go` runs `logic` with its tools by name; the agent is capped at one. */
const capped = (
  tools: ReadonlyArray<AnyToolDefinition>,
  logic: (ctx: {
    n: number;
    tools: Record<string, BoundTool>;
    signal: AbortSignal;
  }) => Promise<unknown>,
) =>
  Agent.of('capped')
    .listensTo([Go])
    .emits([Done, Work])
    .tools(...tools)
    .concurrency(1)
    .logic(async ({ triggerEvent, tools, emit, signal }) => {
      const byName = Object.fromEntries(tools.toTools().map((tool) => [tool.schema.name, tool]));
      const result = await logic({ n: triggerEvent.payload.n, tools: byName, signal });
      emit(Done.make({ result: String(result) }));
    });
const ask = async (app: RunningNetwork, n: number) =>
  (await app.run(Go.make({ n }), { until: Done })).result;
const several = (app: RunningNetwork, count: number) =>
  Promise.all(Array.from({ length: count }, (_, n) => ask(app, n)));

describe('a tool that has work done, of an agent with .concurrency(1)', () => {
  test('its timeout does not count the wait for the place, so an answer is never lost to it', async () => {
    const [hasPlace, letGo] = [gate(), gate()];
    const tool = working.timeout(60).define(async ({ run }) => {
      await run(Work.make({ millis: 1 }), { until: Worked });
      return 'an answer';
    });
    const app = await start([
      capped([tool], async ({ n, tools }) => {
        if (n === 0) return tools.work?.execute({ millis: 1 });
        hasPlace.open();
        await letGo.wait;
        return 'let go';
      }),
      worker,
    ]);
    vi.useFakeTimers({ toFake: CLOCK });
    try {
      const both = Promise.all([ask(app, 0), ask(app, 1)]);
      await soon(hasPlace.wait);
      // Much longer than the timeout, with the answer there all the while.
      await vi.advanceTimersByTimeAsync(10_000);
      letGo.open();

      expect(await soon(both)).toEqual(['an answer', 'let go']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('its own work still counts, before the run and after it', async () => {
    const tool = working.timeout(40).define(async ({ input, run, signal }) => {
      await run(Work.make({ millis: 1 }), { until: Worked });
      await untilAborted(signal);
      return `${input.millis}`;
    });
    const app = await start([
      capped([tool], async ({ tools }) => tools.work?.execute({ millis: 1 }).catch(String)),
      worker,
    ]);

    expect(await ask(app, 0)).toContain('timed out after 40ms');
  });

  test.each([
    ['times out', working.timeout(5), FOR_EVER],
    ['fails, and is tried again', working.timeout(200).retry({ times: 2 }), 2],
    ['fails, and is tried again later', working.retry({ times: 1, backoff: { base: 3 } }), 1],
  ])('one model call at a time when it %s', async (_, builder, millis) => {
    const model = modelOf();
    const tool = builder.define(async ({ input, run }) => {
      const child = run(Work.make(input), { until: Worked });
      if (input.millis !== FOR_EVER) {
        // Fails with its run still going on.
        await sleep(1);
        void child;
        throw new Error('not now');
      }
      await child;
      return '';
    });
    const app = await start([
      capped([tool], async ({ tools }) => {
        await model.call(1);
        await tools.work?.execute({ millis }).catch(() => {});
        await model.call(5);
      }),
      worker,
    ]);
    await several(app, 6);

    expect(model.peak).toBe(1);
  });

  test('one at a time when the call is aborted, and it does not wait for its run to be over', async () => {
    const model = modelOf();
    const letGo = gate();
    // The runs that are cut short are over only at the end of the test.
    const networkTracer: NetworkTracer = {
      ...noopNetworkTracer,
      onAgentInvokeEnd: async (_scope, error) => {
        if (error) await letGo.wait;
      },
    };
    const tool = working.define(async ({ input, run }) => {
      await run(Work.make(input), { until: Worked });
      return '';
    });
    const reasons: unknown[] = [];
    const app = await start(
      [
        capped([tool], async ({ tools }) => {
          await model.call(1);
          const cut = new AbortController();
          setTimeout(() => cut.abort(new Error('cut')), 5);
          await tools.work
            ?.execute({ millis: FOR_EVER }, { signal: cut.signal })
            .catch((error: unknown) => reasons.push(error));
          await model.call(5);
        }),
        worker,
      ],
      { networkTracer },
    );
    const all = several(app, 3);
    await vi.waitFor(() => expect(reasons).toHaveLength(3));
    letGo.open();
    await all;

    expect(reasons).toEqual([new Error('cut'), new Error('cut'), new Error('cut')]);
    expect(model.peak).toBe(1);
  });

  test('a tool at work next to one that waits keeps the place', async () => {
    const model = modelOf();
    const waiting = working.define(async ({ input, run }) => {
      await run(Work.make(input), { until: Worked });
      await model.call();
      return '';
    });
    const summarize = Tool.of({ name: 'summarize', description: 'Calls a model itself' })
      .input(S.Struct({}))
      .output(S.String)
      .define(async () => {
        await model.call(20);
        return '';
      });
    const app = await start([
      capped([waiting, summarize], async ({ tools }) => {
        await Promise.all([
          tools.work?.execute({ millis: 40 }),
          tools.summarize?.execute({}),
          tools.work?.execute({ millis: 1 }),
        ]);
      }),
      worker,
    ]);
    // Of one invocation, `summarize` and the shorter `work` go on side by side.
    await onFakedClock(() => several(app, 1));
    const alone = model.peak;
    await onFakedClock(() => several(app, 4));

    expect(alone).toBe(2);
    expect(model.peak).toBe(alone);
  });

  test('a tool that goes on when its agent has failed keeps the place', async () => {
    const model = modelOf();
    const summarize = Tool.of({ name: 'summarize', description: 'Calls a model itself' }).define(
      async () => model.call(20),
    );
    const failing = Tool.of({ name: 'fail', description: 'Fails at once' }).define(async () => {
      throw new Error('out of order');
    });
    const app = await start([
      // The run goes on: it is told of the failure, and asks again.
      Agent.of('lead')
        .listensTo([Go])
        .emits([Work, Done])
        .logic(async ({ ask, emit }) => {
          for (const _ of [1, 2, 3]) {
            await expect(ask(Work.make({ millis: 0 }), Worked)).rejects.toThrow('out of order');
          }
          await vi.waitFor(() => expect(model.isIdle()).toBe(true));
          emit(Done.make({ result: '' }));
        }),
      Agent.of('capped')
        .listensTo([Work])
        .emits([Worked])
        .tools(summarize, failing)
        .concurrency(1)
        .logic(async ({ tools }) => {
          await model.call(1);
          await Promise.all([tools.get(summarize).execute(), tools.get(failing).execute()]);
        }),
    ]);
    await several(app, 2);

    expect(model.peak).toBe(1);
  });

  test('tools that run tools: code that waits gives the place up, code at work has it', async () => {
    const model = modelOf();
    const nested = working
      .emits([Go])
      .timeout(500)
      .define(async ({ input, run }) => {
        await run(Work.make(input), { until: Worked });
        if (input.millis > 0) {
          await model.call(1);
          // The agent runs itself: at one place, only if this call gives it up.
          await run(Go.make({ n: -1 }), { until: Done });
        }
        return '';
      });
    const app = await start([
      Agent.of('coder')
        .listensTo([Go])
        .emits([Done, Work, Go])
        .concurrency(1)
        .logic(async ({ triggerEvent, tools, emit }) => {
          await model.call(1);
          if (triggerEvent.payload.n >= 0) {
            const [code] = (
              await tools.with([
                codeTool({
                  tools: [nested],
                  run: async (_code, { call }) => {
                    await call('work', { millis: 1 });
                    await Promise.all([call('work', { millis: 0 }), call('work', { millis: 1 })]);
                    return 'ran';
                  },
                }),
              ])
            ).toTools();
            expect(await code?.execute({ code: '' })).toBe('ran');
            await model.call(1);
          }
          emit(Done.make({ result: '' }));
        }),
      worker,
    ]);
    await onFakedClock(() => several(app, 4));

    expect(model.peak).toBe(1);
  });
});

describe('an agent with .concurrency(1) that waits for a run', () => {
  test('goes on before others that have not begun', async () => {
    let begun = 0;
    const begunAtAnswer: number[] = [];
    const app = await start([
      Agent.of('capped')
        .listensTo([Go])
        .emits([Done, Work])
        .concurrency(1)
        .logic(async ({ run, emit }) => {
          begun++;
          await sleep(2);
          await run(Work.make({ millis: 1 }), { until: Worked });
          await sleep(1);
          emit(Done.make({ result: '' }));
        }),
      worker,
    ]);
    const thirty = Array.from({ length: 30 }, (_, n) => n);
    const answerOf = async (n: number) => {
      await ask(app, n);
      begunAtAnswer.push(begun);
    };
    await onFakedClock(() => Promise.all(thirty.map(answerOf)));

    // It is not the last one begun that keeps the first one waiting.
    expect(begunAtAnswer[0]).toBeLessThan(10);
  });

  test('has it while a tool of its works, and not when that is done first', async () => {
    const model = modelOf();
    const summarize = Tool.of({ name: 'summarize', description: 'Calls a model itself' })
      .input(S.Struct({}))
      .output(S.String)
      .define(async () => {
        await model.call(5);
        return '';
      });
    const app = await start([
      Agent.of('capped')
        .listensTo([Go])
        .emits([Done, Work, Go])
        .tools(summarize)
        .concurrency(1)
        .logic(async ({ triggerEvent, run, tools, emit }) => {
          await model.call(1);
          if (triggerEvent.payload.n >= 0) {
            await Promise.all([
              // Itself: it takes the place, once the tool is done.
              run(Go.make({ n: -1 }), { until: Done }),
              tools.get(summarize).execute({}),
            ]);
            await model.call(1);
          }
          emit(Done.make({ result: '' }));
        }),
    ]);
    await several(app, 4);

    expect(model.peak).toBe(1);
  });
});

test('ToolTimeoutError is what a call gets that timed out in the queue for nothing', async () => {
  // A call whose run never answers times out, however long the place is taken meanwhile.
  const [hasPlace, letGo] = [gate(), gate()];
  const errors: unknown[] = [];
  const tool = working.timeout(20).define(async ({ input, run }) => {
    await run(Work.make(input), { until: Worked });
    return '';
  });
  const app = await start([
    capped([tool], async ({ n, tools }) => {
      if (n === 0) {
        await tools.work?.execute({ millis: FOR_EVER }).catch((error) => errors.push(error));
        return;
      }
      hasPlace.open();
      await letGo.wait;
    }),
    worker,
  ]);
  const both = Promise.all([ask(app, 0), ask(app, 1)]);
  await hasPlace.wait;
  await sleep(60);
  // It timed out long ago, and waits for its place to say so.
  expect(errors).toEqual([]);
  letGo.open();
  await both;
  expect(errors).toEqual([expect.any(ToolTimeoutError)]);
});

describe('an invocation that waits for a place held in the runs above its own', () => {
  const Ask = AgentNetworkEvent.of('ask', S.Struct({}));
  const Answer = AgentNetworkEvent.of('answer', S.Struct({}));
  const TEN_SECONDS = 10_000;

  /**
   * `a` asks `b`, which runs an event that `a` handles: with `n: 0`; with `n: 1` it just works on.
   */
  const selfish = (concurrency: number) => [
    Agent.of('a')
      .listensTo([Go, Work])
      .emits([Ask, Worked])
      .concurrency(concurrency)
      .logic(async ({ triggerEvent, ask, emit, signal }) => {
        if (triggerEvent.name === 'work') emit(Worked.make({}));
        else if (triggerEvent.payload.n === 1) await untilAborted(signal);
        else await ask(Ask.make({}), Answer);
      }),
    Agent.of('b')
      .listensTo([Ask])
      .emits([Work, Answer])
      .logic(async ({ run, emit }) => {
        await run(Work.make({ millis: 0 }), { until: Worked });
        emit(Answer.make({}));
      }),
  ];
  const startWarned = async (concurrency: number) => {
    const warn = vi.fn();
    const app = await start(selfish(concurrency), {
      logger: { warn },
      wiring: { ignore: ['unconsumed-event'] },
    });
    warn.mockClear();
    return { app, warn };
  };
  test('is worth one warning after ten seconds: who, on what, and what helps', async () => {
    const { app, warn } = await startWarned(1);
    vi.useFakeTimers({ toFake: CLOCK });
    try {
      const run = await soon(app.start(Go.make({ n: 0 }), { until: Answer }));
      await vi.advanceTimersByTimeAsync(TEN_SECONDS - 200);
      expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 2 });
      expect(warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(6 * TEN_SECONDS);
      expect(warn).toHaveBeenCalledTimes(1);
      const [message, details] = warn.mock.calls[0] ?? [];
      expect(message).toContain('agent "a" has waited 10 seconds for a place to handle "work"');
      expect(message).toContain('.concurrency(1)');
      expect(message).toMatch(/ask.*run.*instead/);
      expect(details).toEqual({ agentId: 'a', event: 'work', runId: expect.any(String) });
      expect(details.runId).not.toBe(run.runId);

      await soon(run.cancel());
      // Nor does it go on watching.
      await vi.advanceTimersByTimeAsync(6 * TEN_SECONDS);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('not while another one has a place, which will be free one day', async () => {
    const { app, warn } = await startWarned(2);
    vi.useFakeTimers({ toFake: CLOCK });
    try {
      const busy = await soon(app.start(Go.make({ n: 1 })));
      const first = await soon(app.start(Go.make({ n: 0 }), { until: Answer }));
      await vi.advanceTimersByTimeAsync(3 * TEN_SECONDS);
      expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 3 });
      expect(warn).not.toHaveBeenCalled();

      await soon(busy.cancel());
      expect((await soon(first.outcome())).status).toBe('completed');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('nor in the queue of a busy agent', async () => {
    const { app, warn } = await startWarned(1);
    vi.useFakeTimers({ toFake: CLOCK });
    try {
      await soon(app.start(Go.make({ n: 1 })));
      await soon(app.start(Go.make({ n: 1 })));
      await vi.advanceTimersByTimeAsync(5 * TEN_SECONDS);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
