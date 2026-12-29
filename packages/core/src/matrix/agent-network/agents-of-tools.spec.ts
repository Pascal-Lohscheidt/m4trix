import { Effect, Schema as S } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { DependencyLayer } from '../dependency-layer.js';
import { type AgentToolCollection, type AnyToolDefinition, Tool } from '../tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { AgentNetwork, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName, type ConfiguredChannel } from './channel.js';
import { ChildRunEnded } from './child-run-ended.js';
import { createInMemoryTransport, type EventTransport } from './event-transport.js';
import { NoListenerError } from './run-errors.js';
import type { NetworkWiringError } from './wiring.js';

const text = S.Struct({ text: S.String });
const Asked = AgentNetworkEvent.of('asked', text);
const Answered = AgentNetworkEvent.of('answered', text);
const Job = AgentNetworkEvent.of('job', text);
const Progress = AgentNetworkEvent.of('progress', text, { transient: true });
const Done = AgentNetworkEvent.of('done', text);

/** An agent that does a job, with the tools it has. */
const workerWith = (name: string, ...tools: AnyToolDefinition[]) =>
  Agent.of(name)
    .listensTo([Job])
    .emits([Progress, Done])
    .tools(tools)
    .logic(async ({ emit, tools, triggerEvent }) => {
      const { text } = triggerEvent.payload;
      emit(Progress.make({ text }));
      for (const tool of tools.toTools()) await tool.execute({ text });
      emit(Done.make({ text: `${text}, done by ${name}` }));
    })
    .produce();

/** A tool whose work an agent of its own does. */
const toolOf = (name: string, agent: AnyAgent): AnyToolDefinition => {
  const tool = Tool.of({ name, description: 'Has a job done' })
    .input(text)
    .output(S.String)
    .emits([Job])
    .define(async ({ input, run }) => (await run(Job.make(input), { until: Done })).text);
  return { ...tool, agents: [agent] } as unknown as AnyToolDefinition;
};

/** An agent that asks all of its tools. */
const askerWith = (name: string, ...tools: AnyToolDefinition[]) =>
  Agent.of(name)
    .listensTo([Asked])
    .emits([Answered])
    .tools(tools)
    .logic(async ({ emit, tools, triggerEvent }) => {
      const all = tools.toTools().map((tool) => tool.execute(triggerEvent.payload));
      emit(Answered.make({ text: (await Promise.all(all)).join('; ') }));
    })
    .produce();

/** A transport that notes what is published where, in the words of whom. */
const noting = () => {
  const inner = createInMemoryTransport();
  const heard: string[] = [];
  const transport: EventTransport = {
    ...inner,
    publish: (channels, envelope) => {
      const { text } = envelope.payload as { text?: string };
      if (text) heard.push(`${channels.join('+') || '-'}: ${envelope.name} ${text}`);
      return inner.publish(channels, envelope);
    },
  };
  return { heard, transport };
};

const warn = vi.fn();
const quiet = { logger: { warn } };

const agentsOf = (network: AgentNetwork) => [...network.getAgentRegistrations().keys()];

