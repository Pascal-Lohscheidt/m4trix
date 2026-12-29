import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { UserMessage } from '../chat/events.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { models } from '../loop-agent/mortal-chat.spec-helper.js';
import type { NetworkMetric } from '../metrics.js';
import { Tool } from '../tool.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import type { RunUsage, UsageReport } from '../usage.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { Done, Go, timeOf, untilAborted } from './handover.spec-helper.js';
import { contextId, soon, useFakeProcesses } from './processes.spec-helper.js';
import {
  type Deployed,
  type Deployment,
  deployment,
  type ProcessOptions,
  SECOND,
  untilOver,
  wait,
} from './recovery.spec-helper.js';
import type { RunResult } from './run-data.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** What a run has used counts wherever it goes on: also what an agent has reported that was at work. */

useFakeProcesses();

const Part = AgentNetworkEvent.of('part', S.Struct({}));
const Found = AgentNetworkEvent.of('found', S.Struct({}));

type Context = {
  readonly by: number;
  readonly signal: AbortSignal;
  readonly reportUsage: (usage: UsageReport) => void;
  readonly once: <T>(key: string, fn: () => T | Promise<T>) => Promise<T>;
  readonly run: (event: unknown, options?: object) => Promise<unknown>;
  readonly start: (event: unknown, options?: object) => Promise<unknown>;
};
type Work = (context: Context) => unknown;

/** The agents of the process number `by`. The first one is done with `go` when `work` is over. */
const worker = (by: number, work: Work) =>
  Agent.of('worker')
    .listensTo([Go])
    .emits([Done, Part])
    .logic(async (context) => {
      await work({ ...context, by } as never);
      context.emit(Done.make({ by: `${by}` }));
    });

/** What it takes to ask a model: 100 tokens, which cost a cent. */
const call = { inputTokens: 90, outputTokens: 10, costUsd: 0.01, model: 'small' };
const asks = (): UsageReport => ({ ...call });

type Limits = Pick<NetworkStartOptions, 'maxTokens' | 'maxCostUsd' | 'maxRuns'>;
type Play = {
  /** The agents of the process number `by`: 1 for the first one. */
  readonly agents: (by: number) => Deployed;
  /** How many processes are stopped, one after the other, each after `seconds`. */
  readonly deploys: number;
  readonly seconds?: number;
  readonly limits?: Limits;
  readonly options?: ProcessOptions;
  /** What the run begins with. */
  readonly event?: Parameters<RunningNetwork['start']>[0];
};

/** Plays a run through some deploys, and says what is known of its usage in the end. */
async function played(
  { agents, deploys, seconds = 5, limits = {}, options = {}, event = Go.make({}) }: Play,
  servers: Deployment = deployment(),
) {
  /** What the tracers of all processes were told, in tokens: the report, and the sum so far. */
  const told: Array<readonly [report: number | undefined, sum: number]> = [];
  const metrics: NetworkMetric[] = [];
  const start = (by: number) =>
    servers.start(agents(by), {
      networkTracer: {
        ...noopNetworkTracer,
        onUsage: async ({ usage, runUsage }) =>
          void told.push([usage.inputTokens, runUsage.totalTokens]),
      },
      onMetric: (metric) => void metrics.push(metric),
      ...options,
    });
  let server = await start(1);
  await server.app.start(event, { contextId, runId: 'r', ...limits });
  for (let by = 1; by <= deploys; by++) {
    await wait(seconds * SECOND);
    if (!(await servers.record('r'))?.open) break;
    await soon(server.app.stop());
    server = await start(by + 1);
  }
  const { status, payload } = (await untilOver(servers, 'r'))?.result as RunResult;
  const { usage, error } = payload as { usage?: RunUsage; error?: { limit?: string } };
  const measured = metrics
    .filter(({ name, attributes }) => name === 'm4trix.run.tokens' && attributes?.type === 'total')
    .map(({ value }) => value);
  return { servers, server, status, usage, limit: error?.limit, told, measured };
}

