import { Option, Result, Schema as S } from 'effect';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { jsonCodecOf } from '../json-codec.js';
import { AgentNetwork } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { createDoors } from './detached-runs.spec-helper.js';
import {
  createEventHistory,
  type EventHistory,
  emptyEventHistory,
  type StoredEventOf,
} from './history.js';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  EventPage,
  ReadContextOptions,
  StoredEvent,
} from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';
import { createTalk, Said, Say, say } from './when-busy.spec-helper.js';

const scope = { runId: 'run-1', contextId: 'ctx', principalId: 'alice' };
const aliceKey: AgentNetworkStoreKey = { namespace: 'principal:alice', contextId: 'ctx' };

const event = (name: string, payload: unknown = {}, runId = 'run-1'): StoredEvent => ({
  name,
  meta: { runId, contextId: 'ctx', principalId: 'alice' },
  payload,
});

const names = (events: readonly StoredEvent[]): string[] => events.map((e) => e.name);

/** An in-memory store whose calls are recorded; `readLatest` left out with `withoutReadLatest`. */
async function recordingStore(
  events: readonly StoredEvent[],
  { withoutReadLatest = false } = {},
): Promise<{ store: AgentNetworkStore; calls: string[] }> {
  const inner = createInMemoryNetworkStore();
  for (const e of events) await inner.append(aliceKey, e);
  const calls: string[] = [];
  const store: AgentNetworkStore = {
    append: (key, e) => inner.append(key, e),
    readRun: (key, runId) => inner.readRun(key, runId),
    readContext: (key, options) => {
      calls.push(`readContext ${JSON.stringify(options)}`);
      return inner.readContext(key, options);
    },
    ...(!withoutReadLatest && {
      readLatest: (key: AgentNetworkStoreKey, eventNames: readonly string[]) => {
        calls.push(`readLatest ${JSON.stringify(eventNames)}`);
        return inner.readLatest?.(key, eventNames) ?? Promise.resolve(undefined);
      },
    }),
  };
  return { store, calls };
}

/** The error a call rejects with; fails the test when it resolves. */
const rejectionOf = async (call: () => Promise<unknown>): Promise<Error> => {
  const result = await call().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(result).toBeInstanceOf(Error);
  return result as Error;
};

const invalidReads: Array<[string, unknown, RegExp]> = [
  ['names that is not an array', { names: 'prompt' }, /names must be an array of event names/],
  ['names with a non-string', { names: ['prompt', 1] }, /names must be an array of event names/],
  ['a before that is not a string', { before: 2 }, /before must be a cursor string/],
  ['an after that is not a string', { after: 3 }, /after must be a cursor string/],
  ['after and before together', { after: '0:1', before: '0:2' }, /after or before, not both/],
];