describe('an agent that a tool brings', () => {
  test('is in the network without being registered, next to the agent that has the tool', async () => {
    const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(askerWith('asker', toolOf('work', workerWith('worker'))))
        .subscribe(mainChannel)
        .publishTo(client);
    }, quiet);

    expect(agentsOf(network)).toEqual(['asker', 'worker']);
    expect(warn).not.toHaveBeenCalled();
    const app = await network.start();
    const answer = await app.run(Asked.make({ text: 'Dig' }), { until: Answered });
    expect(answer.text).toBe('Dig, done by worker');
    await app.stop();
  });

  test('is there once, and publishes where the agent does that had it work', async () => {
    const outer = workerWith('outer', toolOf('dig', workerWith('inner')));
    const { heard, transport } = noting();
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, proxy, registerAgent }) => {
        for (const name of ['front', 'back']) {
          const agent = Agent.of(name)
            .listensTo([Asked])
            .emits([Answered])
            .tools([toolOf('work', outer)])
            .logic(async ({ emit, tools, triggerEvent }) => {
              if (triggerEvent.payload.text !== name) return;
              const [work] = tools.toTools();
              emit(Answered.make({ text: String(await work?.execute({ text: name })) }));
            });
          const channel = createChannel(`of-${name}`).proxy(proxy.sse());
          registerAgent(agent).subscribe(mainChannel).publishTo(channel);
        }
      },
      { ...quiet, transport },
    );
    expect(agentsOf(network)).toEqual(['front', 'back', 'outer', 'inner']);
    expect(network.validate()).toEqual({ errors: [], warnings: [] });

    const app = await network.start();
    for (const name of ['front', 'back']) {
      heard.length = 0;
      await app.run(Asked.make({ text: name }), { until: Answered });
      expect(heard.filter((line) => !/: (asked|job) /.test(line))).toEqual([
        `of-${name}: progress ${name}`,
        `of-${name}: progress ${name}`,
        `of-${name}: done ${name}, done by inner`,
        `of-${name}: done ${name}, done by outer`,
        `of-${name}: answered ${name}, done by outer`,
      ]);
    }
    await app.stop();
  });

  test('may have a tool that brings the agent it was brought by', () => {
    const agents: AnyAgent[] = [];
    const back = { ...toolOf('back', workerWith('never')), agents } as AnyToolDefinition;
    const inner = workerWith('inner', back);
    const outer = workerWith('outer', toolOf('dig', inner));
    agents.push(outer);
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(askerWith('asker', toolOf('work', outer)))
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    }, quiet);

    expect(agentsOf(network)).toEqual(['asker', 'outer', 'inner']);
  });

  test('may be one that was not made with Agent.of', () => {
    const worker = workerWith('worker');
    const own: AnyAgent = {
      getId: () => 'own',
      getListensTo: () => worker.getListensTo(),
      getListensToEvents: () => worker.getListensToEvents(),
      invoke: (options) => worker.invoke(options as never),
    };
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(askerWith('asker', toolOf('work', own)))
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    }, quiet);

    expect(agentsOf(network)).toEqual(['asker', 'own']);
  });

  test('publishes nowhere when the agent that had it work does not', async () => {
    const silent = Agent.of('silent')
      .listensTo([Asked])
      .tools([toolOf('work', workerWith('worker'))])
      .logic(async ({ complete, tools, triggerEvent }) => {
        await tools.toTools()[0]?.execute(triggerEvent.payload);
        complete();
      });
    const { heard, transport } = noting();
    const network = AgentNetwork.setup(
      ({ mainChannel, registerAgent }) => {
        registerAgent(silent).subscribe(mainChannel);
      },
      { ...quiet, transport },
    );
    expect(network.validate()).toEqual({ errors: [], warnings: [] });

    const app = await network.start();
    const run = await app.start(Asked.make({ text: 'Dig' }));
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect(heard).toContain('-: done Dig, done by worker');
    await app.stop();
  });

  test('changes no channel: what those of the agent do not carry stays in the store', async () => {
    const { heard, transport } = noting();
    const channels: ConfiguredChannel[] = [];
    const network = AgentNetwork.setup(
      ({ mainChannel, createChannel, registerAgent }) => {
        const client = createChannel('client').events([Answered, Progress]);
        channels.push(mainChannel.events([Asked]), client);
        registerAgent(askerWith('asker', toolOf('work', workerWith('worker'))))
          .subscribe(mainChannel)
          .publishTo(client);
      },
      { ...quiet, transport },
    );
    expect(network.validate()).toEqual({ errors: [], warnings: [] });
    expect(channels.map((channel) => channel.getEvents())).toEqual([[Asked], [Answered, Progress]]);

    const app = await network.start();
    const answer = await app.run(Asked.make({ text: 'Dig' }), { until: Answered });
    expect(answer.text).toBe('Dig, done by worker');
    expect(heard.filter((line) => !line.startsWith('main'))).toEqual([
      'm4trix:tasks.worker: job Dig',
      'client: progress Dig',
      '-: done Dig, done by worker',
      'client: answered Dig, done by worker',
    ]);
    await app.stop();
  });

  test('does not hide what is wrong with the channels of the others', () => {
    const problemsOf = (...tools: AnyToolDefinition[]) => {
      const agent = Agent.of('asker')
        .listensTo([Asked])
        .emits([Progress, Done])
        .tools(tools)
        .logic(async () => {});
      try {
        AgentNetwork.setup(({ mainChannel, registerAgent }) => {
          mainChannel.events([Asked]);
          registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
        }, quiet);
      } catch (error) {
        return (error as NetworkWiringError).errors.map(({ code, event }) => [code, event]);
      }
      return [];
    };

    expect(problemsOf()).toEqual([
      ['emit-not-accepted', 'progress'],
      ['emit-not-accepted', 'done'],
    ]);
    expect(problemsOf(toolOf('work', workerWith('worker')))).toEqual(problemsOf());
  });

  test('gets the work of its tool, and of nobody else', async () => {
    const done: string[] = [];
    const takesJobs = (name: string) =>
      Agent.of(name)
        .listensTo([Job])
        .emits([Done])
        .logic(async ({ emit, triggerEvent }) => {
          const { text } = triggerEvent.payload;
          done.push(`${name}: ${text}`);
          emit(Done.make({ text }));
        })
        .produce();
    const dig = toolOf('dig', takesJobs('digger'));
    const paint = toolOf('paint', takesJobs('painter'));
    const boss = Agent.of('boss')
      .listensTo([Asked])
      .emits([Job, Answered])
      .tools([dig, paint])
      .logic(async ({ emit, run, tools }) => {
        await tools.get(dig).execute({ text: 'a hole' });
        await tools.get(paint).execute({ text: 'a wall' });
        await run(Job.make({ text: 'whatever' }), { until: Done });
        emit(Answered.make({ text: 'All done' }));
      });
    const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      for (const agent of [boss, takesJobs('helper')]) {
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      }
    }, quiet).start();
    await app.run(Asked.make({ text: 'Go' }), { until: Answered });
    await app.run(Job.make({ text: 'from outside' }), { until: Done });
    await app.stop();

    expect(done).toEqual([
      'digger: a hole',
      'painter: a wall',
      'helper: whatever',
      'helper: from outside',
    ]);
  });

  test('is unknown to those who publish or start something from outside', async () => {
    const work = vi.fn();
    const worker = Agent.of('worker').listensTo([Job]).logic(work).produce();
    const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(askerWith('asker', toolOf('work', worker)))
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    }, quiet).start();
    const job = Job.makeBound({ runId: 'outside', contextId: 'c' }, { text: 'Dig' });

    await expect(app.start(Job.make({ text: 'Dig' }))).rejects.toBeInstanceOf(NoListenerError);
    await Effect.runPromise(app.plane.publish(ChannelName('main'), job));
    await app.stop();
    expect(work).not.toHaveBeenCalled();
  });

  test('is heard by those who listen where the agent publishes that had it work', async () => {
    const heard: string[] = [];
    const listener = Agent.of('listener')
      .listensTo([Progress])
      .logic(async ({ triggerEvent }) => {
        heard.push(triggerEvent.payload.text);
      });
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
      const log = createChannel('log');
      registerAgent(askerWith('asker', toolOf('work', workerWith('worker'))))
        .subscribe(mainChannel)
        .publishTo(mainChannel)
        .publishTo(log);
      registerAgent(listener).subscribe(log);
    }, quiet);
    expect(network.validate()).toEqual({ errors: [], warnings: [] });

    const app = await network.start();
    await app.run(Asked.make({ text: 'Dig' }), { until: Answered });
    await app.stop();
    expect(heard).toEqual(['Dig']);
  });

  test('is told when a run is over that it started, not when others have started one', async () => {
    const Errand = AgentNetworkEvent.of('errand', text);
    const told: string[] = [];
    const manager = Agent.of('manager')
      .listensTo([Job, ChildRunEnded])
      .emits([Errand, Done])
      .logic(async ({ emit, start, triggerEvent }) => {
        if (triggerEvent.name === Job.name) {
          await start(Errand.make({ text: 'of the manager' }));
          return;
        }
        told.push((triggerEvent.payload as typeof ChildRunEnded.payload.Type).agentId);
        emit(Done.make({ text: 'managed' }));
      })
      .produce();
    const work = toolOf('work', manager);
    const asker = Agent.of('asker')
      .listensTo([Asked])
      .emits([Errand, Answered])
      .tools([work])
      .logic(async ({ emit, start, tools }) => {
        await (await start(Errand.make({ text: 'of the asker' }))).outcome();
        emit(Answered.make({ text: String(await tools.get(work).execute({ text: 'Manage' })) }));
      });
    const runner = Agent.of('runner')
      .listensTo([Errand])
      .logic(async ({ complete }) => complete());
    const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(asker).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(runner).subscribe(mainChannel);
    }, quiet).start();

    const answer = await app.run(Asked.make({ text: 'Go' }), { until: Answered });
    await app.stop();
    expect(answer.text).toBe('managed');
    expect(told).toEqual(['manager']);
  });

  test('gets its work and publishes as registered when somebody did that', async () => {
    const worker = workerWith('worker');
    for (const isFirst of [true, false]) {
      const { heard, transport } = noting();
      const network = AgentNetwork.setup(
        ({ mainChannel, createChannel, proxy, registerAgent }) => {
          const jobs = createChannel('jobs').proxy(proxy.sse());
          const register = () => registerAgent(worker).publishTo(jobs);
          if (isFirst) register();
          registerAgent(askerWith('asker', toolOf('work', worker)))
            .subscribe(mainChannel)
            .publishTo(mainChannel);
          if (!isFirst) register();
        },
        { ...quiet, transport },
      );
      expect(network.validate()).toEqual({ errors: [], warnings: [] });

      const app = await network.start();
      await app.run(Asked.make({ text: 'Dig' }), { until: Answered });
      expect(heard).toContain('jobs: done Dig, done by worker');
      await app.stop();
    }
  });

  test('cannot have the name of another one', () => {
    const setup = (...agents: AnyAgent[]) =>
      AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        for (const agent of agents) registerAgent(agent).subscribe(mainChannel);
      }, quiet);
    const one = toolOf('work', workerWith('worker'));
    const other = toolOf('work', workerWith('worker'));

    expect(() => setup(askerWith('a', one), askerWith('b', other))).toThrow(
      'AgentNetwork.setup: the tools of agent "b" bring an agent "worker", but the network has ' +
        'another one of that name. Names are unique in a network: rename one of them, or give ' +
        'both agents the same tool if it is meant to be one.',
    );
    expect(() => setup(askerWith('worker', one))).toThrow('the tools of agent "worker" bring');
  });

  test('has its layers asked for by the tool that brings it', () => {
    const Db = DependencyLayer.of({ name: 'Db' }).define<{ find(): string }>();
    const worker = Agent.of('worker')
      .listensTo([Job])
      .dependsOn(Db)
      .logic(async () => {})
      .produce();
    const setup = (tool: AnyToolDefinition) =>
      AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(askerWith('asker', tool)).subscribe(mainChannel);
      }, quiet);

    expect(() => setup(toolOf('work', worker))).toThrow(/worker.*Db/s);
  });
});

