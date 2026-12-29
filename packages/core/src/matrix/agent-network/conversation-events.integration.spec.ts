import { Schema as S, SchemaGetter } from 'effect';
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import type { EventEnvelope } from '../agent-builder.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent, type EventMeta } from './agent-network-event.js';
import { ChildRunEnded } from './child-run-ended.js';
import type { FollowOptions } from './conversation-events.js';
import type { Envelope } from './envelope.js';
import { sseEventId } from './event-position.js';
import { PositionNotFoundError } from './run-errors.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import type { RunningNetwork } from './running-network.js';
import type { AgentNetworkStore, StoredEvent } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/** `app.events`: the events of a conversation, across its runs. */

const Ask = AgentNetworkEvent.of('ask', S.Struct({ text: S.String }));
const Token = AgentNetworkEvent.of('token', S.Struct({ text: S.String }), { transient: true });
const Noted = AgentNetworkEvent.of('noted', S.Struct({ at: S.Date }));
const Answer = AgentNetworkEvent.of('answer', S.Struct({ text: S.String }));
const Look = AgentNetworkEvent.of('look', S.Struct({ depth: S.Number }));
const Found = AgentNetworkEvent.of('found', S.Struct({ depth: S.Number }));

const { completed, cancelled, childStarted, childEnded } = RunLifecycleEvent;
const at = new Date('2026-01-02T03:04:05.000Z');

/** Something that waits until it is let go. */
function gate() {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Where the runs go on: for who follows them that makes no difference, but for what is not stored. */
const WHERE: Array<[string, boolean]> = [
  ['in the same process', false],
  ['in another process', true],
];
let isElsewhere = false;

/**
 * An app of the network that `make` makes. With `isElsewhere` its runs begin in another process, which
 * has the same store.
 */
async function startWhere(
  make: (options: AgentNetworkSetupOptions) => AgentNetwork,
  options: AgentNetworkSetupOptions & { readonly store: AgentNetworkStore },
): Promise<{ app: RunningNetwork; network: AgentNetwork }> {
  const startOne = async () => {
    // A short lease: it looks more often then for what others do.
    const network = make(isElsewhere ? { name: 'app', lease: '500 millis', ...options } : options);
    const app = await network.start();
    apps.push(app);
    return { app, network };
  };
  const { app, network } = await startOne();
  if (!isElsewhere) return { app, network };
  const { start } = (await startOne()).app;
  return { app: { ...app, start }, network };
}
/** The events that the process of who follows them gets. */
const gets = <T extends string>(labels: readonly T[]): T[] =>
  labels.filter((label) => !isElsewhere || !label.startsWith('token'));

const apps: Array<RunningNetwork> = [];
afterEach(async () => {
  isElsewhere = false;
  for (const app of apps.splice(0)) await app.stop();
});

/** Answers each `ask` with a token, a note, a token and an answer; "slow" ones once they are let go. */
async function start(options: AgentNetworkSetupOptions = {}) {
  const release = gate();
  const store = options.store ?? createInMemoryNetworkStore({ durable: isElsewhere });
  const make = (setup: AgentNetworkSetupOptions) =>
    AgentNetwork.setup(({ mainChannel, registerAgent }) => {
      registerAgent(
        Agent.of('answerer')
          .listensTo([Ask])
          .emits([Token, Noted, Answer])
          .logic(async ({ triggerEvent, emit }) => {
            const { text } = triggerEvent.payload;
            emit(Token.make({ text: `${text}-1` }));
            await emit(Noted.make({ at }));
            emit(Token.make({ text: `${text}-2` }));
            if (text.startsWith('slow')) await release.wait;
            emit(Answer.make({ text }));
          }),
      )
        .subscribe(mainChannel)
        .publishTo(mainChannel);
    }, setup);
  const { app, network } = await startWhere(make, { ...options, store });
  return { app, store, network, release };
}

/** Reads `events` into `seen`; `stop` gives up, `done` settles with the end of it. */
function read<E extends Envelope>(events: AsyncIterable<E>) {
  const seen: E[] = [];
  const iterator = events[Symbol.asyncIterator]();
  const done = (async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      seen.push(next.value);
    }
  })();
  // Whoever expects it to fail looks at `done`.
  done.catch(() => {});
  return {
    seen,
    done,
    names: () => seen.map(({ name }) => name),
    texts: () => seen.map(textOf),
    stop: async () => {
      await iterator.return?.();
      await done;
    },
  };
}
const textOf = ({ name, payload }: Envelope): string => {
  const { text } = (payload ?? {}) as { text?: string };
  return text === undefined ? name : `${name}:${text}`;
};
const idsOf = (events: ReadonlyArray<{ meta: EventMeta }>) =>
  events.map(({ meta }) => meta.eventId);