/** The agent is at work in every process but the last one. */
const isLast =
  (deploys: number) =>
  ({ by }: Context): boolean =>
    by > deploys;

describe('what an agent at work has used by a deploy', () => {
  const asksAnew =
    (deploys: number): Work =>
    async (context) => {
      context.reportUsage(asks());
      if (!isLast(deploys)(context)) await untilAborted(context);
    };

  it.each([1, 2, 5])('is part of the usage of the run (%i deploys)', async (deploys) => {
    const { usage, status, told, measured } = await played({
      agents: (by) => [worker(by, asksAnew(deploys))],
      deploys,
    });
    const calls = deploys + 1;
    expect(status).toBe('completed');
    const totals = { inputTokens: 90 * calls, outputTokens: 10 * calls, totalTokens: 100 * calls };
    expect(usage).toMatchObject({ ...totals, byModel: { small: totals } });
    expect(usage?.costUsd).toBeCloseTo(0.01 * calls);
    // Each of them told once, along with the sum of all of them.
    expect(told).toEqual(Array.from({ length: calls }, (_, i) => [90, 100 * (i + 1)]));
    expect(measured).toEqual([100 * calls]);
  });

  it.each([
    ['maxTokens', { maxTokens: 450 }, 'tokens', 5],
    ['maxCostUsd', { maxCostUsd: 0.025 }, 'cost', 3],
  ] as const)('counts for %s', async (_, limits, limit, calls) => {
    const { status, told, ...end } = await played({
      agents: (by) => [worker(by, asksAnew(10))],
      deploys: 10,
      limits,
    });
    expect([status, end.limit]).toEqual(['failed', limit]);
    expect(told).toHaveLength(calls);
    expect(end.usage?.totalTokens).toBe(calls * 100);
  });

  it('is what each agent had, also those that were done by then', async () => {
    const { usage } = await played({
      agents: (by) => [
        worker(by, asksAnew(1)),
        Agent.of('quick')
          .listensTo([Go])
          .logic(({ reportUsage }) => reportUsage({ inputTokens: 5 })),
      ],
      deploys: 1,
    });
    expect(usage?.totalTokens).toBe(205);
  });

  it('counts once in the runs above the one that it was used in', async () => {
    const child: Work = async (context) => {
      context.reportUsage(asks());
      if (context.by <= 2) await untilAborted(context);
    };
    const { usage, servers, status } = await played({
      agents: (by) => [
        worker(by, async ({ run, reportUsage }) => {
          reportUsage({ inputTokens: 1 });
          await run(Part.make({}), { until: Found, contextId: 'part' });
        }),
        Agent.of('helper')
          .listensTo([Part])
          .emits([Found])
          .logic(async (context) => {
            await child({ ...context, by } as never);
            context.emit(Found.make({}));
          }),
      ],
      deploys: 2,
    });
    expect(status).toBe('completed');
    const ends = (await servers.events('part')).filter(
      ({ name }) => name === 'm4trix:run.completed',
    );
    expect(ends.map(({ payload }) => payload)).toMatchObject([{ usage: { totalTokens: 300 } }]);
    // The one that waits for it handles its event anew each time.
    expect(usage?.totalTokens).toBe(303);
  });

  it('counts when it is reported after the agent was done with its event', async () => {
    const { usage } = await played({
      agents: (by) => [
        worker(by, asksAnew(1)),
        Agent.of('quick')
          .listensTo([Go])
          .logic(({ reportUsage }) => {
            reportUsage({ inputTokens: 1 });
            // Nobody waits for the slower one of two models.
            setTimeout(() => reportUsage({ inputTokens: 5 }), SECOND);
          }),
      ],
      deploys: 1,
    });
    expect(usage?.totalTokens).toBe(206);
  });

  it('counts when a transient event was the reason, which nobody gets a second time', async () => {
    const Word = AgentNetworkEvent.of('word', S.Struct({}), { transient: true });
    const { usage } = await played({
      agents: (by) => [
        Agent.of('speaker')
          .listensTo([Go])
          .emits([Word])
          .logic(async (context) => {
            for (let n = 0; n < 3; n++) context.emit(Word.make({}));
            if (by <= 2) await untilAborted(context);
          }),
        Agent.of('reader')
          .listensTo([Word])
          .parallel(3)
          .logic(async ({ reportUsage }) => {
            await wait(SECOND);
            reportUsage({ inputTokens: by });
          }),
      ],
      deploys: 2,
    });
    expect(usage?.totalTokens).toBe(3 * 1 + 3 * 2 + 3 * 3);
  });

  it('counts when the agent does not heed its signal', async () => {
    const { usage } = await played({
      agents: (by) => [
        worker(by, async ({ reportUsage }) => {
          reportUsage(asks());
          if (by === 1) await new Promise(() => {});
        }),
      ],
      deploys: 1,
    });
    expect(usage?.totalTokens).toBe(200);
  });
});

