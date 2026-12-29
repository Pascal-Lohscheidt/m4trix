import { Schema as S } from 'effect';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { foldCheckpointEventName } from '../context/fold-checkpoint.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent, type EventMeta } from './agent-network-event.js';
import type { FollowOptions } from './conversation-events.js';
import type { Envelope } from './envelope.js';
import { beginningId } from './event-position.js';
import { EVENTS_HELD } from './followed-log.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import type { RunningNetwork } from './running-network.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** `app.events` for readers that are slow, stores that are odd, and runs that end early. */

const Do = AgentNetworkEvent.of('do', S.Struct({ what: S.String }));
const Token = AgentNetworkEvent.of('token', S.Struct({ index: S.Number }), { transient: true });
const Said = AgentNetworkEvent.of('said', S.Struct({ index: S.Number }));
const Done = AgentNetworkEvent.of('done', S.Struct({}));
const { completed, cancelled, childStarted, childEnded } = RunLifecycleEvent;

/** What an agent can do here, by the `what` it is asked for. */
type Context = {
  readonly token: (index: number) => unknown;
  readonly say: (index: number) => unknown;
  readonly run: (
    what: string,
    options?: { readonly contextId?: string; readonly until?: typeof Said | typeof Done },
  ) => Promise<unknown>;
  readonly done: () => unknown;
  readonly signal: AbortSignal;
};