const isDurable = ({ name }: { name: string }): boolean => name !== Token.name;

/** All of a run of `start()` that is told `text`. */
const wholeRun = (text: string) =>
  gets([`ask:${text}`, `token:${text}-1`, 'noted', `token:${text}-2`, `answer:${text}`, completed]);

const scope = { contextId: 'chat' };

describe.each(WHERE)('app.events, runs %s: from now on', (_, isThere) => {
  beforeEach(() => {
    isElsewhere = isThere;
  });

  test('has every event of every run in the conversation, whoever starts them, as agents get them', async () => {
    const { app } = await start();
    await (await app.start(Ask.make({ text: 'before' }), scope)).outcome();
    const following = read(app.events(scope));

    for (const text of ['one', 'two']) await (await app.start(Ask.make({ text }), scope)).outcome();
    await (await app.start(Ask.make({ text: 'elsewhere' }), { contextId: 'other' })).outcome();
    await vi.waitFor(() =>
      expect(following.names().filter((n) => n === completed)).toHaveLength(2),
    );

    expect(following.texts()).toEqual([...wholeRun('one'), ...wholeRun('two')]);
    // Values, as in `run.events()`.
    expect(following.seen.find(({ name }) => name === 'noted')?.payload).toEqual({ at });
    expect(new Set(following.seen.map(({ meta }) => meta.runId)).size).toBe(2);
    await following.stop();
  });

  test('begins with the call, not with the first read', async () => {
    const { app } = await start();
    await (await app.start(Ask.make({ text: 'before' }), scope)).outcome();
    const events = app.events(scope);
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();

    const following = read(events);
    await vi.waitFor(() => expect(following.names()).toContain(completed));
    // What is not stored is only for who is there.
    expect(following.texts()).toEqual(wholeRun('one').filter((text) => !text.startsWith('token')));
    await following.stop();
  });

  test('has what a run that goes on says from now on, in its order', async () => {
    const { app, release } = await start();
    const run = await app.start(Ask.make({ text: 'slow' }), scope);
    const all = read(run.events());
    await vi.waitFor(() => expect(all.texts()).toContain('token:slow-2'));

    const following = read(app.events(scope));
    release.open();
    await vi.waitFor(() => expect(following.names()).toContain(completed));
    expect(following.texts()).toEqual(['answer:slow', completed]);
    await following.stop();
  });
});

