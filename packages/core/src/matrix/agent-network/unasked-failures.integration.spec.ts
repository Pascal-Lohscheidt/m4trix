import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { NetworkLogger } from '../logger.js';
import { type AnyToolDefinition, Tool } from '../tool.js';
import { noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetwork, type AgentNetworkSetupOptions, type AnyAgent } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { RunHandle } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * `app.start` and `ctx.start` do not reject for a run that fails later: how it ended is what its
 * handle is asked for. Like a rejection that nobody handles, a failure that nobody asks about is
 * logged, or it would be lost.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Work = AgentNetworkEvent.of('work', S.Struct({ gate: S.String }));
const Part = AgentNetworkEvent.of('part', S.Struct({}));
const Tick = AgentNetworkEvent.of('tick', S.Struct({}), { transient: true });

const failure = new Error('401: sk-123 is no key');

type LogError = Required<NetworkLogger>['error'];
let error: ReturnType<typeof vi.fn<LogError>>;
let app: RunningNetwork;
/** The runs that are over, up to the end of their traces. */
let over: Set<string>;
let gates: Map<string, { readonly opened: Promise<void>; readonly open: () => void }>;

beforeEach(() => {
  error = vi.fn<LogError>();
  over = new Set();
  gates = new Map();
});
afterEach(() => app?.stop());

const gate = (name: string) => {
  const known = gates.get(name);
  if (known) return known;
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  gates.set(name, { opened, open });
  return { opened, open };
};

/** What `leader` begins, when it begins one run. */
const childIds = { runId: 'child', contextId: 'its own' };

const delegate = Tool.of({ name: 'delegate', description: 'Has it done' })
  .emits([Work])
  .define(async ({ start }) => {
    await start(Work.make({ gate: 'a' }), childIds);
  });

const leader = Agent.of('leader').listensTo([Go, Tick]).emits([Work, Tick]).tools([delegate]);
type LeadLogic = Parameters<typeof leader.logic>[0];

/** `worker` says something, waits at the gate that its task names, and fails. */
const worker = Agent.of('worker')
  .listensTo([Work])
  .emits([Part])
  .logic(async ({ emit, triggerEvent }) => {
    emit(Part.make({}));
    await gate(triggerEvent.payload.gate).opened;
    throw failure;
  });

const watcher = (told: (status: string) => void) =>
  Agent.of('watcher')
    .listensTo([ChildRunEnded])
    .emits([])
    .logic(async ({ triggerEvent }) => told(triggerEvent.payload.status));

async function begin(
  lead: LeadLogic = async () => {},
  {
    told,
    other,
    ...options
  }: AgentNetworkSetupOptions & {
    readonly told?: (status: string) => void;
    readonly other?: AnyAgent;
  } = {},
): Promise<RunningNetwork> {
  app = await AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      registerAgent(leader.logic(lead)).subscribe(mainChannel).publishTo(mainChannel);
      registerAgent(worker).subscribe(mainChannel).publishTo(mainChannel);
      if (told) registerAgent(watcher(told)).subscribe(mainChannel);
      if (other) registerAgent(other).subscribe(mainChannel);
    },
    {
      logger: { warn: () => {}, error },
      networkTracer: {
        ...noopNetworkTracer,
        onRunEnd: async ({ runId }) => {
          over.add(runId);
        },
      },
      ...options,
    },
  ).start();
  return app;
}

const eventsOf = async <E>(events: AsyncIterable<E>): Promise<E[]> => {
  const all: E[] = [];
  for await (const event of events) all.push(event);
  return all;
};

const isOver = (runId: string): Promise<void> =>
  vi.waitFor(() => expect(over).toContain(runId), { interval: 1 });

/** Time for everything that would follow by itself. */
const aWhile = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** That the failure of the worker in the run `runId` was logged, and nothing else. */
const expectLogged = (run: { runId: string; contextId: string }): void =>
  expect(error).toHaveBeenCalledExactlyOnceWith(
    `[m4trix] run ${run.runId} failed (agent-error) in agent "worker", and nobody has asked for its outcome:`,
    failure,
    { ...run, agentId: 'worker', kind: 'agent-error' },
  );

const ids = { runId: 'r', contextId: 'c' };