describe('usage that is reported after a step of `once`', () => {
  /** The answers of a model are kept, and the agent that begins again has them. */
  const kept: Work = async (context) => {
    const { once, reportUsage } = context;
    for (let n = 1; n <= 4; n++) {
      const { usage } = await once(`answer:${n}`, () => ({ usage: { ...asks(), inputTokens: n } }));
      reportUsage({ ...usage, costUsd: 0.02 });
      if (n === context.by) await untilAborted(context);
    }
  };
  const all = [
    [1, 11],
    [2, 23],
    [3, 36],
    [4, 50],
  ];

  it('counts once, and is told once', async () => {
    const { usage, told, measured } = await played({
      agents: (by) => [worker(by, kept)],
      deploys: 4,
    });
    expect(usage?.totalTokens).toBe(50);
    expect(usage?.costUsd).toBeCloseTo(0.08);
    expect(told).toEqual(all);
    expect(measured).toEqual([50]);
  });

  it('counts once in a tool as well', async () => {
    const tool = (by: number) =>
      Tool.of({ name: 'asks', description: 'Asks a model' })
        .input(S.Struct({}))
        .output(S.String)
        .define(async (context) => {
          await kept({ ...context, by } as never);
          return 'done';
        });
    const agents = (by: number) => {
      const asksModel = tool(by);
      return [
        Agent.of('worker')
          .listensTo([Go])
          .tools([asksModel])
          .logic(async ({ tools }) => void (await tools.get(asksModel).execute({}))),
      ];
    };
    const { usage, told } = await played({ agents, deploys: 4 });
    expect(usage?.totalTokens).toBe(50);
    expect(told).toEqual(all);
  });

  it('counts once when several steps are taken at the same time, and one has more reports', async () => {
    const { usage, told } = await played({
      agents: (by) => [
        worker(by, async (context) => {
          const { once, reportUsage } = context;
          await Promise.all(
            [1, 2, 3].map(async (n) => {
              if (n > by) await untilAborted(context);
              for (const usage of await once(`${n}`, () => [asks(), asks()])) reportUsage(usage);
            }),
          );
        }),
      ],
      deploys: 2,
    });
    expect(usage?.totalTokens).toBe(600);
    expect(told).toHaveLength(6);
  });

  it('counts when its step is over only after the stop, once the agent hears of it', async () => {
    const { usage, told } = await played({
      agents: (by) => [
        worker(by, async ({ once, reportUsage }) => {
          const usage = await once('slow', async () => {
            await wait(6 * SECOND);
            return asks();
          });
          reportUsage(usage);
        }),
      ],
      deploys: 1,
      seconds: 3,
    });
    expect(usage?.totalTokens).toBe(100);
    expect(told).toHaveLength(1);
  });

  it('counts for a step that was taken in another process than the reports before it', async () => {
    const { usage } = await played({
      agents: (by) => [
        worker(by, async (context) => {
          const { once, reportUsage } = context;
          await once('mail', () => 'sent');
          // Asked again in each process, and paid for each time.
          reportUsage({ inputTokens: 100 + by });
          if (by <= 2) await untilAborted(context);
        }),
      ],
      deploys: 2,
    });
    expect(usage?.totalTokens).toBe(306);
  });

  it('counts what a step reports itself, which is not taken again', async () => {
    const { usage, told } = await played({
      agents: (by) => [
        worker(by, async (context) => {
          const { once, reportUsage } = context;
          await once('answer', () => reportUsage(asks()));
          if (by === 1) await untilAborted(context);
        }),
      ],
      deploys: 1,
    });
    expect(usage?.totalTokens).toBe(100);
    expect(told).toHaveLength(1);
  });
});