describe.each(WHERE)('app.events, runs %s: after an event', (_, isThere) => {
  beforeEach(() => {
    isElsewhere = isThere;
  });

  /** Two runs that are over. */
  async function twoRuns() {
    const started = await start();
    for (const text of ['one', 'two']) {
      await (await started.app.start(Ask.make({ text }), scope)).outcome();
    }
    const { events } = await started.app.history(scope).context();
    return { ...started, stored: events };
  }

  test.each<[string, (event: StoredEvent) => NonNullable<FollowOptions['after']>]>([
    ['its meta', ({ meta }) => meta],
    ['its SSE id', ({ meta }) => sseEventId(meta) as string],
  ])('given %s: what the store has after it, once, then what comes', async (_, positionOf) => {
    const { app, stored } = await twoRuns();
    for (const [index, event] of stored.entries()) {
      const following = read(app.events(scope, { after: positionOf(event) }));
      await vi.waitFor(() => expect(following.seen).toHaveLength(stored.length - index - 1));
      expect(idsOf(following.seen)).toEqual(idsOf(stored.slice(index + 1)));
      await following.stop();
    }

    const following = read(app.events(scope, { after: positionOf(stored[5] as StoredEvent) }));
    await (await app.start(Ask.make({ text: 'three' }), scope)).outcome();
    await vi.waitFor(() => expect(following.texts()).toContain('answer:three'));
    await vi.waitFor(() =>
      expect(following.names().filter((n) => n === completed)).toHaveLength(2),
    );
    const { events } = await app.history(scope).context();
    expect(idsOf(following.seen.filter(isDurable))).toEqual(idsOf(events.slice(6)));
    await following.stop();
  });

  test('given the `after` of a page of the history', async () => {
    const { app, stored } = await twoRuns();
    const { after: head } = await app.history(scope).context({ limit: 3 });
    const following = read(app.events(scope, { after: head }));
    await (await app.start(Ask.make({ text: 'three' }), scope)).outcome();
    await vi.waitFor(() => expect(following.names()).toContain(completed));
    expect(following.texts()).toEqual(wholeRun('three'));
    await following.stop();

    // That of an older page, and a cursor at an event.
    const { after: cursor } = (await app.history(scope).latest(Ask)) ?? {};
    const second = read(app.events(scope, { after: cursor }));
    const { events } = await app.history(scope).context();
    const from = idsOf(events).indexOf(idsOf(following.seen)[0]) + 1;
    expect(from).toBeGreaterThan(stored.length);
    await vi.waitFor(() => expect(second.seen).toHaveLength(events.length - from));
    expect(idsOf(second.seen)).toEqual(idsOf(events.slice(from)));
    await second.stop();
  });

  test.each<[string, NonNullable<FollowOptions['after']>]>([
    ['the conversation alone', scope],
    ['the SSE id of that', sseEventId(scope) as string],
  ])('given %s: all from its first event on, also when it had none yet', async (_, after) => {
    const { app } = await start();
    const early = read(app.events(scope, { after }));
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    // As who loaded it when it was empty, and comes to follow it after something has happened.
    const late = read(app.events(scope, { after }));
    for (const { names } of [early, late]) {
      await vi.waitFor(() => expect(names()).toContain(completed));
    }
    expect(early.texts()).toEqual(wholeRun('one'));
    expect(idsOf(late.seen)).toEqual(idsOf(early.seen.filter(isDurable)));
    await early.stop();
    await late.stop();
  });

  /** The conversation `long`, of one run with 450 events, and how often the store is read. */
  async function longConversation() {
    const inner = createInMemoryNetworkStore();
    const reads = { pages: 0, runs: 0 };
    const store: AgentNetworkStore = {
      ...inner,
      readContext: (...args) => {
        reads.pages++;
        return inner.readContext(...args);
      },
      readRun: (...args) => {
        reads.runs++;
        return inner.readRun(...args);
      },
    };
    const { app } = await start({ store });
    const key = { namespace: 'anonymous', contextId: 'long' };
    const event = (index: number): StoredEvent => ({
      name: 'answer',
      meta: { runId: 'r', contextId: 'long', eventId: `e${index}` },
      payload: { text: String(index) },
    });
    for (let index = 0; index < 450; index++) await inner.append(key, event(index));
    return { app, event, reads };
  }

  test('however far back it is', async () => {
    const { app, event } = await longConversation();
    for (const from of [0, 99, 100, 249, 349, 448]) {
      const following = read(app.events({ contextId: 'long' }, { after: event(from).meta }));
      await vi.waitFor(() => expect(following.seen).toHaveLength(449 - from));
      expect(following.seen.map(({ meta }) => meta.eventId)).toEqual(
        Array.from({ length: 449 - from }, (_, index) => `e${from + 1 + index}`),
      );
      await following.stop();
    }
  });

  test.each<[string, NonNullable<FollowOptions['after']>]>([
    ['of a run', { contextId: 'long', runId: 'r', eventId: 'none' }],
    ['of no run', { contextId: 'long', runId: 'none', eventId: 'e1' }],
    ['before the first of a run', 'long/r/~none'],
  ])('looks through no long conversation for an event it does not have (%s)', async (_, after) => {
    const { app, reads } = await longConversation();
    const following = read(app.events({ contextId: 'long' }, { after }));
    await expect(following.done).rejects.toThrow(PositionNotFoundError);
    expect(reads).toEqual({ pages: 1, runs: 1 });
  });

  test('rejects when the conversation does not have it', async () => {
    const { app, store, stored } = await twoRuns();
    const [first] = stored as [StoredEvent];
    const { after: head = '' } = await app.history(scope).context();
    const notThere: ReadonlyArray<NonNullable<FollowOptions['after']>> = [
      { ...first.meta, eventId: 'other' },
      { ...first.meta, runId: 'other' },
      { ...first.meta, eventId: undefined },
      { ...first.meta, contextId: 'other' },
      { contextId: 'other' },
      { contextId: 'chat', runId: first.meta.runId },
      { contextId: 'chat', eventId: first.meta.eventId },
      sseEventId({ ...first.meta, contextId: 'other' }) as string,
      'chat/%/x',
      'nonsense',
    ];
    for (const after of notThere) {
      const following = read(app.events(scope, { after }));
      await expect(following.done).rejects.toThrow(PositionNotFoundError);
      expect(following.seen).toEqual([]);
    }
    // Of a principal who has a conversation of the same id.
    const someone = { ...scope, principal: { id: 'eve' } };
    await (await app.start(Ask.make({ text: 'hers' }), someone)).outcome();
    for (const after of [first.meta, head]) {
      await expect(read(app.events(someone, { after })).done).rejects.toThrow(
        'does not have the event',
      );
    }

    await store.deleteContext?.({ namespace: 'anonymous', contextId: 'chat' });
    for (const after of [first.meta, head]) {
      const following = read(app.events(scope, { after }));
      await expect(following.done).rejects.toMatchObject({
        _tag: 'PositionNotFoundError',
        status: 404,
        contextId: 'chat',
      });
    }
  });

  /** A store that has room for one conversation, or keeps them for a minute; and what drops `chat`. */
  const ways = [
    ['deleted', (store: AgentNetworkStore) => store.deleteContext?.(chatKey)],
    [
      'the one that has to go when the store is full',
      (store: AgentNetworkStore) =>
        store.append(
          { ...chatKey, contextId: 'other' },
          {
            name: 'answer',
            meta: { runId: 'other', contextId: 'other', eventId: 'other' },
            payload: { text: 'other' },
          },
        ),
    ],
    [
      'as old as the store keeps one',
      () => {
        now += 60_000;
      },
    ],
  ] as const;
  const chatKey = { namespace: 'anonymous', contextId: 'chat' };
  let now = 0;

  test.each(ways)('rejects when the conversation is %s while it is followed', async (_, drop) => {
    const store = createInMemoryNetworkStore({
      maxContexts: 1,
      ttl: '1 minute',
      durable: isElsewhere,
      clock: { currentTimeMillisUnsafe: () => now },
    });
    const { app } = await start({ store });
    const following = read(app.events(scope));
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    await vi.waitFor(() => expect(following.names()).toContain(completed));

    // Nothing says so until something happens in it. What was in it is gone, so this is not it.
    await drop(store);
    await app.start(Ask.make({ text: 'two' }), scope);
    await expect(following.done).rejects.toThrow(PositionNotFoundError);
    expect(following.texts()).toEqual(wholeRun('one'));
  });
});