describe('app.start: a failure is logged that nobody has asked about', () => {
  test('when the run ends', async () => {
    await begin();
    const run = await app.start(Work.make({ gate: 'a' }), ids);
    expect(error).not.toHaveBeenCalled();
    gate('a').open();
    await isOver('r');
    expectLogged(ids);

    // Who asks later is told all the same, and it is not logged again.
    expect(await run.outcome()).toMatchObject({ status: 'failed', error: failure });
    await app.stop();
    expectLogged(ids);
  });

  test('by the time app.stop() is done', async () => {
    await begin();
    await app.start(Work.make({ gate: 'a' }), ids);
    gate('a').open();
    await app.stop({ drain: '5 seconds' });
    expectLogged(ids);
  });

  test('once who reads some of its events is through', async () => {
    await begin();
    const run = await app.start(Work.make({ gate: 'a' }), ids);
    const names: string[] = [];
    for await (const { name } of run.events([Part])) {
      names.push(name);
      gate('a').open();
      await isOver('r');
      await aWhile();
      // The loop has not come to its end, and may be followed by a question.
      expect(error).not.toHaveBeenCalled();
    }
    expect(names).toEqual(['part']);
    await vi.waitFor(() => expectLogged(ids));
  });

  test('when who read all of its events left before the last one', async () => {
    await begin();
    const run = await app.start(Work.make({ gate: 'a' }), ids);
    for await (const { name } of run.events()) if (name === 'part') break;
    gate('a').open();
    await isOver('r');
    expectLogged(ids);
  });

  describe('of a run that is over before its event is stored', () => {
    const slow = () => {
      const store = createInMemoryNetworkStore();
      const append: typeof store.append = async (...args) => {
        await aWhile();
        return store.append(...args);
      };
      return begin(undefined, { store: { ...store, append } });
    };

    test('logged', async () => {
      await slow();
      await app.start(Work.make({ gate: 'a' }), { ...ids, maxDuration: 1 });
      await vi.waitFor(() => expect(error).toHaveBeenCalled());
      expect(error).toHaveBeenCalledExactlyOnceWith(
        '[m4trix] run r failed (max-duration), and nobody has asked for its outcome:',
        expect.objectContaining({ kind: 'max-duration' }),
        { ...ids, kind: 'max-duration' },
      );
    });

    test('not logged when it is asked as soon as there is a handle', async () => {
      await slow();
      const run = await app.start(Work.make({ gate: 'a' }), { ...ids, maxDuration: 1 });
      expect(await run.outcome()).toMatchObject({ status: 'failed' });
      await app.stop();
      expect(error).not.toHaveBeenCalled();
    });
  });
});

describe('app.start: a failure is not logged that somebody', () => {
  type Ask = (run: RunHandle) => Promise<unknown>;
  const askers: Array<[string, Ask]> = [
    ['has asked for', (run) => run.outcome()],
    ['reads in its events', async (run) => (await eventsOf(run.events())).at(-1)],
    [
      'reads in its events, with those of child runs',
      async (run) => (await eventsOf(run.events({ children: true }))).at(-1),
    ],
    [
      'asks for after reading some of its events',
      async (run) => {
        await eventsOf(run.events([Part]));
        return run.outcome();
      },
    ],
    [
      'asks for while others only read some of its events',
      async (run) => {
        const parts = eventsOf(run.events([Part]));
        const outcome = await run.outcome();
        await parts;
        return outcome;
      },
    ],
  ];

  test.each(askers)('%s', async (_, ask) => {
    await begin();
    const asking = ask(await app.start(Work.make({ gate: 'a' }), ids));
    gate('a').open();
    expect(await asking).toMatchObject({ payload: { error: { message: failure.message } } });
    await app.stop();
    await aWhile();
    expect(error).not.toHaveBeenCalled();
  });

  test('nor one of a run that did not fail, or did not begin', async () => {
    await begin();
    const cancelled = await app.start(Work.make({ gate: 'a' }), ids);
    await expect(app.start(Work.make({ gate: 'b' }), ids)).rejects.toThrow('"r"');
    await cancelled.cancel();
    await app.start(Go.make({}));
    await app.start(Work.make({ gate: 'c' }));
    await app.stop();
    await aWhile();
    expect(over.size).toBe(3);
    expect(error).not.toHaveBeenCalled();
  });

  test('nor the end of one that never began, as its conversation was busy', async () => {
    await begin();
    await app.start(Work.make({ gate: 'a' }), { contextId: 'c' });
    const waiting = await app.start(Work.make({ gate: 'b' }), { contextId: 'c' });
    await waiting.cancel();
    const next = { contextId: 'c', whenBusy: 'reject' } as const;
    await expect(app.start(Work.make({ gate: 'c' }), next)).rejects.toThrow('busy');
    await app.start(Work.make({ gate: 'd' }), { contextId: 'c' });
    await app.stop();
    await aWhile();
    expect(over.size).toBe(1);
    expect(error).not.toHaveBeenCalled();
  });

  test('but one that waited, began and failed is logged', async () => {
    await begin();
    const first = await app.start(Work.make({ gate: 'a' }), { runId: 'first', contextId: 'c' });
    await app.start(Work.make({ gate: 'b' }), ids);
    gate('b').open();
    await first.cancel();
    await isOver('r');
    expectLogged(ids);
  });
});

