import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent, type AgentContext } from '../agent.js';
import { Tool } from '../tool.js';
import { ToolTimeoutError } from '../tool-errors.js';
import { EmitValidationError } from '../validation.js';
import { AgentNetwork, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './event-plane.js';
import { AgentAbortedError } from './run-lifecycle.js';
import type { RunningNetwork } from './running-network.js';

/** What an agent waits for with `ask`, `run` and `start` when its run ends. */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({}));
const Edit = AgentNetworkEvent.of('edit', S.Struct({}));
const Write = AgentNetworkEvent.of('write', S.Struct({ section: S.Number }));
const Text = AgentNetworkEvent.of('text', S.Struct({}));

type Lead = Pick<
  AgentContext<
    unknown,
    { name: 'go'; meta: Envelope['meta']; payload: object },
    ReturnType<typeof Write.make>
  >,
  'ask' | 'run' | 'start' | 'signal' | 'complete'
>;
/** Runs `logic` in answer to `go`. */
const lead = (logic: (ctx: Lead) => Promise<unknown>) =>
  Agent.of('lead')
    .listensTo([Go])
    .emits([Write])
    .logic(async (ctx) => {
      await logic(ctx);
    });
/** Writes until its run ends. */
const writer = Agent.of('writer')
  .listensTo([Write])
  .emits([Text])
  .parallel(50)
  .logic(({ signal }) => untilAborted(signal));

const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener('abort', () => resolve());
  });
/** What a model client does with the signal it is given. */
const outline = ({ signal }: { signal: AbortSignal }) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
const errorOf = (failing: Promise<unknown>): Promise<unknown> =>
  failing.then(
    () => 'nothing thrown',
    (error: unknown) => error,
  );

const apps: RunningNetwork[] = [];
const start = async (agents: Array<AnyAgent | { produce: () => AnyAgent }>) => {
  const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
    for (const agent of agents) registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
  }).start();
  apps.push(app);
  return app;
};
/** Starts a run and cancels it once `isTime`. */
const cancelledOnce = async (app: RunningNetwork, isTime: () => void) => {
  const run = await app.start(Go.make({}));
  await vi.waitFor(isTime);
  await run.cancel();
  return run;
};

const unhandled: unknown[] = [];
const warnings: Error[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
const onWarning = (warning: Error) => void warnings.push(warning);
beforeEach(() => {
  unhandled.length = 0;
  warnings.length = 0;
  process.on('unhandledRejection', onUnhandled);
  process.on('warning', onWarning);
});
afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.stop();
    expect(inspectEventPlane(app.plane)).toMatchObject({ activeRuns: 0, childRuns: 0 });
  }
  await new Promise((resolve) => setTimeout(resolve, 5));
  process.off('unhandledRejection', onUnhandled);
  process.off('warning', onWarning);
  expect({ unhandled, warnings }).toEqual({ unhandled: [], warnings: [] });
});

/** The three ways to wait for a section. */
const waysOf = (ctx: Lead) => ({
  ask: (section: number) => ctx.ask(Write.make({ section }), Text),
  run: (section: number) => ctx.run(Write.make({ section }), { until: Text }),
  start: async (section: number) => {
    const { outcome } = await ctx.start(Write.make({ section }), { until: Text });
    return outcome();
  },
});
const WAYS = ['ask', 'run', 'start'] as const;