describe('a tool that brings an agent, added during a run', () => {
  const worker = workerWith('worker');
  const work = toolOf('work', worker);
  /**
   * What comes of adding `more` in an agent that declares `emits`, when the network has the agents of
   * `known`, tools of another one, and those `registered` by hand.
   */
  const running = async (
    more: Parameters<AgentToolCollection['with']>[0],
    {
      emits = [],
      known = [],
      registered = [],
    }: { emits?: Array<typeof Job>; known?: AnyToolDefinition[]; registered?: AnyAgent[] } = {},
  ) => {
    const agent = Agent.of('late')
      .listensTo([Asked])
      .emits([Answered, ...emits])
      .logic(async ({ emit, tools, triggerEvent }) => {
        const [tool] = (await tools.with(more)).toTools();
        const text = String(await tool?.execute(triggerEvent.payload));
        emit(Answered.make({ text }));
      })
      .produce();
    const other = Agent.of('other')
      .listensTo([Progress])
      .tools(known)
      .logic(async () => {});
    const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(other).subscribe(mainChannel);
      for (const one of registered) registerAgent(one);
    }, quiet).start();
    const run = await app.start(Asked.make({ text: 'Dig' }), { until: Answered });
    const outcome = await run.outcome();
    await app.stop();
    return outcome;
  };
  const failure = (message: string) => ({
    status: 'failed',
    error: { message: expect.stringContaining(message) },
  });

  test('is refused with what to do: the network cannot know the agent any more', async () => {
    const expected = failure(
      'brings the agent "worker", which this network does not know. Put it into the .tools() of ' +
        'the agent, or into a list of tools (not a function) for toolSearch, codeTool or LoopAgent',
    );

    for (const more of [[work], [toolSearch({ tools: [work] })]]) {
      expect(await running(more)).toMatchObject(expected);
      // Else a model would be told that nobody listens to it.
      expect(await running(more, { emits: [Job] })).toMatchObject(expected);
    }
  });

  test('works when the network knows the agent, once its event is declared', async () => {
    expect(await running([work], { known: [work] })).toMatchObject(
      failure('Tool "work" emits "job": declare it on the agent with .emits()'),
    );
    for (const network of [{ known: [work] }, { registered: [worker] }]) {
      expect(await running([work], { ...network, emits: [Job] })).toMatchObject({
        status: 'completed',
      });
    }
  });
});

describe('Agent.getAgents', () => {
  test('has each agent of its tools once', () => {
    const worker = workerWith('worker');
    const asker = askerWith('asker', toolOf('a', worker), toolOf('b', worker));

    expect(asker.getAgents()).toEqual([worker]);
    expect(worker.getAgents()).toEqual([]);
  });
});