describe.each(WHERE)('app.events, runs %s: which events', (_, isThere) => {
  beforeEach(() => {
    isElsewhere = isThere;
  });

  test('only those of the definitions, typed', async () => {
    const { app } = await start();
    const events = app.events(scope, { events: [Token, Noted] });
    expectTypeOf(events).toEqualTypeOf<
      AsyncIterable<EventEnvelope<typeof Token> | EventEnvelope<typeof Noted>>
    >();
    expectTypeOf(app.events(scope)).toEqualTypeOf<AsyncIterable<Envelope>>();
    const following = read(events);
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    const expected = gets(['token:one-1', 'noted', 'token:one-2']);
    await vi.waitFor(() => expect(following.seen).toHaveLength(expected.length));
    expect(following.texts()).toEqual(expected);
    await following.stop();
  });

  test('refuses what is no definition', async () => {
    const { app } = await start();
    const events = ['answer'] as unknown as [typeof Answer];
    expect(() => app.events(scope, { events })).toThrow('events must be an array of events');
    // It would wait for ever, for nothing.
    expect(() => app.events(scope, { events: [] })).toThrow('app.events: events is empty');
    const principal = 'eve' as never;
    expect(() => app.events({ ...scope, principal })).toThrow('app.events');
  });

  test('those of the principal, and nobody else', async () => {
    const { app } = await start();
    const eve = { ...scope, principal: { id: 'eve' } };
    const following = { eve: read(app.events(eve)), anonymous: read(app.events(scope)) };
    await (await app.start(Ask.make({ text: 'hers' }), eve)).outcome();
    await (await app.start(Ask.make({ text: 'theirs' }), scope)).outcome();
    for (const [who, text] of [
      ['eve', 'hers'],
      ['anonymous', 'theirs'],
    ] as const) {
      await vi.waitFor(() => expect(following[who].names()).toContain(completed));
      expect(following[who].texts()).toEqual(wholeRun(text));
      await following[who].stop();
    }
    expect(() => app.events({ ...scope, principal: { id: '' } })).toThrow(/principal/);
  });

  test('one whose payload does not match its schema any more is left out, and logged once', async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const { app, store } = await start({ logger });
    const key = { namespace: 'anonymous', contextId: 'chat' };
    const event = (eventId: string, payload: unknown): StoredEvent => ({
      name: 'answer',
      meta: { runId: 'r', contextId: 'chat', eventId },
      payload,
    });
    await store.append(key, event('first', { text: 'first' }));
    await store.append(key, event('old', { words: 'of before' }));
    await store.append(key, event('older', { words: 'of before' }));
    await store.append(key, event('new', { text: 'new' }));
    for (const _ of [1, 2]) {
      const following = read(app.events(scope, { after: event('first', {}).meta }));
      await vi.waitFor(() => expect(following.seen).toHaveLength(1));
      expect(following.texts()).toEqual(['answer:new']);
      await following.stop();
    }
    const left = logger.warn.mock.calls.filter(([text]) => String(text).includes('left out'));
    expect(left).toHaveLength(1);
    expect(left[0]?.[0]).toContain('answer');
  });

  test('one whose schema throws is left out, too, and ends nothing', async () => {
    const Address = S.String.pipe(
      S.decodeTo(S.instanceOf(URL), {
        decode: SchemaGetter.transform((text) => new URL(text)),
        encode: SchemaGetter.transform((url) => url.href),
      }),
    );
    const Link = AgentNetworkEvent.of('link', S.Struct({ to: Address }));
    const logger = { warn: vi.fn(), error: vi.fn() };
    const { app, store } = await start({ logger });
    const links = ['no address', 'https://a.test/', 'neither', 'https://b.test/'];
    for (const [index, to] of links.entries()) {
      const meta = { runId: 'r', contextId: 'chat', eventId: `${index}` };
      const event = { name: 'link', meta, payload: { to } };
      await store.append({ namespace: 'anonymous', contextId: 'chat' }, event);
    }
    const following = read(app.events(scope, { after: scope, events: [Link, Answer] }));
    await vi.waitFor(() => expect(following.seen).toHaveLength(2));
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    await vi.waitFor(() => expect(following.names()).toEqual(['link', 'link', 'answer']));
    expect(following.seen[0]?.payload).toEqual({ to: new URL('https://a.test/') });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('left out "link" (0)'),
      expect.objectContaining({ event: 'link' }),
    );
    await following.stop();
  });
});