describe('a loop agent', () => {
  /**
   * Its model asks for the tool again and again. Each deploy comes while the one or the other is at
   * work, whatever that brings to its end.
   */
  const looping = (): Deployed => {
    const { make } = models(() => ({
      waitFor: wait(1.4 * SECOND),
      toolCalls: [{ toolName: 'work' }],
      usage: { inputTokens: 100 },
    }));
    const work = Tool.of({ name: 'work', description: 'Works' })
      .input(S.Struct({}))
      .output(S.String)
      .define(async () => {
        await wait(1.4 * SECOND);
        return 'done';
      });
    const agent = LoopAgent.of('support', { model: make(), tools: [work], maxSteps: 100 });
    return (setup) => LoopAgent.network(agent as never, setup);
  };

  it.each([
    [0, 1],
    [5, 1],
    [5, 2],
    [5, 3],
    [5, 4],
  ])('is stopped by its budget (%i deploys, each after %i seconds)', async (deploys, seconds) => {
    const { status, limit, usage, told } = await played({
      ...{ agents: looping, deploys, seconds },
      event: UserMessage.make({ text: 'Work, please.' }),
      limits: { maxTokens: 500 },
    });
    expect([status, limit]).toEqual(['failed', 'tokens']);
    expect(usage?.totalTokens).toBe(600);
    expect(told.map(([, sum]) => sum)).toEqual([100, 200, 300, 400, 500, 600]);
  });
});