describe('ctx.start: an agent has time to ask until it is done', () => {
  test('logged when it is, if it has not', async () => {
    await begin(async ({ start }) => {
      await start(Work.make({ gate: 'a' }), childIds);
      await gate('leader').opened;
    });
    const run = await app.start(Go.make({}), ids);
    gate('a').open();
    await isOver('child');
    await aWhile();
    expect(error).not.toHaveBeenCalled();
    gate('leader').open();

    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expectLogged(childIds);
  });

  test('logged when the child run ends, if the agent is done by then', async () => {
    const lead = vi.fn<LeadLogic>(async ({ start }) => {
      await start(Work.make({ gate: 'a' }), childIds);
    });
    await begin(lead);
    const run = await app.start(Go.make({}), ids);
    await vi.waitFor(() => expect(lead).toHaveResolved());
    await aWhile();
    expect(error).not.toHaveBeenCalled();
    gate('a').open();
    await isOver('child');
    expectLogged(childIds);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
  });

  test.each([
    'durable',
    'transient',
  ])('logged when the agent did not even wait for its handle, on a %s event', async (kind) => {
    await begin(async ({ start, emit, triggerEvent }) => {
      if (kind === 'transient' && triggerEvent.name === 'go') return emit(Tick.make({}));
      void start(Work.make({ gate: 'a' }), childIds);
    });
    const run = await app.start(Go.make({}), ids);
    gate('a').open();
    await isOver('child');
    expectLogged(childIds);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expectLogged(childIds);
  });

  test('logged when the run of the agent is over, whatever the agent goes on with', async () => {
    await begin(async ({ start, complete }) => {
      await start(Work.make({ gate: 'a' }), childIds);
      gate('a').open();
      await isOver('child');
      complete();
      await gate('leader').opened;
    });
    const run = await app.start(Go.make({}), ids);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expectLogged(childIds);
    gate('leader').open();
  });

  test('logged when a tool began it', async () => {
    let logged = -1;
    await begin(async ({ tools }) => {
      await tools.get(delegate).execute({});
      gate('a').open();
      await isOver('child');
      await aWhile();
      logged = error.mock.calls.length;
    });
    const run = await app.start(Go.make({}), ids);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect(logged).toBe(0);
    expectLogged(childIds);
  });

  test('not logged when it asks for several, one after the other', async () => {
    const statuses: string[] = [];
    await begin(async ({ start }) => {
      const children = await Promise.all(
        ['late', 'early'].map((gate) => start(Work.make({ gate }), { runId: gate })),
      );
      gate('early').open();
      await isOver('early');
      await aWhile();
      gate('late').open();
      for (const child of children) statuses.push((await child.outcome()).status);
    });
    const run = await app.start(Go.make({}), ids);
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expect(statuses).toEqual(['failed', 'failed']);
    expect(error).not.toHaveBeenCalled();
  });

  test('not logged when it asks for it in passing', async () => {
    let status = '';
    await begin(async ({ start }) => {
      const child = await start(Work.make({ gate: 'a' }), childIds);
      void child.outcome().then((outcome) => {
        ({ status } = outcome);
      });
    });
    const run = await app.start(Go.make({}), ids);
    gate('a').open();
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expect(status).toBe('failed');
    expect(error).not.toHaveBeenCalled();
  });

  test('not logged when an agent is told of the ends of child runs', async () => {
    const told = vi.fn();
    await begin(
      async ({ start }) => {
        await start(Work.make({ gate: 'a' }), childIds);
      },
      { told },
    );
    const run = await app.start(Go.make({}), ids);
    gate('a').open();
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expect(told).toHaveBeenCalledExactlyOnceWith('failed');
    expect(error).not.toHaveBeenCalled();
  });

  test('logged when only an agent of a tool listens to such ends, as it is told of none here', async () => {
    const told = vi.fn();
    const agents = [watcher(told).produce()];
    const other = Agent.of('other')
      .listensTo([Tick])
      .emits([Work])
      .tools([{ ...delegate, agents } as unknown as AnyToolDefinition])
      .logic(async () => {})
      .produce();
    await begin(
      async ({ start }) => {
        await start(Work.make({ gate: 'a' }), childIds);
      },
      { other },
    );
    const run = await app.start(Go.make({}), ids);
    gate('a').open();
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await app.stop();
    expect(told).not.toHaveBeenCalled();
    expectLogged(childIds);
  });

  test('not logged when the end of its run stopped the child run', async () => {
    await begin(async ({ start }) => {
      await start(Work.make({ gate: 'a' }), childIds);
    });
    const run = await app.start(Go.make({}), ids);
    await vi.waitFor(async () =>
      expect((await app.history(ids).context()).events.map(({ name }) => name)).toContain(
        'm4trix:child.started',
      ),
    );
    await run.cancel();
    await app.stop();
    expect(over).toContain('child');
    expect(error).not.toHaveBeenCalled();
  });
});