const apps: RunningNetwork[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function start(
  does: Record<string, (context: Context) => Promise<void> | void>,
  store: AgentNetworkStore = createInMemoryNetworkStore(),
) {
  const network = AgentNetwork.setup(
    ({ mainChannel, registerAgent, proxy }) => {
      mainChannel.proxy(proxy.sse());
      registerAgent(
        Agent.of('doer')
          .listensTo([Do])
          .emits([Do, Token, Said, Done])
          .logic(async ({ triggerEvent, emit, run, signal }) => {
            await does[triggerEvent.payload.what]?.({
              token: (index) => emit(Token.make({ index })),
              say: (index) => emit(Said.make({ index })),
              run: (what, options) => run(Do.make({ what }), { until: Said, ...options }),
              done: () => emit(Done.make({})),
              signal,
            });
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    },
    { store, maxEvents: 100_000, maxRuns: 100_000 },
  );
  const app = (await network.start()) as RunningNetwork;
  apps.push(app);
  const registry = network.getRunRegistry();
  return { app, network, store, registry };
}

const scope = { contextId: 'chat' };
const key = { namespace: 'anonymous', contextId: 'chat' };

/** A reader that takes what it is told to. */
function reader(app: RunningNetwork, options?: FollowOptions) {
  const iterator = app.events(scope, options)[Symbol.asyncIterator]();
  return {
    next: async (): Promise<Envelope> => {
      const { value, done } = await iterator.next();
      if (done) throw new Error('It has ended');
      return value;
    },
    /** All until `count` ends of runs of the conversation itself. */
    readRuns: async (count = 1): Promise<Envelope[]> => {
      const seen: Envelope[] = [];
      let ends = 0;
      while (ends < count) {
        const { value, done } = await iterator.next();
        if (done) return seen;
        seen.push(value);
        const isEnd = value.name === completed || value.name === cancelled;
        if (isEnd && value.meta.contextId === 'chat') ends++;
      }
      return seen;
    },
    stop: () => iterator.return?.(),
  };
}
const idsOf = (events: ReadonlyArray<{ meta: EventMeta }>) =>
  events.map(({ meta }) => meta.eventId);
const isDurable = ({ name }: { name: string }): boolean => name !== Token.name;
const namesOf = (events: readonly Envelope[]): string[] => events.map(({ name }) => name);
const indicesOf = (events: readonly Envelope[], name: string): number[] =>
  events.flatMap((event) =>
    event.name === name ? [(event.payload as { index: number }).index] : [],
  );
const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from }, (_, index) => from + index);

describe('who follows a conversation and reads late', () => {
  const TOKENS = 2_500;

  test('gets every durable event, and the newest transient ones, in order', async () => {
    const { app, store } = await start({
      talk: async ({ token, say }) => {
        for (const index of range(0, TOKENS)) {
          await token(index);
          if (index % 100 === 99) await say(index);
        }
      },
    });
    const reading = reader(app);
    const first = reading.next();
    await (await app.start(Do.make({ what: 'talk' }), scope)).outcome();
    const seen = [await first, ...(await reading.readRuns())];

    const { events } = await store.readContext(key);
    expect(idsOf(seen.filter(isDurable))).toEqual(idsOf(events));
    const tokens = indicesOf(seen, Token.name);
    expect(tokens.length).toBeGreaterThan(EVENTS_HELD * 0.9);
    expect(tokens.length).toBeLessThan(EVENTS_HELD);
    expect(tokens).toEqual(range(TOKENS - tokens.length, TOKENS));
    // Each where it was: after the tokens before it.
    const kept = seen.filter(({ name }) => name === Token.name || name === Said.name);
    const order = kept.map(({ payload }) => (payload as { index: number }).index);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    await reading.stop();
  });

  test('has the same limit for all child runs together, and hears no more of them than that', async () => {
    // More than have room: each has five events.
    const CHILDREN = 300;
    const { app, store, registry } = await start({
      talk: async ({ run }) => {
        for (const _ of range(0, CHILDREN)) await run('answer');
      },
      answer: async ({ token, say }) => {
        for (const index of range(0, 3)) await token(index);
        await say(3);
      },
    });
    const reading = reader(app, { children: true });
    const first = reading.next();
    await (await app.start(Do.make({ what: 'talk' }), scope)).outcome();
    // Each child run has told five events.
    expect(registry.watchers()).toBeLessThan(EVENTS_HELD / 5 + 5);

    const seen = [await first, ...(await reading.readRuns())];
    const own = seen.filter(({ meta }) => meta.contextId === 'chat');
    expect(idsOf(own)).toEqual(idsOf((await store.readContext(key)).events));
    const contexts = new Set(seen.map(({ meta }) => meta.contextId));
    contexts.delete('chat');
    expect(contexts.size).toBe(CHILDREN);
    for (const contextId of contexts) {
      const { events } = await store.readContext({ ...key, contextId });
      const inIt = seen.filter(({ meta }) => meta.contextId === contextId);
      expect(idsOf(inIt.filter(isDurable))).toEqual(idsOf(events));
    }
    const tokens = seen.filter(({ name }) => name === Token.name);
    expect(tokens.length).toBeGreaterThan(300);
    expect(tokens.length).toBeLessThan(EVENTS_HELD);
    expect(registry.watchers()).toBe(1);
    await reading.stop();
    expect(registry.watchers()).toBe(0);
  }, 20_000);

  test('goes on in a child run where it was, and has the transient events that are left', async () => {
    const { app, store } = await start({
      delegate: async ({ run }) => void (await run('talk', { until: Done })),
      talk: async ({ token, say, done }) => {
        for (const index of range(0, TOKENS)) {
          await token(index);
          if (index % 100 === 99) await say(index);
        }
        await done();
      },
    });
    const reading = reader(app, { children: true });
    const first = [reading.next(), reading.next(), reading.next(), reading.next()];
    await (await app.start(Do.make({ what: 'delegate' }), scope)).outcome();
    const seen = [...(await Promise.all(first)), ...(await reading.readRuns())];

    const [{ meta }] = seen.filter(({ meta: { contextId } }) => contextId !== 'chat') as [Envelope];
    const inChild = seen.filter(({ meta: { runId } }) => runId === meta.runId);
    const { events } = await store.readContext({ ...key, contextId: meta.contextId });
    expect(idsOf(inChild.filter(isDurable))).toEqual(idsOf(events));
    const [token, ...tokens] = indicesOf(inChild, Token.name);
    expect(token).toBe(0);
    expect(tokens.length).toBeGreaterThan(EVENTS_HELD * 0.9);
    expect(tokens).toEqual(range(TOKENS - tokens.length, TOKENS));
    await reading.stop();
  });

  test('may ask for several events at once', async () => {
    const { app } = await start({ talk: ({ say }) => void say(1) });
    const reading = reader(app);
    const asked = [reading.next(), reading.next(), reading.next()];
    await app.start(Do.make({ what: 'talk' }), scope);
    expect(namesOf(await Promise.all(asked))).toEqual(['do', 'said', completed]);
    await reading.stop();
  });

  test('keeps the runs it reads from being cancelled for want of a reader', async () => {
    const { app } = await start({
      wait: ({ signal }) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve())),
    });
    const api = app.expose(
      registerSSEStream({ triggerEvents: [Do], reconnectWindow: '20 millis' }),
    );
    const names = async () => namesOf((await app.history(scope).context()).events);
    const [first, second] = [reader(app), reader(app)];
    const reads = [first.readRuns(), second.readRuns()];

    const client = new AbortController();
    const request = new Request('https://app.test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ what: 'wait' }),
      signal: client.signal,
    });
    const sent = api.createStream({ request, ...scope }, async (stream) => {
      for await (const _ of stream) client.abort();
    });
    await vi.waitFor(() => expect(client.signal.aborted).toBe(true));
    await first.stop();
    // Several times the window: the other one is still there.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await names()).toEqual(['do']);

    await second.stop();
    expect((await Promise.all(reads)).map(namesOf)).toEqual([['do'], ['do']]);
    await vi.waitFor(async () => expect(await names()).toEqual(['do', cancelled]));
    await sent;
  });
});

