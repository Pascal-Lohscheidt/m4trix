import { Effect, Schema as S } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { NetworkLogger } from '../logger.js';
import { Tool } from '../tool.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { ChannelName } from './channel.js';
import { storeKeyOf } from './history.js';
import type { RunningNetwork } from './running-network.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { RunFencedError } from './stores/run-ledger.js';

/**
 * What the runtime notes of an invocation in the ledger of a durable store, for the process that
 * carries the run on when this one is gone.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Draft = AgentNetworkEvent.of('draft', S.Struct({}));
const Done = AgentNetworkEvent.of('done', S.Struct({}));
const Tick = AgentNetworkEvent.of('tick', S.Struct({}), { transient: true });
const Question = AgentNetworkEvent.of('question', S.Struct({}));
const Reply = AgentNetworkEvent.of('reply', S.Struct({}));

type Call = { readonly call: string; readonly args: readonly unknown[] };
type AnyAgent = Parameters<
  Parameters<Parameters<typeof AgentNetwork.setup>[0]>[0]['registerAgent']
>[0];

const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** Fails a call of the store with what this returns, if that is something. */
type Failing = (call: string, args: readonly unknown[]) => Error | undefined;

async function startWith(
  agents: readonly AnyAgent[],
  {
    durable = true,
    failing = () => undefined,
    ...setup
  }: AgentNetworkSetupOptions & { readonly durable?: boolean; readonly failing?: Failing } = {},
) {
  const calls: Call[] = [];
  const kept = createInMemoryNetworkStore({ durable });
  const store: AgentNetworkStore = connectionTo(kept, async (call, goOn, args) => {
    calls.push({ call, args });
    const failure = failing(call, args);
    if (failure) throw failure;
    return goOn();
  });
  const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent }) => {
      for (const agent of agents)
        registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    },
    { store, name: 'support', logger: logger as NetworkLogger, ...setup },
  );
  const app = await network.start();
  apps.push(app);
  /** The notes, in their order: the ids as what they are made of. */
  const notes = () =>
    calls
      .filter(({ call }) => call === 'runs.note')
      .map(({ args: [, id, value] }) => ({ id: JSON.parse(id as string) as unknown[], value }));
  /** What was written, in its order: the names of events, and `note`. */
  const written = () =>
    calls.flatMap(({ call, args }) => {
      if (call === 'append') return [(args[1] as StoredEvent).name];
      if (call === 'runs.open') return [(args[0] as { start: StoredEvent }).start.name];
      if (call === 'runs.close') return [(args[1] as { event: StoredEvent }).event.name];
      return call === 'runs.note' ? ['note'] : [];
    });
  /** The log of a conversation. */
  const stored = async (contextId: string) =>
    (await kept.readContext(storeKeyOf({ contextId }))).events;
  return { app, calls, notes, written, stored, logger };
}

const relay = (
  name: string,
  from: typeof Go | typeof Draft | typeof Done,
  to?: typeof Draft | typeof Done,
) =>
  Agent.of(name)
    .listensTo([from])
    .emits(to ? [to] : [])
    .logic(async ({ emit }) => {
      if (to) (emit as (event: unknown) => void)(to.make({}));
    });