describe('createEventHistory', () => {
  describe('context', () => {
    it('passes names, after and limit through to the store', async () => {
      const { store } = await recordingStore([
        event('prompt'),
        event('chunk'),
        event('answer'),
        event('prompt', {}, 'run-2'),
        event('chunk', {}, 'run-2'),
        event('answer', {}, 'run-2'),
      ]);
      const history = createEventHistory(store, scope);

      const first = await history.context({ names: ['prompt', 'answer'], limit: 1 });
      const older = await history.context({
        names: ['prompt', 'answer'],
        before: first.before,
      });
      const prompts = await history.context({ names: ['prompt'] });
      const newer = await history.context({ names: ['answer'], after: prompts.after });

      expect(names(first.events)).toEqual(['answer']);
      expect(names(older.events)).toEqual(['prompt', 'answer', 'prompt']);
      expect(names(newer.events)).toEqual(['answer']);
      expect(typeof first.after).toBe('string');
    });

    it('reads incrementally: the `after` of one read goes into the next', async () => {
      const { store } = await recordingStore([event('prompt'), event('chunk')]);
      const history = createEventHistory(store, scope);

      const first = await history.context({ names: ['prompt', 'answer'] });
      await store.append(aliceKey, event('chunk'));
      await store.append(aliceKey, event('answer'));
      const second = await history.context({ names: ['prompt', 'answer'], after: first.after });
      const third = await history.context({ names: ['prompt', 'answer'], after: second.after });

      expect(names(first.events)).toEqual(['prompt']);
      expect(names(second.events)).toEqual(['answer']);
      expect(third).toEqual({ events: [] });
    });

    it('an empty names list matches nothing, without reading the store', async () => {
      const { store, calls } = await recordingStore([event('prompt')]);

      const page = await createEventHistory(store, scope).context({ names: [], limit: 5 });

      expect(page).toEqual({ events: [] });
      expect(calls).toEqual([]);
    });

    it.each(invalidReads)('rejects %s without reading the store', async (_, options, message) => {
      const { store, calls } = await recordingStore([event('prompt')]);
      const history = createEventHistory(store, scope);

      const error = await rejectionOf(() => history.context(options as ReadContextOptions));

      expect(error.message).toMatch(/^history\.context: /);
      expect(error.message).toMatch(message);
      expect(calls).toEqual([]);
    });
  });

  describe('latest', () => {
    it("uses the store's readLatest when it has one", async () => {
      const { store, calls } = await recordingStore([
        event('checkpoint', { n: 1 }),
        event('prompt'),
        event('checkpoint', { n: 2 }),
        event('answer'),
      ]);
      const history = createEventHistory(store, scope);

      const latest = await history.latest(['checkpoint']);

      expect(latest?.event.payload).toEqual({ n: 2 });
      expect(calls).toEqual(['readLatest ["checkpoint"]']);
      expect(names((await history.context({ after: latest?.after })).events)).toEqual(['answer']);
    });

    it('falls back to the newest match of readContext without readLatest', async () => {
      const { store, calls } = await recordingStore(
        [
          event('checkpoint', { n: 1 }),
          event('prompt'),
          event('reset', { n: 2 }),
          event('answer'),
          event('checkpoint', { n: 3 }),
          event('chunk'),
        ],
        { withoutReadLatest: true },
      );
      const history = createEventHistory(store, scope);

      const latest = await history.latest(['checkpoint', 'reset']);
      await store.append(aliceKey, event('prompt', {}, 'run-2'));
      const after = await history.context({ after: latest?.after });

      expect(latest?.event.payload).toEqual({ n: 3 });
      expect(calls[0]).toEqual('readContext {"names":["checkpoint","reset"],"limit":1}');
      expect(names(after.events)).toEqual(['chunk', 'prompt']);
    });

    it('is undefined without a matching event, with and without readLatest', async () => {
      for (const withoutReadLatest of [false, true]) {
        const { store } = await recordingStore([event('prompt')], { withoutReadLatest });
        const history = createEventHistory(store, scope);

        expect(await history.latest(['checkpoint'])).toBeUndefined();
      }
    });

    it("reads only the scope's namespace", async () => {
      for (const withoutReadLatest of [false, true]) {
        const { store } = await recordingStore([event('checkpoint')], { withoutReadLatest });
        const asBob = createEventHistory(store, { ...scope, principalId: 'bob' });
        const anonymous = createEventHistory(store, { runId: 'run-1', contextId: 'ctx' });

        expect(await asBob.latest(['checkpoint'])).toBeUndefined();
        expect(await anonymous.latest(['checkpoint'])).toBeUndefined();
      }
    });

    it('fails when a page has events and no `after` (the store breaks the contract)', async () => {
      const store: AgentNetworkStore = {
        append: async () => {},
        readRun: async () => [],
        readContext: async () => ({ events: [event('checkpoint')] }),
      };

      const history = createEventHistory(store, scope);
      for (const read of [() => history.latest(['checkpoint']), () => history.context()]) {
        expect((await rejectionOf(read)).message).toMatch(/readContext: .*no `after`/);
      }
    });

    it('an empty names list is undefined, without reading the store', async () => {
      const { store, calls } = await recordingStore([event('checkpoint')]);

      expect(await createEventHistory(store, scope).latest([])).toBeUndefined();
      expect(calls).toEqual([]);
    });

    it.each([
      ['names that is not an array', 'checkpoint'],
      ['names with a non-string', ['checkpoint', null]],
    ])('rejects %s', async (_, invalid) => {
      const { store, calls } = await recordingStore([event('checkpoint')]);

      const error = await rejectionOf(() =>
        createEventHistory(store, scope).latest(invalid as readonly string[]),
      );

      expect(error.message).toMatch(/^history\.latest: names must be an array of event names/);
      expect(calls).toEqual([]);
    });
  });

  describe('with event definitions', () => {
    const Prompt = AgentNetworkEvent.of('prompt', S.Struct({ text: S.String }));
    const Order = AgentNetworkEvent.of(
      'order',
      S.Struct({
        at: S.Date,
        cents: S.BigInt,
        tags: S.Array(S.String),
        note: S.optional(S.String),
        extra: S.Unknown,
        by: S.Option(S.String),
        count: S.NumberFromString,
      }),
    );
    const Checkpoint = AgentNetworkEvent.of('checkpoint', S.Struct({ through: S.Number }));
    const order = {
      at: new Date(0),
      cents: 5n,
      tags: ['a'],
      extra: { n: 1 },
      by: Option.some('ann'),
      count: 3,
    };

    /** Reads in an agent of a real network, after a run stored a prompt and an order. */
    const reading = async <T>(read: (history: EventHistory) => Promise<T>): Promise<T> => {
      const Done = AgentNetworkEvent.of('done', S.Struct({}));
      let result: { value: T } | undefined;
      const reader = Agent.of('reader')
        .listensTo([Order])
        .emits([Done])
        .logic(async ({ history, emit }) => {
          result = { value: await read(history) };
          emit(Done.make({}));
        });
      const orderer = Agent.of('orderer')
        .listensTo([Prompt])
        .emits([Order])
        .logic(({ emit }) => emit(Order.make(order)));
      const app = await AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        for (const agent of [orderer, reader]) {
          registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
        }
      }).start();
      await app.run(Prompt.make({ text: 'hi' }), { until: Done });
      await app.stop();
      return (result as { value: T }).value;
    };

    it('context({ events }) keeps those, typed by them: payloads as JSON, as they are stored', async () => {
      const page = await reading(async (history) => {
        const { events } = await history.context({ events: [Prompt, Order], limit: 10 });
        for (const stored of events) {
          if (stored.name === 'prompt') {
            expectTypeOf(stored.payload).toEqualTypeOf<{ readonly text: string }>();
          } else {
            expectTypeOf(stored.payload).toEqualTypeOf<{
              readonly at: string;
              readonly cents: string;
              readonly tags: readonly string[];
              readonly note?: string | undefined;
              readonly extra: unknown;
              readonly by: unknown;
              readonly count: string;
            }>();
            // The value of the event's type is one step away.
            expect(Order.decode(stored).payload).toEqual(order);
          }
        }
        return events;
      });

      expect(page.map(({ name, payload }) => ({ name, payload }))).toEqual([
        { name: 'prompt', payload: { text: 'hi' } },
        {
          name: 'order',
          payload: {
            at: '1970-01-01T00:00:00.000Z',
            cents: '5',
            tags: ['a'],
            extra: { n: 1 },
            by: expect.anything(),
            count: '3',
          },
        },
      ]);
    });

    it('latest(Event) is the newest of it, latest([A, B]) of several', async () => {
      const [prompt, either, none] = await reading(async (history) => {
        const latest = await history.latest(Prompt);
        expectTypeOf(latest?.event.payload).toEqualTypeOf<{ readonly text: string } | undefined>();
        const newest = await history.latest([Prompt, Order]);
        if (newest?.event.name === 'order') {
          expectTypeOf(newest.event.payload.at).toEqualTypeOf<string>();
        }
        expectTypeOf(newest?.after).toEqualTypeOf<string | undefined>();
        return [latest, newest, await history.latest(Checkpoint)] as const;
      });

      expect(prompt?.event.payload).toEqual({ text: 'hi' });
      expect(either?.event).toMatchObject({ name: 'order', payload: { count: '3' } });
      expect(none).toBeUndefined();
    });

    it('stores are asked for names, whatever the caller passed', async () => {
      const { store, calls } = await recordingStore([event('prompt'), event('checkpoint')]);
      const history = createEventHistory(store, scope);

      await history.latest(Checkpoint);
      await history.latest([Checkpoint, Prompt]);
      await history.context({ events: [Checkpoint], limit: 2 });
      expect(await history.context({ events: [] })).toEqual({ events: [] });

      expect(calls).toEqual([
        'readLatest ["checkpoint"]',
        'readLatest ["checkpoint","prompt"]',
        'readContext {"limit":2,"names":["checkpoint"]}',
      ]);
    });

    it('refuses what is no definition, and events and names together', async () => {
      const { store, calls } = await recordingStore([]);
      for (const history of [createEventHistory(store, scope), emptyEventHistory]) {
        // @ts-expect-error - one or the other
        const both = await rejectionOf(() => history.context({ events: [Prompt], names: ['a'] }));
        expect(both.message).toBe('history.context: pass events or names, not both');
        // @ts-expect-error - a list, as for all others
        const single = await rejectionOf(() => history.context({ events: Prompt }));
        expect(single.message).toMatch(/^history\.context: events must be an array of events/);
        // @ts-expect-error - a name needs a list
        const name = await rejectionOf(() => history.latest('prompt'));
        expect(name.message).toMatch(/^history\.latest: names must be an array of event names/);
      }
      expect(calls).toEqual([]);
    });
  });

  it('StoredEventOf: a payload in its JSON form', () => {
    class Address extends S.Class<Address>('Address')({ city: S.String, since: S.Date }) {}
    type Tree = { readonly at: Date; readonly children: ReadonlyArray<Tree> };
    const Tree = S.Struct({
      at: S.Date,
      children: S.Array(S.suspend((): S.Codec<Tree> => Tree)),
    });
    const Everything = AgentNetworkEvent.of(
      'everything',
      S.Struct({
        address: Address,
        byDay: S.Record(S.String, S.Date),
        holes: S.Array(S.UndefinedOr(S.Date)),
        kind: S.Literals(['a', 'b']),
        link: S.URL,
        loose: S.Any,
        map: S.ReadonlyMap(S.String, S.Number),
        maybe: S.UndefinedOr(S.String),
        or: S.Union([S.Date, S.Number, S.Null]),
        pair: S.Tuple([S.Date, S.String]),
        tree: Tree,
      }),
    );
    type Payload = StoredEventOf<typeof Everything>['payload'];

    expectTypeOf<Payload['address']>().toEqualTypeOf<{
      readonly city: string;
      readonly since: string;
    }>();
    expectTypeOf<Payload['byDay']>().toEqualTypeOf<{ readonly [day: string]: string }>();
    expectTypeOf<Payload['holes']>().toEqualTypeOf<readonly (string | null)[]>();
    expectTypeOf<Payload['kind']>().toEqualTypeOf<'a' | 'b'>();
    expectTypeOf<Payload['link']>().toEqualTypeOf<string>();
    expectTypeOf<Payload['loose']>().toEqualTypeOf<unknown>();
    expectTypeOf<Payload['map']>().toEqualTypeOf<unknown>();
    expectTypeOf<Payload['maybe']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Payload['or']>().toEqualTypeOf<string | number | null>();
    expectTypeOf<Payload['pair']>().toEqualTypeOf<readonly [string, string]>();
    expectTypeOf<Payload['tree']['children'][number]['at']>().toEqualTypeOf<string>();
    // What the types say is what the store keeps.
    const { payload } = JSON.parse(
      JSON.stringify(
        jsonCodecOf(Everything.payload)
          .encode({
            address: new Address({ city: 'Berlin', since: new Date(0) }),
            byDay: { mon: new Date(0) },
            holes: [undefined, new Date(0)],
            kind: 'a',
            link: new URL('https://a.test/'),
            loose: 1,
            map: new Map(),
            maybe: undefined,
            or: new Date(0),
            pair: [new Date(0), 'x'],
            tree: { at: new Date(0), children: [] },
          })
          .pipe(
            Result.map((json) => ({ payload: json })),
            Result.getOrThrow,
          ),
      ),
    ) as StoredEventOf<typeof Everything>;
    const day = '1970-01-01T00:00:00.000Z';
    expect(payload).toMatchObject({
      address: { city: 'Berlin', since: day },
      byDay: { mon: day },
      holes: [null, day],
      link: 'https://a.test/',
      or: day,
      pair: [day, 'x'],
      tree: { at: day, children: [] },
    });
    expect(payload).not.toHaveProperty('maybe');
  });

  it('types', () => {
    const read = async (history: EventHistory, names: readonly string[]) => {
      expectTypeOf(await history.context()).toEqualTypeOf<EventPage>();
      expectTypeOf(await history.context({ names, limit: 1 })).toEqualTypeOf<EventPage>();
      expectTypeOf(await history.latest(names)).toEqualTypeOf<
        { readonly event: StoredEvent; readonly after: string } | undefined
      >();
    };
    expect(read).toBeTypeOf('function');
    // A stand-in for a test needs no definitions.
    const standIn: EventHistory = {
      run: async () => [],
      context: async () => ({ events: [event('prompt')] }),
      latest: async () => ({ event: event('prompt'), after: '1' }),
    };
    expect(standIn).toBeTypeOf('object');
  });
});