describe('what an agent waits for when its run ends', () => {
  test.each(WAYS)('begun to be waited for later (%s): it ends no process', async (way) => {
    let begun = 0;
    let ended: unknown;
    const app = await start([
      lead(async (ctx) => {
        // Twenty at once: no reason for Node.js to warn of a leak either.
        const texts = Promise.all(
          Array.from({ length: 20 }, (_, section) => {
            begun++;
            return waysOf(ctx)[way](section);
          }),
        );
        ended = await errorOf(outline(ctx));
        throw ended;
        // biome-ignore lint/correctness/noUnreachable: what such an agent goes on with
        await texts;
      }),
      writer,
    ]);
    await cancelledOnce(app, () => expect(begun).toBe(20));

    expect(ended).toBeDefined();
  });

  test('or in a tool that is over: its agent goes on, and so does the process', async () => {
    let error: unknown;
    const write = Tool.of({ name: 'write', description: 'Writes two sections' })
      .emits([Write])
      .timeout(10)
      .define(async ({ run, signal }) => {
        const texts = Promise.all(
          [1, 2].map((section) => run(Write.make({ section }), { until: Text })),
        );
        await outline({ signal });
        await texts;
      });
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Write, Done])
        .tools(write)
        .logic(async ({ tools, emit }) => {
          error = await errorOf(tools.get(write).execute());
          emit(Done.make({}));
        }),
      writer,
    ]);
    await app.run(Go.make({}), { until: Done });

    expect(error).toBeInstanceOf(ToolTimeoutError);
  });

  describe('or a call of a tool', () => {
    const seen: unknown[] = [];
    beforeEach(() => {
      seen.length = 0;
    });
    /** At work until it is told to stop, as one that passes its signal on. */
    const index = Tool.of({ name: 'index', description: 'Indexes all there is' }).define(
      async ({ signal }) => {
        const error = await errorOf(outline({ signal }));
        seen.push(error);
        throw error;
      },
    );

    test('that nobody waits for: the run is completed, and the process goes on', async () => {
      const app = await start([
        Agent.of('lead')
          .listensTo([Go])
          .emits([Done])
          .tools(index)
          .logic(async ({ tools, emit }) => {
            void tools.get(index).execute();
            void tools.toTools()[0]?.executeForModel({});
            emit(Done.make({}));
          }),
      ]);
      const run = await app.start(Go.make({}), { until: Done });

      expect(await run.outcome()).toMatchObject({ status: 'completed' });
      await vi.waitFor(() => expect(seen).toHaveLength(2));
    });

    test('begun to be waited for later: so it does when that never happens', async () => {
      let hasBegun = false;
      const app = await start([
        Agent.of('lead')
          .listensTo([Go])
          .tools(index)
          .logic(async ({ tools, signal }) => {
            const all = tools.get(index).execute();
            hasBegun = true;
            await outline({ signal });
            await all;
          }),
      ]);
      await cancelledOnce(app, () => expect(hasBegun).toBe(true));

      await vi.waitFor(() => expect(seen).toHaveLength(1));
    });
  });

  test.each(
    WAYS,
  )('waited for: %s rejects, and finally blocks run before app.stop() is done', async (way) => {
    const order: string[] = [];
    let error: unknown;
    const app = await start([
      lead(async (ctx) => {
        try {
          order.push('waits');
          await waysOf(ctx)[way](1);
        } catch (caught) {
          error = caught;
        } finally {
          order.push('cleans up');
        }
      }),
      writer,
    ]);
    await app.start(Go.make({}));
    await vi.waitFor(() => expect(order).toEqual(['waits']));
    await app.stop();
    order.push('stopped');

    expect(order).toEqual(['waits', 'cleans up', 'stopped']);
    // The handle of a run that was started tells of its end.
    if (way === 'start') expect(error).toBeUndefined();
    else expect(error).toEqual(new AgentAbortedError('cancelled'));
  });

  test('waited for in a tool: it learns why the call is over, or that the run is', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    const write = Tool.of({ name: 'write', description: 'Writes a section' })
      .emits([Write])
      .timeout(10)
      .define(async ({ run }) => {
        calls++;
        errors.push(await errorOf(run(Write.make({ section: 1 }), { until: Text })));
      });
    const patient = Tool.of({ name: 'patient', description: 'Writes a section' })
      .emits([Write])
      .define(async ({ run }) => {
        calls++;
        errors.push(await errorOf(run(Write.make({ section: 1 }), { until: Text })));
      });
    const app = await start([
      Agent.of('lead')
        .listensTo([Go])
        .emits([Write])
        .tools(write, patient)
        .logic(async ({ tools }) => {
          await errorOf(tools.get(write).execute());
          await tools.get(patient).execute();
        }),
      writer,
    ]);
    await cancelledOnce(app, () => expect(calls).toBe(2));

    await vi.waitFor(() =>
      expect(errors).toEqual([expect.any(ToolTimeoutError), new AgentAbortedError('cancelled')]),
    );
  });

  test('begun once the run is over: they reject, an event that is refused at once', async () => {
    const seen: Array<[string, unknown]> = [];
    let hasBegun = false;
    const app = await start([
      lead(async (ctx) => {
        try {
          hasBegun = true;
          await outline(ctx);
        } finally {
          const notDeclared = Text.make({}) as never;
          seen.push(['refused', await errorOf(ctx.ask(notDeclared, Text))]);
          for (const way of WAYS) seen.push([way, await errorOf(waysOf(ctx)[way](1))]);
        }
      }),
      writer,
    ]);
    await cancelledOnce(app, () => expect(hasBegun).toBe(true));
    await vi.waitFor(() => expect(seen).toHaveLength(4));

    const aborted = new AgentAbortedError('cancelled');
    expect(seen).toEqual([
      ['refused', expect.any(EmitValidationError)],
      ['ask', aborted],
      ['run', aborted],
      ['start', aborted],
    ]);
  });

  test('an agent that fails with asks open: they are asked, and nobody hears of their failure', async () => {
    let asked = 0;
    const app = await start([
      lead(async (ctx) => {
        void Promise.all([1, 2].map((section) => waysOf(ctx).ask(section)));
        throw new Error('no outline');
      }),
      // The run goes on: its first agent is told of the failure.
      Agent.of('editor')
        .listensTo([Edit])
        .emits([Go, Done])
        .logic(async ({ ask, emit }) => {
          await errorOf(ask(Go.make({}), Text));
          await vi.waitFor(() => expect(asked).toBe(2));
          emit(Done.make({}));
        }),
      Agent.of('writer')
        .listensTo([Write])
        .emits([Text])
        .logic(async () => {
          asked++;
          throw new Error('no text');
        }),
    ]);
    const run = await app.start(Edit.make({}), { until: Done });

    expect(await run.outcome()).toMatchObject({ status: 'completed' });
  });

  test('says what ended the run: an agent that completes it and goes on', async () => {
    let error: unknown;
    const app = await start([
      lead(async (ctx) => {
        ctx.complete();
        error = await errorOf(waysOf(ctx).ask(1));
      }),
      writer,
    ]);
    const run = await app.start(Go.make({}));
    await run.outcome();

    await vi.waitFor(() => expect(error).toEqual(new AgentAbortedError('completed')));
  });
});