describe('the note of it', () => {
  const isSpent = (name: string, args: readonly unknown[]): boolean =>
    name === 'runs.note' && String(args[1]).startsWith('["spent"');
  const store = () => createInMemoryNetworkStore({ durable: true });
  const once: Play = {
    agents: (by) => [
      worker(by, async (context) => {
        context.reportUsage(asks());
        if (by === 1) await untilAborted(context);
      }),
    ],
    deploys: 1,
  };
  /** The processes find a store that treats the note as `conduct` says. */
  const troubled = (conduct: <A>(goOn: () => Promise<A>) => Promise<A>): Deployment =>
    deployment(
      connectionTo(store(), (name, goOn, args) => (isSpent(name, args) ? conduct(goOn) : goOn())),
    );

  it('survives a store that is slow, or loses its answer', async () => {
    const slow = troubled(async (goOn) => {
      await wait(0.8 * SECOND);
      return goOn();
    });
    let isLost = false;
    const lossy = troubled(async (goOn) => {
      const answer = await goOn();
      if (isLost) return answer;
      isLost = true;
      throw new Error('connection reset');
    });
    for (const servers of [slow, lossy]) {
      const { usage } = await played(once, servers);
      expect(usage?.totalTokens).toBe(200);
    }
    expect(isLost).toBe(true);
  });

  it('is missing when the store does not take it, and the run goes on', async () => {
    const servers = troubled(() => Promise.reject(new Error('disk full')));
    const errors: string[] = [];
    const logger = { error: (message: string) => void errors.push(message), warn: () => {} };
    const { status, usage } = await played({ ...once, options: { logger } }, servers);
    expect([status, usage?.totalTokens]).toEqual(['completed', 100]);
    expect(errors).toEqual([
      expect.stringContaining('could not note what the agents at work in run r have used'),
    ]);
  });

  it('holds up the stop for a second at most', async () => {
    for (const work of [untilAborted, () => new Promise(() => {})]) {
      const servers = troubled(() => new Promise(() => {}));
      const old = await servers.start([
        worker(1, (context) => {
          context.reportUsage(asks());
          return work(context);
        }),
      ]);
      await old.app.start(Go.make({}), { contextId, runId: 'r' });
      await wait(SECOND);
      const time = await timeOf(() => old.app.stop());
      const agentHas = work === untilAborted ? 0 : 5;
      expect(time).toBeGreaterThanOrEqual((agentHas + 1) * SECOND);
      expect(time).toBeLessThan((agentHas + 1.5) * SECOND);
      expect(await servers.record('r')).toMatchObject({ claimable: true });
    }
  });

  it('is only written when there is something to say', async () => {
    const notes: string[] = [];
    const counted = () =>
      deployment(
        connectionTo(store(), (name, goOn, args) => {
          if (isSpent(name, args)) notes.push(String(args[1]));
          return goOn();
        }),
      );
    const waits: Work = (context) => (context.by <= 3 ? untilAborted(context) : undefined);
    await played({ agents: (by) => [worker(by, waits)], deploys: 3 }, counted());
    expect(notes).toEqual([]);

    // Only the first process has a report that is news.
    const work: Work = async (context) => {
      context.reportUsage(await context.once('answer', asks));
      await waits(context);
    };
    const { usage } = await played({ agents: (by) => [worker(by, work)], deploys: 3 }, counted());
    expect(notes).toEqual(['["spent",1]']);
    expect(usage?.totalTokens).toBe(100);
  });

  it('counts after a crash, and only what was reported since is lost', async () => {
    const servers = deployment();
    const start = (by: number) =>
      servers.start([
        worker(by, async (context) => {
          context.reportUsage(asks());
          if (by < 3) await untilAborted(context);
        }),
      ]);
    const first = await start(1);
    await first.app.start(Go.make({}), { contextId, runId: 'r' });
    await wait(SECOND);
    await soon(first.app.stop());
    const second = await start(2);
    await wait(5 * SECOND);
    second.kill();
    await start(3);
    const { payload } = (await untilOver(servers, 'r'))?.result as RunResult;
    expect(payload).toMatchObject({ usage: { totalTokens: 200 } });
  });
});

describe('maxRuns', () => {
  it.each([
    'stopped',
    'killed',
  ] as const)('counts the detached runs that agents began before the process was %s', async (how) => {
    const servers = deployment();
    const begin = async ({ start }: Pick<Context, 'start'>, name: string): Promise<void> => {
      for (const nr of [1, 2])
        await start(Part.make({}), { contextId: `${name} ${nr}`, detached: true });
    };
    const agents = (by: number) => [
      Agent.of('quick')
        .listensTo([Go])
        .emits([Part])
        .logic((context) => begin(context as never, 'quick')),
      worker(by, async (context) => {
        if (by === 1) await untilAborted(context);
        await begin(context, 'worker');
      }),
      Agent.of('helper')
        .listensTo([Part])
        .logic(() => {}),
    ];
    const first = await servers.start(agents(1));
    await first.app.start(Go.make({}), { contextId, runId: 'r', maxRuns: 3 });
    await wait(5 * SECOND);
    if (how === 'killed') first.kill();
    else await soon(first.app.stop());
    await servers.start(agents(2));
    expect((await untilOver(servers, 'r'))?.result).toMatchObject({
      status: 'failed',
      payload: { error: { limit: 'runs', max: 3 } },
    });
    expect(await servers.log('worker 1')).toContain('part');
    expect(await servers.log('worker 2')).toEqual([]);
  });
});