describe('who follows a conversation whose store is odd', () => {
  /** A store whose `append` of a run-end event fails, `first` it is stored or not. */
  function forgetful(isStored: boolean) {
    const store = createInMemoryNetworkStore();
    const append: AgentNetworkStore['append'] = async (into, event, guard) => {
      if (event.name !== completed) return store.append(into, event, guard);
      if (isStored) await store.append(into, event, guard);
      throw new Error('the store says no');
    };
    return { ...store, runs: undefined, append };
  }

  test.each([
    ['could not be stored', false],
    ['was stored although the store says no', true],
  ])('has the end of a run that %s, once', async (_, isStored) => {
    const { app } = await start({ talk: ({ say }) => void say(1) }, forgetful(isStored));
    const reading = reader(app);
    const seen = reading.readRuns(3);
    for (const _ of range(0, 3)) {
      await (await app.start(Do.make({ what: 'talk' }), scope)).outcome();
    }
    const run = ['do', 'said', completed];
    expect(namesOf(await seen)).toEqual([...run, ...run, ...run]);
    const { events } = await app.history(scope).context();
    expect(events).toHaveLength(isStored ? 9 : 6);
    await reading.stop();
  });

  test('has the end of a run once, too, when it arrives in the store much later', async () => {
    const store = createInMemoryNetworkStore();
    const late: Array<() => Promise<void>> = [];
    const ends: Envelope[] = [];
    // The store does not have the first one when it says no, and has it two runs later.
    const append: AgentNetworkStore['append'] = async (into, event, guard) => {
      if (event.name !== completed || ends.length > 0) return store.append(into, event, guard);
      late.push(() => store.append(into, event));
      throw new Error('the store says no');
    };
    const { app } = await start(
      { talk: ({ say }) => void say(1) },
      { ...store, runs: undefined, append },
    );
    const reading = reader(app);
    const talk = async (): Promise<Envelope[]> => {
      const seen = reading.readRuns();
      await (await app.start(Do.make({ what: 'talk' }), scope)).outcome();
      const events = await seen;
      ends.push(...events.filter(({ name }) => name === completed));
      return events;
    };
    const run = ['do', 'said', completed];
    for (const _ of range(0, 2)) expect(namesOf(await talk())).toEqual(run);
    await late[0]?.();
    for (const _ of range(0, 2)) expect(namesOf(await talk())).toEqual(run);
    expect(new Set(idsOf(ends)).size).toBe(4);
    expect((await app.history(scope).context()).events).toHaveLength(12);
    await reading.stop();
  });

  test('ends with an error when a page has events and no `after`', async () => {
    const store = createInMemoryNetworkStore();
    const { app } = await start(
      { talk: ({ say }) => void say(1) },
      {
        ...store,
        readContext: async (...args) => ({
          ...(await store.readContext(...args)),
          after: undefined,
        }),
      },
    );
    await (await app.start(Do.make({ what: 'talk' }), scope)).outcome();
    await expect(reader(app).next()).rejects.toThrow('no `after`');
  });

  test('ends with an error when a page has something else than events', async () => {
    const store = createInMemoryNetworkStore();
    const { app } = await start(
      { talk: ({ say }) => void say(1) },
      { ...store, readContext: async () => ({ events: [{} as StoredEvent], after: '1' }) },
    );
    const reading = reader(app, { after: scope });
    await expect(reading.next()).rejects.toThrow(TypeError);
    await expect(reading.next()).rejects.toThrow('It has ended');
  });

  test('misses nothing of what is told while the store looks for the last event', async () => {
    const store = createInMemoryNetworkStore();
    let letGo = (): void => {};
    let isSlow = false;
    const slowly: AgentNetworkStore['readContext'] = async (...args) => {
      const page = await store.readContext(...args);
      if (!isSlow) return page;
      isSlow = false;
      await new Promise<void>((resolve) => {
        letGo = resolve;
      });
      return page;
    };
    const { app } = await start(
      {
        talk: async ({ say }) => {
          for (const index of range(0, 250)) await say(index);
        },
      },
      { ...store, readContext: slowly },
    );
    for (const isFirst of [true, false]) {
      isSlow = true;
      const reading = reader(app);
      const seen = reading.readRuns();
      await (await app.start(Do.make({ what: 'talk' }), scope)).outcome();
      letGo();
      expect(indicesOf(await seen, Said.name)).toEqual(range(0, 250));
      await reading.stop();
      expect((await store.readContext(key)).events).toHaveLength(isFirst ? 252 : 504);
    }
  });

  test('never has a checkpoint of a fold', async () => {
    const { app, store } = await start({ talk: ({ say }) => void say(1) });
    const event = (name: string, eventId: string): StoredEvent => ({
      name,
      meta: { runId: 'r', contextId: 'chat', eventId },
      payload: { index: 1 },
    });
    const checkpoint = foldCheckpointEventName({ name: 'notes', version: 1 });
    await store.append(key, event('said', '1'));
    await store.append(key, event(checkpoint, '2'));
    await store.append(key, event('said', '3'));
    await store.append(key, event(checkpoint, '4'));
    // From the beginning, by the id that a stream has before the first event.
    const reading = reader(app, { after: beginningId('chat') });
    const seen = reading.readRuns();
    await app.start(Do.make({ what: 'talk' }), scope);
    expect(namesOf(await seen)).toEqual(['said', 'said', 'do', 'said', completed]);
    await reading.stop();
  });
});