describe.each(WHERE)('app.events, runs %s: child runs', (_, isThere) => {
  beforeEach(() => {
    isElsewhere = isThere;
  });

  /** `look` with depth 2 begins one with depth 1 in a conversation of its own, and so on. */
  async function startLooking() {
    const steps = [gate(), gate(), gate()] as const;
    const make = (setup: AgentNetworkSetupOptions) =>
      AgentNetwork.setup(({ mainChannel, registerAgent }) => {
        registerAgent(
          Agent.of('looker')
            .listensTo([Look])
            .emits([Look, Token, Found])
            .logic(async ({ triggerEvent, emit, run }) => {
              const { depth } = triggerEvent.payload;
              await emit(Token.make({ text: `${depth}` }));
              await steps[depth as 0]?.wait;
              if (depth > 0) await run(Look.make({ depth: depth - 1 }), { until: Found });
              emit(Found.make({ depth }));
            }),
        )
          .subscribe(mainChannel)
          .publishTo(mainChannel);
      }, setup);
    const inner = createInMemoryNetworkStore({ durable: isElsewhere });
    const reads = { ofRuns: 0 };
    const readRun: AgentNetworkStore['readRun'] = async (...asked) => {
      const events = await inner.readRun(...asked);
      reads.ofRuns++;
      return events;
    };
    const { app } = await startWhere(make, { store: { ...inner, readRun } });
    return { app, steps, reads };
  }
  /** `name:depth of its run`. */
  const labels = (events: ReadonlyArray<Envelope>): string[] => {
    const depths = new Map<string, number>();
    for (const { name, meta, payload } of events) {
      if (name === 'look') depths.set(meta.runId, (payload as { depth: number }).depth);
    }
    return events.map(({ name, meta }) => `${name}:${depths.get(meta.runId) ?? '?'}`);
  };
  const one = (depth: number, inside: string[] = []): string[] =>
    gets([
      `look:${depth}`,
      `token:${depth}`,
      ...(depth > 0 ? [`${childStarted}:${depth}`, ...inside, `${childEnded}:${depth}`] : []),
      `found:${depth}`,
      `${completed}:${depth}`,
    ]);
  const ended = [`${completed}:2`];
  /** The last that comes of it before it is let go. */
  const begun = (depth: number): string => (isElsewhere ? `look:${depth}` : `token:${depth}`);

  test('that they begin and end, and with `children` all of them, in between', async () => {
    const { app, steps } = await startLooking();
    const without = read(app.events(scope));
    const having = read(app.events(scope, { children: true }));
    for (const step of steps) step.open();
    const run = await app.start(Look.make({ depth: 2 }), scope);
    await run.outcome();
    await vi.waitFor(() => expect(labels(having.seen)).toEqual(expect.arrayContaining(ended)));
    await vi.waitFor(() => expect(labels(without.seen)).toEqual(expect.arrayContaining(ended)));
    expect(labels(without.seen)).toEqual(one(2));
    expect(labels(having.seen)).toEqual(one(2, one(1, one(0))));

    // Again from the store, where tokens are not.
    const [first] = without.seen as [Envelope];
    const again = read(app.events(scope, { children: true, after: first.meta }));
    await vi.waitFor(() =>
      expect(labels(again.seen)).toEqual(expect.arrayContaining([`${completed}:?`])),
    );
    expect(again.names()).toEqual(
      having
        .names()
        .filter((name) => name !== 'token')
        .slice(1),
    );
    for (const reading of [without, having, again]) await reading.stop();
  });

  test('one that goes on at the position comes from its beginning, once', async () => {
    const { app, steps } = await startLooking();
    const first = read(app.events(scope, { children: true }));
    steps[2].open();
    await app.start(Look.make({ depth: 2 }), scope);
    await vi.waitFor(() => expect(labels(first.seen)).toContain(begun(1)));
    const position = first.seen.find(({ name }) => name === childStarted) as Envelope;
    await first.stop();

    const [going, over] = [app, app].map(() =>
      app.events(scope, { children: true, after: position.meta }),
    ) as [AsyncIterable<Envelope>, AsyncIterable<Envelope>];
    const live = read(going);
    await vi.waitFor(() => expect(labels(live.seen)).toEqual(['look:1']));
    steps[1].open();
    steps[0].open();
    await vi.waitFor(() => expect(live.names().filter((n) => n === completed)).toHaveLength(3));
    expect(labels(live.seen)).toEqual([
      ...one(1, one(0)).filter((label) => label !== 'token:1'),
      `${childEnded}:?`,
      'found:?',
      `${completed}:?`,
    ]);
    // The same once all is over, but for what is not stored.
    const late = read(over);
    await vi.waitFor(() => expect(late.names().filter((n) => n === completed)).toHaveLength(3));
    expect(idsOf(late.seen)).toEqual(idsOf(live.seen.filter(isDurable)));
    for (const reading of [live, late]) await reading.stop();
  });

  test('one that goes on now has its next events, not those of before', async () => {
    const { app, steps, reads } = await startLooking();
    const first = read(app.events(scope, { children: true }));
    steps[2].open();
    steps[1].open();
    await app.start(Look.make({ depth: 2 }), scope);
    await vi.waitFor(() => expect(labels(first.seen)).toContain(begun(0)));
    const before = first.seen.length;

    const { ofRuns } = reads;
    const following = read(app.events(scope, { children: true }));
    // Where the three runs of another process are now, it has to look up.
    if (isElsewhere)
      await vi.waitFor(() => expect(reads.ofRuns).toBeGreaterThanOrEqual(ofRuns + 3));
    expect(following.seen).toEqual([]);
    steps[0].open();
    await vi.waitFor(() => expect(first.names().filter((n) => n === completed)).toHaveLength(3));
    await vi.waitFor(() =>
      expect(following.names().filter((n) => n === completed)).toHaveLength(3),
    );
    expect(idsOf(following.seen)).toEqual(idsOf(first.seen.slice(before)));
    for (const reading of [first, following]) await reading.stop();
  });

  test('ChildRunEnded can be asked for by its definition', async () => {
    const { app, steps } = await startLooking();
    const following = read(app.events(scope, { events: [ChildRunEnded] }));
    for (const step of steps) step.open();
    await app.start(Look.make({ depth: 1 }), scope);
    await vi.waitFor(() => expect(following.seen).toHaveLength(1));
    expect(following.seen[0]?.payload.status).toBe('completed');
    await following.stop();
  });
});

