import { Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { scriptedModel } from '../../testing/scripted-model.js';
import { Agent } from '../agent.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { LoopAgent } from '../loop-agent/loop-agent.js';
import { Tool } from '../tool.js';
import { type NetworkRunStart, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './event-plane.js';
import { RunEndedError } from './run-errors.js';
import { isRunEndEnvelope } from './run-lifecycle.js';
import type { RunningNetwork } from './running-network.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Work = AgentNetworkEvent.of('work', S.Struct({ level: S.Number }));
const Worked = AgentNetworkEvent.of('worked', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({ text: S.String }));

const NOTHING_LEFT = {
  activeRuns: 0,
  mailboxes: 0,
  outboxes: 0,
  pendingEvents: 0,
  childRuns: 0,
};
const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

type AnyBuilder = AnyAgent | { produce: () => AnyAgent };

/** An app of `agents`, with everything the runtime ever says about its runs. */
async function startWatched(
  agents: readonly AnyBuilder[],
  options: AgentNetworkSetupOptions = {},
  appOptions: { maxRuns?: number } = {},
) {
  const inner = createInMemoryNetworkStore();
  const stored: Envelope[] = [];
  const begun: NetworkRunStart[] = [];
  const ended: string[] = [];
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      for (const agent of agents)
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    },
    {
      ...options,
      store: onEachWrite(inner, async (event, goOn) => {
        stored.push(event);
        await goOn();
      }),
      networkTracer: {
        ...noopNetworkTracer,
        onRunStart: async (run) => void begun.push(run),
        onRunEnd: async ({ runId }) => void ended.push(runId),
      },
    },
  );
  const app = await network.start(appOptions);
  apps.push(app);
  const runsSaid = (name: string): string[] =>
    stored
      .filter((event) => event.name === name)
      .map(({ payload }) => (payload as { runId: string }).runId)
      .sort();
  return {
    app,
    /** Runs `go` to its end; every run there was, in the words of all who may tell of one. */
    go: async (startOptions?: { maxRuns?: number }) => {
      const run = await app.start(Go.make({}), { ...startOptions, until: Done });
      const outcome = await run.outcome();
      const children = runsSaid('m4trix:child.started');
      expect(new Set(children).size).toBe(children.length);
      expect(runsSaid('m4trix:child.ended')).toEqual(children);
      // One that was refused is nowhere: no event, no trace, no record.
      const all = begun.map(({ runId }) => runId).sort();
      expect([...new Set(stored.map(({ meta }) => meta.runId))].sort()).toEqual(all);
      // One that was cancelled before it began has nothing of its own.
      for (const { name, payload } of stored) {
        const { runId, status } = payload as { runId: string; status: string };
        if (name === 'm4trix:child.ended' && !all.includes(runId)) expect(status).toBe('cancelled');
      }
      expect([run.runId, ...children]).toEqual(expect.arrayContaining(all));
      await vi.waitFor(() => expect([...ended].sort()).toEqual(all));
      expect(stored.filter(isRunEndEnvelope)).toHaveLength(all.length);
      // With the app still going on. It remembers the last 1000 runs that are over.
      await vi.waitFor(() =>
        expect(inspectEventPlane(app.plane)).toMatchObject({
          ...NOTHING_LEFT,
          rememberedRuns: Math.min(children.length + 1, 1_000),
        }),
      );
      return { run, outcome, children, stored, begun };
    },
  };
}

/** Begins two runs of its own kind at once, for ever. */
const doubling = Agent.of('doubling')
  .listensTo([Go, Work])
  .emits([Work, Worked])
  .logic(async ({ triggerEvent, run }) => {
    const level = triggerEvent.name === 'work' ? triggerEvent.payload.level + 1 : 1;
    const next = () => run(Work.make({ level }), { until: Worked });
    await Promise.all([next(), next()]);
  });

const overTheLimit = (max: number) => ({
  status: 'failed',
  payload: { error: { kind: 'limit-exceeded', limit: 'runs', max } },
});