describe('the note of an invocation', () => {
  test('says which agent has handled which event, and what that used', async () => {
    const writer = Agent.of('writer')
      .listensTo([Go])
      .emits([Draft])
      .logic(async ({ emit, reportUsage }) => {
        reportUsage({ inputTokens: 5, outputTokens: 2, model: 'm' });
        emit(Draft.make({}));
        reportUsage({ inputTokens: 1, model: 'm' });
      });
    const { app, notes, stored } = await startWith([
      writer.produce({}),
      relay('reader', Draft, Done).produce({}),
      relay('printer', Done).produce({}),
    ]);
    const run = await app.start(Go.make({}), { contextId: 'chat' });
    await run.outcome();
    const events = await stored('chat');
    const idOf = (name: string) => events.find((event) => event.name === name)?.meta.eventId;

    expect(notes()).toEqual([
      {
        id: ['handled', 'writer', idOf('go')],
        value: {
          usage: expect.objectContaining({
            totalTokens: 8,
            byModel: { m: expect.objectContaining({ inputTokens: 6 }) },
          }),
        },
      },
      { id: ['handled', 'reader', idOf('draft')], value: {} },
    ]);
  });

  test('costs a write, but for those that end a run, and nothing waits for it', async () => {
    const { app, written, calls } = await startWith([
      relay('a', Go, Draft).produce({}),
      relay('b', Draft, Done).produce({}),
      relay('c', Done).produce({}),
    ]);
    const run = await app.start(Go.make({}), { contextId: 'chat' });
    await run.outcome();

    expect(written().filter((name) => name !== 'note')).toEqual([
      'go',
      'draft',
      'done',
      'm4trix:run.completed',
    ]);
    expect(written().filter((name) => name === 'note')).toHaveLength(2);
    expect(calls.map(({ call }) => call)).not.toContain('runs.notes');
  });

  test('comes after what the invocation has emitted is stored', async () => {
    const { app, written } = await startWith([
      Agent.of('writer')
        .listensTo([Go])
        .emits([Draft, Done])
        .logic(async ({ emit }) => {
          emit(Draft.make({}));
          emit(Done.make({}));
        })
        .produce({}),
      relay('slow', Go).produce({}),
      Agent.of('waiter')
        .listensTo([Done])
        .logic(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))
        .produce({}),
    ]);
    await (await app.start(Go.make({}), { contextId: 'chat' })).outcome();

    const lastEmit = written().indexOf('done');
    const ofWriter = written().lastIndexOf('note');
    expect(ofWriter).toBeGreaterThan(lastEmit);
  });

  test('is not there when the store does not outlive the process', async () => {
    const { app, notes } = await startWith(
      [relay('a', Go, Draft).produce({}), relay('b', Draft).produce({})],
      { durable: false },
    );
    await (await app.start(Go.make({}))).outcome();
    expect(notes()).toEqual([]);
  });

  test('is not there for an event that is not stored, as nobody gets that twice', async () => {
    const heard = vi.fn();
    const { app, notes } = await startWith([
      Agent.of('ticker')
        .listensTo([Go])
        .emits([Tick, Draft])
        .logic(async ({ emit }) => {
          emit(Tick.make({}));
          await vi.waitFor(() => expect(heard).toHaveBeenCalled());
          emit(Draft.make({}));
        })
        .produce({}),
      Agent.of('watcher')
        .listensTo([Tick])
        .logic(async () => heard())
        .produce({}),
      relay('reader', Draft).produce({}),
    ]);
    await (await app.start(Go.make({}))).outcome();
    expect(notes().map(({ id }) => id[1])).toEqual(['ticker']);
  });

  test('says that the agent has failed, before the run is told so', async () => {
    const { app, notes, written } = await startWith(
      [
        Agent.of('clumsy')
          .listensTo([Go])
          .logic(async ({ reportUsage }) => {
            reportUsage({ inputTokens: 3 });
            throw new TypeError('out of paper');
          })
          .produce({}),
      ],
      { onAgentError: 'continue' },
    );
    await (await app.start(Go.make({}))).outcome();

    expect(notes()).toEqual([
      {
        id: ['handled', 'clumsy', expect.any(String)],
        value: {
          error: { name: 'TypeError', message: 'out of paper' },
          usage: expect.objectContaining({ totalTokens: 3 }),
        },
      },
    ]);
    expect(written()).toEqual(['go', 'note', 'm4trix:agent.error', 'm4trix:run.completed']);
  });

  test('says so too when it has failed for an ask', async () => {
    const { app, notes, written, stored } = await startWith([
      Agent.of('asker')
        .listensTo([Go])
        .emits([Question, Done])
        .logic(async ({ ask, emit }) => {
          await ask(Question.make({}), Reply).catch(() => {});
          emit(Done.make({}));
        })
        .produce({}),
      Agent.of('expert')
        .listensTo([Question])
        .emits([Reply])
        .logic(async () => {
          throw new Error('no idea');
        })
        .produce({}),
    ]);
    const run = await app.start(Go.make({}));
    await run.outcome();

    const events = await stored(run.contextId);
    const ask = events[1]?.meta.correlationId;
    expect(ask).toEqual(expect.any(String));
    expect(notes()[0]).toEqual({
      id: ['handled', 'expert', events[1]?.meta.eventId],
      value: { error: { name: 'Error', message: 'no idea' }, ask },
    });
    expect(events[2]).toMatchObject({ name: 'm4trix:agent.error', meta: { correlationId: ask } });
    expect(written().slice(0, 5)).toEqual(['go', 'question', 'note', 'm4trix:agent.error', 'done']);
  });

  test('is not there for a failure that ends the run', async () => {
    const { app, notes } = await startWith([
      Agent.of('clumsy')
        .listensTo([Go])
        .logic(async () => {
          throw new Error('out of paper');
        })
        .produce({}),
    ]);
    const outcome = await (await app.start(Go.make({}))).outcome();
    expect(outcome.status).toBe('failed');
    expect(notes()).toEqual([]);
  });

  test('names the events that the agent took from its inbox: they are handled as well', async () => {
    const { app, notes, stored, calls } = await startWith([
      Agent.of('writer')
        .listensTo([Go])
        .emits([Draft])
        .logic(async ({ emit }) => {
          emit(Draft.make({}));
          emit(Draft.make({}));
        })
        .produce({}),
      Agent.of('reader')
        .listensTo([Draft])
        .emits([Done])
        .logic(async ({ inbox, emit }) => {
          await vi.waitFor(() => expect(inbox.has()).toBe(true));
          expect(inbox.take()).toHaveLength(1);
          emit(Done.make({}));
        })
        .produce({}),
      relay('printer', Done).produce({}),
    ]);
    await (await app.start(Go.make({}), { contextId: 'chat' })).outcome();
    const events = await stored('chat');
    const [first, second] = events.filter(({ name }) => name === 'draft');

    const own = notes().filter(({ id }) => id[1] === 'reader');
    expect(own.map(({ id }) => id)).toEqual([
      ['told', 'reader', first?.meta.eventId, 0],
      ['handled', 'reader', first?.meta.eventId],
    ]);
    expect(own[1]?.value).toEqual({ took: [second?.meta.eventId] });
    // What the inbox said is stored before anything that comes of it.
    const isTold = ({ args }: (typeof calls)[number]) => String(args[1]).startsWith('["told"');
    const isDone = ({ args }: (typeof calls)[number]) => (args[1] as StoredEvent).name === 'done';
    const writes = calls.filter(({ call }) => call === 'append' || call === 'runs.note');
    expect(writes.findIndex(isTold)).toBe(writes.findIndex(isDone) - 1);
  });

  test('that the store does not take ends nothing: the agent would only run again', async () => {
    const isLogged = { now: false };
    const { app, logger, calls } = await startWith(
      [
        relay('a', Go, Draft).produce({}),
        relay('b', Draft, Done).produce({}),
        Agent.of('patient')
          .listensTo([Go])
          .logic(() => vi.waitFor(() => expect(isLogged.now).toBe(true)))
          .produce({}),
        relay('c', Done).produce({}),
      ],
      { failing: (call) => (call === 'runs.note' ? new Error('disk full') : undefined) },
    );
    const run = await app.start(Go.make({}));
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalled());
    isLogged.now = true;

    expect((await run.outcome()).status).toBe('completed');
    // Once for the run: the next one is lost for the same reason.
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('could not note that agent "a" has handled "go"'),
      expect.objectContaining({ message: 'disk full' }),
    );
    expect(calls.filter(({ call }) => call === 'runs.note').length).toBeGreaterThan(3);
  });

  test('that is refused tells that another process has the run', async () => {
    const { app, logger } = await startWith(
      [
        relay('a', Go, Draft).produce({}),
        Agent.of('waiter')
          .listensTo([Draft])
          .logic(
            ({ signal }) =>
              new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
          )
          .produce({}),
      ],
      { failing: (call) => (call === 'runs.note' ? new RunFencedError('run') : undefined) },
    );
    await app.start(Go.make({}));
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('lost run')),
    );
  });
});

