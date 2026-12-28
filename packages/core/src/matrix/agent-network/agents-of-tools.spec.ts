import { Schema as S } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { DependencyLayer } from '../dependency-layer.js';
import { type AgentToolCollection, type AnyToolDefinition, Tool } from '../tool.js';
import { toolSearch } from '../tool-sources/tool-search.js';
import { AgentNetwork, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';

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
    .logic(async ({ emit, triggerEvent }) => {
      emit(Progress.make({ text: name }));
      emit(Done.make({ text: `${triggerEvent.payload.text}, done by ${name}` }));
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

const warn = vi.fn();
const quiet = { logger: { warn } };

const registered = (network: AgentNetwork) =>
  Object.fromEntries(
    [...network.getAgentRegistrations()].map(([id, { subscribedTo, publishesTo }]) => [
      id,
      {
        subscribedTo: subscribedTo.map(({ name }) => name),
        publishesTo: publishesTo.map(({ name }) => name),
      },
    ]),
  );

describe('an agent that a tool brings', () => {
  test('is in the network without being registered, next to the agent that has the tool', async () => {
    const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
      const client = createChannel('client').proxy(proxy.sse());
      registerAgent(askerWith('asker', toolOf('work', workerWith('worker'))))
        .subscribe(mainChannel)
        .publishTo(client);
    }, quiet);

    expect(registered(network)).toEqual({
      asker: { subscribedTo: ['main'], publishesTo: ['client'] },
      worker: { subscribedTo: ['main'], publishesTo: ['client'] },
    });
    expect(warn).not.toHaveBeenCalled();
    const app = await network.start();
    const answer = await app.run(Asked.make({ text: 'Dig' }), { until: Answered });
    expect(answer.text).toBe('Dig, done by worker');
    await app.stop();
  });

  test('is there once when several have it, and publishes where all of them do', () => {
    const inner = workerWith('inner');
    const outer = workerWith('outer', toolOf('dig', inner));
    const network = AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
      const [a, b] = ['a', 'b'].map((name) => createChannel(name).proxy(proxy.sse()));
      registerAgent(askerWith('one', toolOf('work', outer), toolOf('dig', inner)))
        .subscribe(mainChannel)
        .publishTo(a as never);
      registerAgent(askerWith('two', toolOf('work', outer)))
        .subscribe(mainChannel)
        .publishTo(b as never);
    }, quiet);

    expect(registered(network)).toMatchObject({
      outer: { subscribedTo: ['main'], publishesTo: ['a', 'b'] },
      inner: { subscribedTo: ['main'], publishesTo: ['a', 'b'] },
    });
    expect(network.validate()).toEqual({ errors: [], warnings: [] });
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

    expect(Object.keys(registered(network))).toEqual(['asker', 'outer', 'inner']);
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

    expect(registered(network).own).toEqual({ subscribedTo: ['main'], publishesTo: ['main'] });
  });

  test('publishes on the main channel when the agent that has the tool publishes nowhere', () => {
    const silent = Agent.of('silent')
      .listensTo([Asked])
      .tools([toolOf('work', workerWith('worker'))])
      .logic(async () => {});
    const network = AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(silent).subscribe(mainChannel);
    }, quiet);

    expect(registered(network).worker).toEqual({ subscribedTo: ['main'], publishesTo: ['main'] });
    expect(network.validate()).toEqual({ errors: [], warnings: [] });
  });

  test('gets through channels that say which events they carry', async () => {
    const network = AgentNetwork.setup(({ mainChannel, createChannel, registerAgent }) => {
      mainChannel.events([Asked]);
      const client = createChannel('client').events([Answered]);
      registerAgent(askerWith('asker', toolOf('work', workerWith('worker'))))
        .subscribe(mainChannel)
        .publishTo(client);
    }, quiet);

    expect(network.validate()).toEqual({ errors: [], warnings: [] });
    const app = await network.start();
    const answer = await app.run(Asked.make({ text: 'Dig' }), { until: Answered });
    expect(answer.text).toBe('Dig, done by worker');
    await app.stop();
  });

  test('stays as it was registered when somebody did', () => {
    const worker = workerWith('worker');
    const setup = (isFirst: boolean) =>
      AgentNetwork.setup(({ mainChannel, createChannel, proxy, registerAgent }) => {
        const jobs = createChannel('jobs').proxy(proxy.sse());
        const register = () =>
          registerAgent(worker).subscribe(mainChannel).subscribe(jobs).publishTo(jobs);
        if (isFirst) register();
        registerAgent(askerWith('asker', toolOf('work', worker)))
          .subscribe(mainChannel)
          .publishTo(mainChannel);
        if (!isFirst) register();
      }, quiet);

    for (const isFirst of [true, false]) {
      expect(registered(setup(isFirst)).worker).toEqual({
        subscribedTo: ['main', 'jobs'],
        publishesTo: ['jobs'],
      });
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
  const work = toolOf('work', workerWith('worker'));
  const running = async (more: Parameters<AgentToolCollection['with']>[0]) => {
    const agent = Agent.of('late')
      .listensTo([Asked])
      .emits([Answered])
      .logic(async ({ tools }) => {
        await tools.with(more);
      })
      .produce();
    const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    }, quiet).start();
    const run = await app.start(Asked.make({ text: 'Dig' }), { until: Answered });
    const outcome = await run.outcome();
    await app.stop();
    return outcome;
  };

  test('is refused with what to do: the network cannot know the agent any more', async () => {
    const expected =
      'brings the agent "worker", which this network does not know. Put it into the .tools() of ' +
      'the agent, or into a list of tools (not a function) for toolSearch, codeTool or LoopAgent';

    for (const more of [[work], [toolSearch({ tools: [work] })]]) {
      expect(await running(more)).toMatchObject({
        status: 'failed',
        error: { message: expect.stringContaining(expected) },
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