describe('the history an agent reads in a run', () => {
  const textsOf = (events: readonly StoredEvent[]): string[] =>
    events.map(({ name, payload }) => `${name} ${(payload as { text?: string }).text}`);

  it('has all that it has emitted, and taken from its inbox, before it reads', async () => {
    const doors = createDoors();
    const reads: string[][] = [];
    const reader = Agent.of('reader')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ history, inbox, emit }) => {
        await doors.pass('read');
        expect(inbox.take()).toHaveLength(1);
        reads.push(textsOf((await history.context()).events));
        emit(Said.make({ text: 'a' }));
        reads.push(textsOf(await history.run()));
        emit(Said.make({ text: 'b' }));
        const latest = await history.latest(Said);
        reads.push(textsOf(latest ? [latest.event] : []));
      });
    const talk = createTalk({
      hasSpeaker: false,
      agents: [reader],
      beforeAppend: () => new Promise((resolve) => setTimeout(resolve, 5)),
    });
    const app = await talk.network.start();
    const run = await app.start(say('1'), { contextId: 'c' });
    await doors.reach('read');
    const second = app.start(say('2'), { contextId: 'c', whenBusy: 'steer' });
    await vi.waitFor(() => {
      const key = { namespace: 'anonymous', contextId: 'c' };
      expect(talk.network.getRunPlaces().waitingIn(key)).toHaveLength(1);
    });
    doors.open('read');
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect((await second).runId).toBe(run.runId);
    expect(reads).toEqual([['say 1', 'say 2'], ['say 1', 'say 2', 'said a'], ['said b']]);
    await app.stop();
  });

  it('does not wait for what the store has refused: that is in no history', async () => {
    const doors = createDoors();
    let read: string[] | undefined;
    const reader = Agent.of('reader')
      .listensTo([Say])
      .emits([Said])
      .logic(async ({ history, emit }) => {
        emit(Said.make({ text: 'a' }));
        read = textsOf((await history.context({ events: [Say, Said] })).events);
        void doors.pass('has read');
      });
    const talk = createTalk({
      hasSpeaker: false,
      agents: [reader],
      beforeAppend: ({ name }) => {
        if (name === 'said') throw new Error('store is down');
      },
    });
    const app = await talk.network.start();
    const run = await app.start(say('1'));
    expect(await run.outcome()).toMatchObject({ payload: { error: { kind: 'store-error' } } });
    await doors.reach('has read');
    expect(read).toEqual(['say 1']);
    await app.stop();
  });
});

describe('emptyEventHistory', () => {
  it('reads nothing: an empty page and no latest event', async () => {
    expect(await emptyEventHistory.run()).toEqual([]);
    expect(await emptyEventHistory.context({ names: ['prompt'], after: '0:1', limit: 2 })).toEqual({
      events: [],
    });
    expect(await emptyEventHistory.latest(['checkpoint'])).toBeUndefined();
  });

  it.each(invalidReads)('context rejects %s', async (_, options, message) => {
    const error = await rejectionOf(() => emptyEventHistory.context(options as ReadContextOptions));

    expect(error.message).toMatch(message);
  });

  it('latest rejects invalid names', async () => {
    const error = await rejectionOf(() =>
      emptyEventHistory.latest('checkpoint' as unknown as readonly string[]),
    );

    expect(error.message).toMatch(/history\.latest: names must be an array/);
  });
});