describe('app.events: its end', () => {
  test('return() ends it at once, also while it waits, and leaves nothing behind', async () => {
    const { app, network } = await start();
    const iterator = app.events(scope)[Symbol.asyncIterator]();
    const waiting = [iterator.next(), iterator.next()];
    await iterator.return?.();
    expect(await Promise.all(waiting)).toEqual([
      { done: true, value: undefined },
      { done: true, value: undefined },
    ]);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    const { watchers } = network.getRunRegistry();
    // The store has yet to say where "now" was.
    await vi.waitFor(() => expect(watchers()).toBe(0));

    // One that was never read has nothing to leave.
    const unread = app.events(scope)[Symbol.asyncIterator]();
    await vi.waitFor(() => expect(watchers()).toBe(0));
    await unread.return?.();
    expect(await unread.next()).toEqual({ done: true, value: undefined });
  });

  test('ends with the app, after the last events of its runs', async () => {
    const { app } = await start();
    const following = read(app.events(scope));
    await app.start(Ask.make({ text: 'slow' }), scope);
    await vi.waitFor(() => expect(following.texts()).toContain('token:slow-2'));
    await app.stop();
    // Nothing is left to read once the app has stopped: its store may be closed now.
    const last = following.names().at(-1);
    expect(last).toBe(cancelled);
    await following.done;

    const { events } = await app.history(scope).context();
    const after = read(app.events(scope, { after: events[0]?.meta }));
    await after.done;
    expect(idsOf(after.seen)).toEqual(idsOf(events.slice(1)));
  });

  test('one that nobody reads any more does not hold up the app', async () => {
    const { app } = await start();
    const iterator = app.events(scope)[Symbol.asyncIterator]();
    const first = iterator.next();
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    await first;
    const before = performance.now();
    await app.stop();
    expect(performance.now() - before).toBeLessThan(1_000);
  });
});

