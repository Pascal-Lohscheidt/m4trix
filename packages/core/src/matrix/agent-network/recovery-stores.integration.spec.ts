// @vitest-environment node
import { Schema as S } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from '../agent.js';
import { DependencyLayer } from '../dependency-layer.js';
import { Tool } from '../tool.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { type Deployed, deployment, type ProcessOptions } from './recovery.spec-helper.js';
import { unique } from './stores/contract-fixtures.js';
import { sharedStores } from './stores/shared-stores.spec-helper.js';

/**
 * What a crash must not do, in short, for each store that several processes can have, and with a real
 * clock. All that may go wrong is tested with the one in memory.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({ job: S.String }));
const Msg = AgentNetworkEvent.of('msg', S.Struct({ text: S.String }));
const Said = AgentNetworkEvent.of('said', S.Struct({ to: S.String }));
const Done = AgentNetworkEvent.of('done', S.Struct({ by: S.String }));

const forever = () => new Promise<never>(() => {});
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe.each(sharedStores)('a run that is carried on, with a store %s', (_, create) => {
  let shared: ReturnType<typeof create>;
  beforeAll(async () => {
    shared = create();
    await shared.setUp?.();
  }, 60_000);
  afterAll(async () => shared.close?.());

  type Server = Awaited<ReturnType<ReturnType<typeof deployment>['start']>>;
  const all: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      all.splice(0).map((server) => {
        server.resume();
        return server.app.stop();
      }),
    );
  });

  function open() {
    const servers = deployment(shared.store);
    const setup = { name: unique('network'), lease: '1 second' } as const;
    const id = unique('run');
    return {
      ...servers,
      id,
      start: async (agents: Deployed, { start, ...options }: ProcessOptions = {}) => {
        const { recovery = {} } = start ?? {};
        const server = await servers.start(agents, {
          ...{ ...setup, ...options },
          start: { ...start, recovery: recovery && { poll: '50 millis', ...recovery } },
        });
        all.push(server);
        return server;
      },
      statusOf: async (run: string, principalId?: string) => {
        const { open: isOpen, result } = (await servers.record(run, run, principalId)) ?? {};
        return isOpen ? 'open' : (result as { status: string } | undefined)?.status;
      },
    };
  }
  const soon = { timeout: 20_000 };

  it('tells an agent the same again', async () => {
    const { id, start, statusOf, events } = open();
    const heard: string[][] = [];
    const agents = (work: () => Promise<void>) => [
      Agent.of('sender')
        .listensTo([Go])
        .emits([Msg])
        .logic(async ({ emit }) => {
          for (const text of ['zero', 'one', 'two']) emit(Msg.make({ text }));
          await sleep(100);
          emit(Msg.make({ text: 'later' }));
        }),
      Agent.of('clerk')
        .listensTo([Msg])
        .emits([Said])
        .logic(async ({ inbox, triggerEvent, emit, once }) => {
          while (triggerEvent.payload.text === 'zero' && !inbox.has()) await sleep(5);
          await sleep(20);
          const texts = inbox.take().map(({ payload }) => payload.text);
          heard.push([triggerEvent.payload.text, ...texts]);
          for (const to of texts) emit(Said.make({ to }));
          await once('save', work);
        }),
    ];
    const first = await start(agents(forever));
    await first.app.start(Go.make({ job: '' }), { contextId: id, runId: id });
    const named = async (its: string) => (await events(id)).filter(({ name }) => name === its);
    await expect.poll(() => named('said'), soon).toHaveLength(2);
    await expect.poll(() => named('msg'), soon).toHaveLength(4);
    await sleep(50);
    first.kill();
    await start(agents(async () => {}));
    await expect.poll(() => statusOf(id), soon).toBe('completed');
    const once = ['zero', 'one', 'two'];
    expect(heard).toEqual([once, once, ['later']]);
    expect((await named('said')).map(({ payload }) => payload)).toEqual([
      { to: 'one' },
      { to: 'two' },
    ]);
  }, 30_000);

  it('does not wait for the trouble of another user, and has the claims of its own', async () => {
    const { id, start, statusOf, events } = open();
    const Files = DependencyLayer.of({ name: 'Files' }).define<{
      first(tenant: unknown): Promise<string>;
    }>();
    const network = (work: () => Promise<void> | void) => (options: object) =>
      AgentNetwork.dependsOn(Files).setup(({ mainChannel, registerAgent, endsOn }) => {
        const reader = Agent.of('reader')
          .listensTo([Go])
          .emits([Done])
          .dependsOn(Files)
          .logic(async ({ principal, layers, emit }) => {
            await work();
            emit(Done.make({ by: await layers.Files.first(principal?.tenant) }));
          });
        registerAgent(reader).subscribe(mainChannel).publishTo(mainChannel);
        endsOn(Done);
      }, options) as unknown as AgentNetwork<never>;
    const layers = { Files: Files.make({ first: async (tenant) => `file of ${tenant}` }) };
    const [ada, bob, eve] = ['ada', 'bob', 'eve'].map((name) => `${name}-${id}`) as [
      string,
      string,
      string,
    ];

    /** Begins a run for each of them, in a server that crashes then. */
    const crashWith = async (users: readonly string[]) => {
      const server = await start(network(forever), {
        start: { layers, recovery: false } as object,
      });
      for (const user of users) {
        const principal = { id: user, tenant: `of ${user}` };
        await server.app.start(Go.make({ job: '' }), { contextId: user, runId: user, principal });
      }
      await sleep(50);
      server.kill();
    };
    await crashWith([ada, bob]);
    const principal = (user: string) =>
      user === ada ? forever() : Promise.resolve({ id: user, tenant: `of ${user}` });
    const isNow = network(() => {});
    await start(isNow, { start: { layers, recovery: { principal } } as object });
    for (const user of [bob, eve]) {
      // One that is found while the first one still has trouble.
      if (user === eve) await crashWith([eve]);
      await expect.poll(() => statusOf(user, user), { timeout: 5_000 }).toBe('completed');
      const done = (await events(user, user)).find(({ name }) => name === 'done');
      expect(done?.payload).toEqual({ by: `file of of ${user}` });
    }
    expect(await statusOf(ada, ada)).toBe('open');
  }, 30_000);

  it('is not taken down by one that crashes each server', async () => {
    const { id, start, statusOf, events } = open();
    const [healthy, poison] = [`${id}-healthy`, `${id}-poison`];
    let isOver = false;
    let crashes = 0;
    const serve = async (): Promise<Server> => {
      let server: Server | undefined;
      const worker = Agent.of('worker')
        .listensTo([Go])
        .emits([Said, Done])
        .logic(async ({ triggerEvent, emit, once }) => {
          if (triggerEvent.payload.job === 'poison') {
            await sleep(100);
            crashes++;
            server?.kill();
            return forever();
          }
          // Longer than the other one leaves it: it only comes to its end when it is alone.
          await once('ask the model', () => sleep(400));
          emit(Done.make({ by: 'worker' }));
        });
      server = await start([worker]);
      return server;
    };
    const first = await serve();
    for (const job of ['poison', 'healthy']) {
      const run = `${id}-${job}`;
      await first.app.start(Go.make({ job }), { contextId: run, runId: run });
    }
    const keepUp = (async () => {
      for (let server = first; !isOver; await sleep(20))
        if (server.isDead()) server = await serve();
    })();
    try {
      await expect.poll(() => statusOf(poison), soon).toBe('failed');
      await expect.poll(() => statusOf(healthy), soon).toBe('completed');
    } finally {
      isOver = true;
      await keepUp;
    }
    expect(crashes).toBe(3);
    expect((await events(poison)).at(-1)?.payload).toMatchObject({ error: { kind: 'abandoned' } });
  }, 60_000);

  it('goes on with what its tools had begun', async () => {
    const { id, start, statusOf, log, events } = open();
    const Dig = AgentNetworkEvent.of('dig', S.Struct({ job: S.String }));
    const Dug = AgentNetworkEvent.of('dug', S.Struct({ job: S.String }));
    const digs: string[] = [];
    const agents = (work: (job: string) => Promise<void> | void) => {
      const hire = Tool.of({ name: 'hire', description: 'Hires a digger' })
        .input(S.Struct({ job: S.String, isAside: S.Boolean }))
        .emits([Dig])
        .define(async ({ input: { job, isAside }, run, start: begin }) => {
          const place = { contextId: `${id}-${job}` };
          if (isAside) return void (await begin(Dig.make({ job }), { ...place, detached: true }));
          await run(Dig.make({ job }), { ...place, until: Dug });
        });
      return [
        Agent.of('boss')
          .listensTo([Go])
          .emits([Done])
          .tools([hire])
          .logic(async ({ tools, emit }) => {
            // One call with an id, one without, and one that nobody waits for.
            await Promise.all([
              tools.get(hire).execute({ job: 'a', isAside: false }, { toolCallId: 'call-a' }),
              tools.get(hire).execute({ job: 'b', isAside: false }),
              tools.get(hire).execute({ job: 'c', isAside: true }, { toolCallId: 'call-c' }),
            ]);
            emit(Done.make({ by: 'boss' }));
          }),
        Agent.of('digger')
          .listensTo([Dig])
          .emits([Dug])
          .logic(async ({ triggerEvent: { payload }, emit }) => {
            digs.push(payload.job);
            await work(payload.job);
            emit(Dug.make(payload));
          }),
      ];
    };
    const first = await start(agents((job) => (job === 'a' ? undefined : forever())));
    await first.app.start(Go.make({ job: '' }), { contextId: id, runId: id });
    await expect.poll(() => log(`${id}-a`), soon).toContain('run.completed');
    await expect.poll(() => [...digs].sort(), soon).toEqual(['a', 'b', 'c']);
    await sleep(50);
    first.kill();
    await start(agents(() => {}));
    await expect.poll(() => statusOf(id), soon).toBe('completed');
    await expect.poll(() => log(`${id}-c`), soon).toContain('run.completed');
    // `a` was done, the others were at work.
    expect(digs.sort()).toEqual(['a', 'b', 'b', 'c', 'c']);
    for (const job of ['a', 'b', 'c']) {
      const names = (await log(`${id}-${job}`)).filter((name) => name !== 'run.recovered');
      expect(names).toEqual(['dig', 'dug', 'run.completed']);
    }
    const begun = (await events(id)).filter(({ name }) => name === 'm4trix:child.started');
    expect(begun).toHaveLength(3);
  }, 30_000);
});