describe('an event of a tool call', () => {
  test('says which call that was, and one of the agent itself does not', async () => {
    const lookup = Tool.of({ name: 'lookup', description: 'Looks it up' })
      .emits([Draft, Question])
      .define(async ({ emit, ask, start }) => {
        emit(Draft.make({}));
        await start(Draft.make({}));
        await ask(Question.make({}), Reply);
        return 'found';
      });
    const { app, stored } = await startWith([
      Agent.of('asker')
        .listensTo([Go])
        .emits([Done])
        .tools([lookup])
        .logic(async ({ tools, emit }) => {
          await tools.get(lookup).execute({}, { toolCallId: 'call-1' });
          emit(Done.make({}));
        })
        .produce({}),
      relay('reader', Draft).produce({}),
      Agent.of('expert')
        .listensTo([Question])
        .emits([Reply])
        .logic(async ({ emit }) => emit(Reply.make({})))
        .produce({}),
    ]);
    const run = await app.start(Go.make({}), { contextId: 'chat' });
    expect((await run.outcome()).status).toBe('completed');
    const events = await stored('chat');

    const calls = events.map(({ name, meta }): [string, unknown] => [name, meta.toolCallId]);
    expect(calls.filter(([, id]) => id !== undefined)).toEqual([
      ['draft', 'call-1'],
      ['m4trix:child.started', 'call-1'],
      ['question', 'call-1'],
    ]);
    expect(calls.map(([name]) => name)).toEqual(
      expect.arrayContaining(['reply', 'm4trix:child.ended', 'done']),
    );
  });

  test('has an id of its own when the call was given none, the same whenever the agent runs', async () => {
    const lookup = Tool.of({ name: 'lookup', description: 'Looks it up' })
      .emits([Draft])
      .define(async ({ emit }) => {
        emit(Draft.make({}));
        return 'found';
      });
    const { app, stored } = await startWith([
      Agent.of('asker')
        .listensTo([Go])
        .tools([lookup])
        .logic(async ({ tools }) => {
          await tools.get(lookup).execute({});
          await tools.get(lookup).execute({});
        })
        .produce({}),
      relay('reader', Draft).produce({}),
    ]);
    await (await app.start(Go.make({}), { contextId: 'chat' })).outcome();
    const events = await stored('chat');
    const goId = events[0]?.meta.eventId;

    const calls = events.filter(({ name }) => name === 'draft').map(({ meta }) => meta.toolCallId);
    const [first] = calls;
    // Known by what it was called with, and how often.
    expect(first).toMatch(new RegExp(`^${goId}:asker:lookup:[a-z0-9]+:1$`));
    expect(calls).toEqual([first, first?.replace(/1$/, '2')]);
  });

  test('cannot say so from outside', async () => {
    const { app, stored } = await startWith([relay('a', Go).produce({})]);
    const meta = { runId: 'mine', contextId: 'other', toolCallId: 'mine', agentId: 'me' };
    await Effect.runPromise(app.plane.publish(ChannelName('main'), Go.makeBound(meta, {})));
    const events = await stored('other');
    expect(events[0]?.meta).not.toHaveProperty('toolCallId');
    expect(events[0]?.meta).not.toHaveProperty('agentId');
  });
});