describe('maxRuns', () => {
  test('is 1000 unless you say otherwise: a tree that grows for ever ends there', async () => {
    const { go } = await startWatched([doubling]);
    const { outcome, children, stored } = await go();

    expect(outcome).toMatchObject(overTheLimit(1_000));
    expect(outcome).toMatchObject({
      payload: {
        agentId: 'doubling',
        error: {
          name: 'RunLimitExceededError',
          message: 'Run exceeded its maxRuns limit of 1000',
        },
      },
    });
    expect(children).toHaveLength(1_000);
    // It is the run whose limit it is that fails; those below end with it.
    const ends = stored.filter(isRunEndEnvelope).filter(({ meta }) => meta.parentRunId);
    expect(new Set(ends.map(({ name }) => name))).toEqual(new Set(['m4trix:run.cancelled']));
  });

  test.each([
    ['of the network', { maxRuns: 7 }, {}, {}, 7],
    ['of the app', { maxRuns: 7 }, { maxRuns: 5 }, {}, 5],
    ['of the run', { maxRuns: 7 }, { maxRuns: 5 }, { maxRuns: 4 }, 4],
    ['none at all', {}, {}, { maxRuns: 0 }, 0],
  ])('%s', async (_, options, appOptions, startOptions, max) => {
    const { go } = await startWatched([doubling], options, appOptions);
    const { outcome, children } = await go(startOptions);

    expect(outcome).toMatchObject(overTheLimit(max));
    expect(children).toHaveLength(max);
  });

  test('of an endpoint, and as it is for a chat whose events are not limited', async () => {
    const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(doubling).subscribe(mainChannel).publishTo(client);
    });
    const api = network.expose(registerSSEStream({ triggerEvents: [Go], maxRuns: 6 }));
    const events: Envelope[] = [];
    await api.createStream(
      {
        request: new Request('http://test/api', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      },
      async (stream) => {
        for await (const event of stream) events.push(event);
      },
    );
    expect(events.at(-1)).toMatchObject({
      name: 'm4trix:run.failed',
      payload: { error: { limit: 'runs', max: 6 } },
    });

    const chat = LoopAgent.network(LoopAgent.of('chat', { model: scriptedModel([]) }));
    expect(chat.getRunLimits()).toMatchObject({ maxEvents: Infinity, maxRuns: 1_000 });
  });

  test('all together: agents, tools and the runs below them, one after the other or at once', async () => {
    const work = Tool.of({ name: 'work', description: 'Runs work' })
      .input(S.Struct({}))
      .output(S.String)
      .emits([Work])
      .define(async ({ run, start }) => {
        await run(Work.make({ level: 1 }), { until: Worked });
        await start(Work.make({ level: 1 }));
        return 'ok';
      });
    const agents = ['first', 'second', 'third'].map((name) =>
      Agent.of(name)
        .listensTo([Go])
        .emits([Work])
        .tools(work)
        .logic(async ({ run, start, tools }) => {
          const [bound] = tools.toTools();
          for (;;) {
            await Promise.all([
              run(Work.make({ level: 1 }), { until: Worked }),
              start(Work.make({ level: 0 })),
              bound?.execute({}),
            ]);
          }
        }),
    );
    const worker = Agent.of('worker')
      .listensTo([Work])
      .emits([Work, Worked])
      .logic(async ({ triggerEvent, run, emit, complete }) => {
        const { level } = triggerEvent.payload;
        if (level > 0) await run(Work.make({ level: level - 1 }), { until: Worked });
        emit(Worked.make({}));
        complete();
      });
    const { go } = await startWatched([...agents, worker], { maxRuns: 40 });
    const { outcome, children, begun } = await go();

    expect(outcome).toMatchObject(overTheLimit(40));
    expect(children).toHaveLength(40);
    const byWhom = new Set(begun.map(({ parent }) => parent?.agentId));
    expect(byWhom).toEqual(new Set([undefined, 'first', 'second', 'third', 'worker']));
  });

  test('of a run below fails that one: who began it is told, and goes on', async () => {
    const lead = Agent.of('lead')
      .listensTo([Go])
      .emits([Work, Done])
      .logic(async ({ run, emit }) => {
        const error = await run(Work.make({ level: 1 }), { until: Worked, maxRuns: 3 }).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        expect(error).toBeInstanceOf(RunEndedError);
        emit(Done.make({ text: (error as Error).message }));
      });
    const worker = Agent.of('worker')
      .listensTo([Work])
      .emits([Work, Worked])
      .logic(async ({ run }) => void (await run(Work.make({ level: 2 }), { until: Worked })));
    const { go } = await startWatched([lead, worker]);
    const { outcome, children, stored } = await go();

    expect(outcome.status).toBe('completed');
    // The one it began, and three below that.
    expect(children).toHaveLength(4);
    expect(stored.find(({ name }) => name === 'done')?.payload).toEqual({
      text: expect.stringContaining('limit-exceeded): agent "worker": Run exceeded its maxRuns'),
    });
  });

  test('one that is refused for its id does not count, one that is over does', async () => {
    const lead = Agent.of('lead')
      .listensTo([Go])
      .emits([Work, Done])
      .logic(async ({ run, start, emit }) => {
        await run(Work.make({ level: 0 }), { until: Worked, runId: 'taken' });
        for (let i = 0; i < 5; i++) {
          await expect(start(Work.make({ level: 0 }), { runId: 'taken' })).rejects.toThrow('taken');
        }
        await run(Work.make({ level: 0 }), { until: Worked });
        emit(Done.make({ text: 'both' }));
      });
    const worker = Agent.of('worker')
      .listensTo([Work])
      .emits([Worked])
      .logic(async ({ emit }) => emit(Worked.make({})));
    const { go } = await startWatched([lead, worker]);

    expect((await go({ maxRuns: 2 })).outcome.status).toBe('completed');
  });

  test('is off with Infinity', async () => {
    const lead = Agent.of('lead')
      .listensTo([Go])
      .emits([Work, Done])
      .logic(async ({ run, emit }) => {
        for (let i = 0; i < 1_100; i += 100) {
          const some = Array.from({ length: 100 }, () =>
            run(Work.make({ level: 0 }), { until: Worked }),
          );
          await Promise.all(some);
        }
        emit(Done.make({ text: 'all' }));
      });
    const worker = Agent.of('worker')
      .listensTo([Work])
      .emits([Worked])
      .logic(async ({ emit }) => emit(Worked.make({})));
    const { go } = await startWatched([lead, worker], { maxRuns: Number.POSITIVE_INFINITY });
    const { outcome, children } = await go();

    expect(outcome.status).toBe('completed');
    expect(children).toHaveLength(1_100);
  });
});