describe('who follows a conversation with its child runs', () => {
  test('goes on after a run that was cancelled with a child run in it', async () => {
    const { app, registry } = await start({
      delegate: async ({ run }) => void (await run('wait')),
      wait: ({ token, signal }) => {
        token(1);
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve()));
      },
      talk: ({ say }) => void say(1),
    });
    const reading = reader(app, { children: true });
    const seen = reading.readRuns();
    const run = await app.start(Do.make({ what: 'delegate' }), scope);
    await vi.waitFor(() => expect(registry.size()).toBe(2));
    await run.cancel();
    const names = namesOf(await seen);
    expect(names.slice(0, 3)).toEqual(['do', childStarted, 'do']);
    expect(names.filter((name) => name === cancelled)).toHaveLength(2);

    const next = reading.readRuns();
    await app.start(Do.make({ what: 'talk' }), scope);
    expect(namesOf(await next)).toEqual(['do', 'said', completed]);
    expect(registry.watchers()).toBe(1);
    await reading.stop();
  });

  test('has what there is of one whose end the store does not have', async () => {
    const { app, store, registry } = await start({ talk: ({ say }) => void say(1) });
    // As a process leaves it that was killed: the next one says that the run has failed.
    const append = (contextId: string, runId: string, name: string, payload: unknown) =>
      store.append(
        { ...key, contextId },
        { name, meta: { runId, contextId, eventId: `${runId}-${name}` }, payload },
      );
    const child = { runId: 'child', contextId: 'side', name: 'do' };
    await append('chat', 'parent', 'do', { what: 'delegate' });
    await append('chat', 'parent', childStarted, child);
    await append('side', 'child', 'do', { what: 'talk' });
    await append('side', 'child', 'said', { index: 1 });
    await append('chat', 'parent', RunLifecycleEvent.failed, { error: { name: 'Error' } });

    const reading = reader(app, { children: true, after: beginningId('chat') });
    const seen = reading.readRuns();
    await app.start(Do.make({ what: 'talk' }), scope);
    expect(namesOf(await seen)).toEqual([
      ...['do', childStarted, 'do', 'said', RunLifecycleEvent.failed],
      ...['do', 'said', completed],
    ]);
    expect(registry.watchers()).toBe(1);
    await reading.stop();
  });

  test('has its end before the event that says so, however long the store takes for it', async () => {
    const store = createInMemoryNetworkStore();
    let letGo = (): void => {};
    const saysSo = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    // Longer than its parent waits for it, which is some seconds.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const append: AgentNetworkStore['append'] = async (into, event, guard) => {
      if (event.name === completed && event.meta.contextId === 'side') await saysSo;
      const appended = await store.append(into, event, guard);
      if (event.name === childEnded) letGo();
      return appended;
    };
    const { app } = await start(
      {
        delegate: async ({ run }) => void (await run('talk', { contextId: 'side' })),
        talk: ({ say }) => void say(1),
      },
      { ...store, append },
    );
    const reading = reader(app, { children: true });
    const seen = reading.readRuns();
    let isOver = false;
    void seen.then(() => {
      isOver = true;
    });
    await app.start(Do.make({ what: 'delegate' }), scope);
    while (!isOver) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(namesOf(await seen)).toEqual([
      ...['do', childStarted, 'do', 'said', completed],
      ...[childEnded, completed],
    ]);
    await reading.stop();
  });

  test('has one that is begun in the conversation of another child run once', async () => {
    const { app, store } = await start({
      delegate: async ({ run }) => void (await run('again', { contextId: 'side' })),
      again: async ({ run, say }) => {
        await run('talk', { contextId: 'side' });
        await say(2);
      },
      talk: ({ say }) => void say(1),
    });
    const reading = reader(app, { children: true });
    const live = reading.readRuns();
    await app.start(Do.make({ what: 'delegate' }), scope);
    const seen = await live;
    await reading.stop();

    const { events } = await store.readContext({ ...key, contextId: 'side' });
    const inSide = seen.filter(({ meta }) => meta.contextId === 'side');
    expect([...idsOf(inSide)].sort()).toEqual([...idsOf(events)].sort());
    expect(namesOf(seen).filter((name) => name === childEnded)).toHaveLength(2);

    const again = reader(app, { children: true, after: beginningId('chat') });
    expect(idsOf(await again.readRuns())).toEqual(idsOf(seen));
    await again.stop();
  });
});