describe('app.events: a store that fails', () => {
  /** A store whose `readContext` fails `failures` more times, or never answers those. */
  function failing(how: 'fails' | 'does not answer' = 'fails') {
    const store = createInMemoryNetworkStore();
    const state = { failures: 0, reads: 0 };
    const readContext: AgentNetworkStore['readContext'] = async (key, options) => {
      state.reads++;
      if (state.failures-- > 0) {
        if (how === 'does not answer') await new Promise(() => {});
        throw new Error('the store is away');
      }
      return store.readContext(key, options);
    };
    return { store: { ...store, readContext }, state };
  }

  test.each([
    'fails',
    'does not answer',
  ] as const)('is asked again a few times when it %s; nothing is lost', async (how) => {
    const { store, state } = failing(how);
    const { app } = await start({ store, storeTimeout: 50 });
    state.failures = 2;
    const following = read(app.events(scope));
    await vi.waitFor(() => expect(state.failures).toBeLessThan(0));
    for (const text of ['one', 'two']) {
      state.failures = 1;
      await (await app.start(Ask.make({ text }), scope)).outcome();
      const isOver = `answer:${text}`;
      await vi.waitFor(() => expect(following.texts()).toContain(isOver), 5_000);
      await vi.waitFor(() => expect(following.names().at(-1)).toBe(completed));
    }
    expect(following.texts()).toEqual([...wholeRun('one'), ...wholeRun('two')]);
    await following.stop();
  });

  test('has an event that the store has after all, once, where the store has it', async () => {
    const store = createInMemoryNetworkStore();
    const late: Array<() => Promise<void>> = [];
    // It takes the answer of the first run, and does not say so. The network tries it again, and
    // gives up.
    const append: AgentNetworkStore['append'] = async (into, event, guard) => {
      if (event.name !== Answer.name || (event.payload as { text: string }).text !== 'one') {
        return store.append(into, event, guard);
      }
      late.push(() => store.append(into, event));
      return new Promise(() => {});
    };
    const { app } = await start({ store: { ...store, append }, storeTimeout: 20 });
    const following = read(app.events(scope));
    await (await app.start(Ask.make({ text: 'one' }), scope)).outcome();
    await vi.waitFor(() => expect(following.names().at(-1)).toBe(RunLifecycleEvent.failed));
    for (const arrive of late) await arrive();
    await (await app.start(Ask.make({ text: 'two' }), scope)).outcome();
    await vi.waitFor(() => expect(following.names().at(-1)).toBe(completed));
    expect(following.texts()).toEqual([
      ...wholeRun('one').slice(0, -2),
      RunLifecycleEvent.failed,
      'answer:one',
      ...wholeRun('two'),
    ]);
    const { events } = await app.history(scope).context();
    expect(idsOf(following.seen.filter(isDurable))).toEqual(idsOf(events));
    await following.stop();
  });

  test('that goes on failing ends it with its error, also at the start', async () => {
    const { store, state } = failing();
    const { app } = await start({ store });
    state.failures = Number.POSITIVE_INFINITY;
    const following = read(app.events(scope));
    await expect(following.done).rejects.toThrow('the store is away');
    expect(state.reads).toBeGreaterThan(1);
  }, 10_000);
});
