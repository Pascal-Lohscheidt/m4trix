import { describe, expect, expectTypeOf, it } from 'vitest';
import { childContextPrefix } from '../child-context.js';
import { randomFrom } from '../random.spec-helper.js';
import {
  type AgentNetworkStore,
  type AgentNetworkStoreKey,
  ANONYMOUS_NAMESPACE,
  type EventPage,
  principalNamespace,
  type ReadContextOptions,
  type StoredEvent,
} from './agent-network-store.js';
import { unique } from './contract-fixtures.js';
import {
  createInMemoryNetworkStore,
  DEFAULT_IN_MEMORY_STORE_MAX_CONTEXTS,
  DEFAULT_IN_MEMORY_STORE_TTL,
} from './inmemory-network-store.js';
import type { RunGuard, RunLedger, RunRef } from './run-ledger.js';
import { runStoreContract, type StoreContractTestApi } from './store-contract.js';

describe('principalNamespace', () => {
  it('is that of the principal, or of anonymous runs without one', () => {
    expect(principalNamespace('alice')).toBe('principal:alice');
    // A principal may have any id: this one gets no anonymous history.
    expect(principalNamespace('anonymous')).toBe('principal:anonymous');
    expect(principalNamespace()).toBe(ANONYMOUS_NAMESPACE);
    // As in `principalNamespace(user?.id)`.
    expect(principalNamespace(undefined)).toBe(ANONYMOUS_NAMESPACE);
    expectTypeOf(principalNamespace).toEqualTypeOf<(principalId?: string) => string>();
  });
});

describe('createInMemoryNetworkStore', () => {
  runStoreContract({ describe, it, expect }, () => createInMemoryNetworkStore());

  describe('with only the required methods', () => {
    // The contract skips the optional methods' cases for stores that leave them out.
    runStoreContract({ describe, it, expect }, () => {
      const {
        readLatest: _readLatest,
        deleteContext: _deleteContext,
        ...required
      } = createInMemoryNetworkStore();
      return required;
    });
  });

  /** A clock the test moves by hand. */
  const manualClock = (start = 1_000_000) => {
    let now = start;
    return {
      clock: { currentTimeMillisUnsafe: () => now },
      advance: (millis: number) => {
        now += millis;
      },
    };
  };

  const key = (contextId: string, namespace = 'anonymous'): AgentNetworkStoreKey => ({
    namespace,
    contextId,
  });

  const event = (contextId: string, name: string, runId = 'run-1'): StoredEvent => ({
    name,
    meta: { runId, contextId },
    payload: {},
  });

  const contextNames = async (store: AgentNetworkStore, contextId: string): Promise<string[]> =>
    (await store.readContext(key(contextId))).events.map((e) => e.name);

  const MINUTE = 60_000;

  /** Begins a run in the conversation. */
  const openRun = async (
    store: AgentNetworkStore,
    contextId: string,
    namespace?: string,
  ): Promise<RunRef> => {
    const { run } = await (store.runs as RunLedger).open({
      key: key(contextId, namespace),
      runId: unique('run'),
      start: event(contextId, 'e'),
      owner: 'process',
      leaseMs: MINUTE,
      network: 'network',
      slot: 'exclusive',
      data: null,
    });
    return run;
  };

  describe('ttl', () => {
    it('drops a context ttl after its last event', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: '10 minutes', clock });
      await store.append(key('ctx'), event('ctx', 'a'));

      advance(10 * MINUTE - 1);
      expect(await contextNames(store, 'ctx')).toEqual(['a']);

      advance(1);
      expect(await contextNames(store, 'ctx')).toEqual([]);
      expect(await store.readRun(key('ctx'), 'run-1')).toEqual([]);
    });

    it('every event restarts the ttl; reads do not', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: '10 minutes', clock });
      await store.append(key('ctx'), event('ctx', 'a'));
      advance(8 * MINUTE);
      await store.append(key('ctx'), event('ctx', 'b'));

      advance(8 * MINUTE);
      expect(await contextNames(store, 'ctx')).toEqual(['a', 'b']);

      advance(2 * MINUTE);
      expect(await contextNames(store, 'ctx')).toEqual([]);
    });

    it('an expired context starts over on its next event', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: '1 minute', clock });
      await store.append(key('ctx'), event('ctx', 'old'));
      advance(MINUTE);

      await store.append(key('ctx'), event('ctx', 'new'));

      expect(await contextNames(store, 'ctx')).toEqual(['new']);
    });

    it('defaults to 30 minutes', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ clock });
      await store.append(key('ctx'), event('ctx', 'a'));

      advance(30 * MINUTE - 1);
      expect(await contextNames(store, 'ctx')).toEqual(['a']);
      advance(1);
      expect(await contextNames(store, 'ctx')).toEqual([]);
      expect(DEFAULT_IN_MEMORY_STORE_TTL).toBe('30 minutes');
    });

    it('Infinity keeps contexts until they are evicted', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: Number.POSITIVE_INFINITY, clock });
      await store.append(key('ctx'), event('ctx', 'a'));

      advance(365 * 24 * 60 * MINUTE);

      expect(await contextNames(store, 'ctx')).toEqual(['a']);
    });
  });

  describe('maxContexts', () => {
    it('evicts the least recently used context once a new one goes over the cap', async () => {
      const store = createInMemoryNetworkStore({ maxContexts: 2 });
      await store.append(key('a'), event('a', 'a1'));
      await store.append(key('b'), event('b', 'b1'));
      // Reading `a` makes `b` the least recently used.
      await store.readContext(key('a'));

      await store.append(key('c'), event('c', 'c1'));

      expect(await contextNames(store, 'a')).toEqual(['a1']);
      expect(await contextNames(store, 'b')).toEqual([]);
      expect(await contextNames(store, 'c')).toEqual(['c1']);
    });

    it('counts the same contextId in two namespaces as two contexts', async () => {
      const store = createInMemoryNetworkStore({ maxContexts: 1 });
      await store.append(key('ctx', 'principal:alice'), event('ctx', 'alice'));
      await store.append(key('ctx', 'principal:bob'), event('ctx', 'bob'));

      expect((await store.readContext(key('ctx', 'principal:alice'))).events).toEqual([]);
      expect(
        (await store.readContext(key('ctx', 'principal:bob'))).events.map((e) => e.name),
      ).toEqual(['bob']);
    });

    it('expired contexts make room before live ones are evicted', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: '10 minutes', maxContexts: 2, clock });
      await store.append(key('old'), event('old', 'o1'));
      advance(5 * MINUTE);
      await store.append(key('live'), event('live', 'l1'));
      // `old` is now the most recently used, but its last event is the oldest.
      await store.readContext(key('old'));
      advance(5 * MINUTE);

      await store.append(key('new'), event('new', 'n1'));

      expect(await contextNames(store, 'live')).toEqual(['l1']);
      expect(await contextNames(store, 'new')).toEqual(['n1']);
      expect(await contextNames(store, 'old')).toEqual([]);
    });

    describe('with conversations of child runs', () => {
      const child = (chat: string, name: string) => `${childContextPrefix(chat)}${name}`;
      const [a1, a2, a3] = ['1', '2', '3'].map((name) => child('a', name)) as [
        string,
        string,
        string,
      ];
      const open = () => {
        const store = createInMemoryNetworkStore({ maxContexts: 3 });
        const add = (contextId: string, name = 'e') =>
          store.append(key(contextId), event(contextId, name));
        const runs = store.runs as RunLedger;
        const goingOn = new Map<string, RunRef>();
        return {
          add,
          begin: async (contextId: string) => {
            goingOn.set(contextId, await openRun(store, contextId));
          },
          end: (contextId: string) => runs.close(goingOn.get(contextId) as RunRef),
          kept: async () => {
            const all = ['a', a1, a2, a3, 'b', 'c', 'd'];
            const names = await Promise.all(all.map((each) => contextNames(store, each)));
            return all.filter((_, at) => names[at]?.length);
          },
        };
      };

      it('those that are over make room before a chat has to', async () => {
        const { add, begin, end, kept } = open();
        await add('a');
        for (const each of [a1, a2, a3]) {
          await begin(each);
          await end(each);
        }
        expect(await kept()).toEqual(['a', a2, a3]);

        await add('b');
        expect(await kept()).toEqual(['a', a3, 'b']);
        await add('c');
        expect(await kept()).toEqual(['a', 'b', 'c']);
        await add('d');
        expect(await kept()).toEqual(['b', 'c', 'd']);
      });

      it('those that go on stay, whatever else has to go', async () => {
        const { add, begin, end, kept } = open();
        for (const each of ['b', 'c']) await add(each);
        for (const each of [a1, a2]) await begin(each);
        expect(await kept()).toEqual([a1, a2, 'c']);

        await end(a2);
        await add('d');
        expect(await kept()).toEqual([a1, 'c', 'd']);
        await begin(a3);
        expect(await kept()).toEqual([a1, a3, 'd']);
        await begin(a2);
        expect(await kept()).toEqual([a1, a2, a3]);
        // Nothing else is left: over the cap until one of them is over.
        await add('a');
        expect(await kept()).toEqual(['a', a1, a2, a3]);
      });

      it('one in which another run has begun goes on', async () => {
        const { add, begin, end, kept } = open();
        await begin(a1);
        await end(a1);
        await begin(a1);
        for (const each of ['b', 'c', 'd']) await add(each);

        expect(await kept()).toEqual([a1, 'c', 'd']);
      });
    });

    it('does not look at thousands of contexts that may not go, for each new one', async () => {
      const count = 10_000;
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: '1 minute', maxContexts: 10, clock });
      const refs: RunRef[] = [];
      const began = performance.now();
      for (let i = 0; i < count; i++) refs.push(await openRun(store, `ctx-${i}`));
      // From here on they would have expired, too, but for their runs.
      advance(MINUTE);
      for (let i = 0; i < count; i++) await store.append(key('chat'), event('chat', 'e'));
      // It took half a minute.
      expect(performance.now() - began).toBeLessThan(5_000);

      for (const ref of refs) await store.runs?.close(ref);
      await store.append(key('new'), event('new', 'e'));
      const kept = await Promise.all(
        [count - 10, count - 9, count - 1].map((i) => contextNames(store, `ctx-${i}`)),
      );
      expect(kept).toEqual([[], ['e'], ['e']]);
    });

    describe('with several users', () => {
      const of = (user: string, contextId: string) => key(contextId, `principal:${user}`);
      const has = async (store: AgentNetworkStore, user: string, contextIds: string[]) => {
        const ends = await store.readEnds?.(contextIds.map((each) => of(user, each)));
        return contextIds.filter((_, at) => ends?.[at] !== undefined);
      };
      const add = (store: AgentNetworkStore, user: string, ...contextIds: string[]) =>
        contextIds.reduce(
          (before, each) => before.then(() => store.append(of(user, each), event(each, 'e'))),
          Promise.resolve(),
        );
      const begin = (store: AgentNetworkStore, user: string, contextId: string) =>
        openRun(store, contextId, `principal:${user}`);

      it('one who begins ever new ones pushes out only their own', async () => {
        const store = createInMemoryNetworkStore({ maxContexts: 5 });
        const child = `${childContextPrefix('b1')}task`;
        await add(store, 'bob', 'b1', child);
        const many = Array.from({ length: 50 }, (_, i) => `a${i}`);
        await add(store, 'alice', ...many);

        expect(await has(store, 'bob', ['b1', child])).toEqual(['b1', child]);
        expect(await has(store, 'alice', many)).toEqual(['a47', 'a48', 'a49']);
      });

      it('of two who have as many, the one goes first who was away for longer', async () => {
        const store = createInMemoryNetworkStore({ maxContexts: 4 });
        await add(store, 'alice', 'a1', 'a2');
        await add(store, 'bob', 'b1', 'b2');
        await store.readContext(of('alice', 'a1'));

        await add(store, 'carol', 'c1');
        expect(await has(store, 'bob', ['b1', 'b2'])).toEqual(['b2']);
        expect(await has(store, 'alice', ['a1', 'a2'])).toEqual(['a1', 'a2']);
      });

      it('nobody loses one in which a run goes on, or the one that is new', async () => {
        const store = createInMemoryNetworkStore({ maxContexts: 3 });
        for (const each of ['a1', 'a2', 'a3']) await begin(store, 'alice', each);
        await add(store, 'bob', 'b1');
        expect(await has(store, 'alice', ['a1', 'a2', 'a3'])).toEqual(['a1', 'a2', 'a3']);
        expect(await has(store, 'bob', ['b1'])).toEqual(['b1']);
        // Alice has the most, but none that may go.
        await add(store, 'carol', 'c1');
        expect(await has(store, 'bob', ['b1'])).toEqual([]);
        expect(await has(store, 'carol', ['c1'])).toEqual(['c1']);
      });

      it('does not look at thousands of users, for each new conversation', async () => {
        const count = 20_000;
        const store = createInMemoryNetworkStore({ maxContexts: count });
        const began = performance.now();
        // Half of them have a run that goes on.
        for (let i = 0; i < count; i++) {
          if (i % 2) await begin(store, `user-${i}`, 'chat');
          else await add(store, `user-${i}`, 'chat');
        }
        for (let i = 0; i < count; i++) await add(store, 'alice', `a${i}`);
        // It takes more than a minute when each one is looked at.
        expect(performance.now() - began).toBeLessThan(10_000);

        expect(await has(store, 'user-0', ['chat'])).toEqual([]);
        expect(await has(store, 'user-1', ['chat'])).toEqual(['chat']);
        expect(await has(store, `user-${count - 2}`, ['chat'])).toEqual(['chat']);
      });

      it('keeps what a store would that looks at all of them', async () => {
        type Kept = { user: string; id: string; isChild: boolean; used: number; run?: RunRef };
        const users = ['alice', 'bob', 'carol'] as const;
        const ids = ['1', '2', '3', '4'].flatMap((id) => [id, `${childContextPrefix(id)}task`]);
        for (let seed = 0; seed < 300; seed++) {
          const random = randomFrom(seed);
          const maxContexts = 2 + random.upTo(6);
          const store = createInMemoryNetworkStore({ maxContexts });
          let time = 0;
          let kept: Kept[] = [];
          /** When something was last done with those of a user. */
          const seen = new Map<string, number>();
          const ofUser = (user: string) => kept.filter((each) => each.user === user);
          const remove = (it: Kept): void => {
            kept = kept.filter((each) => each !== it);
            seen.set(it.user, time++);
          };
          const makeRoom = (added: Kept): void => {
            while (kept.length > maxContexts) {
              const mayGo = kept.filter((each) => each !== added && !each.run);
              const [next] = mayGo.sort(
                (a, b) =>
                  ofUser(b.user).length - ofUser(a.user).length ||
                  (seen.get(a.user) as number) - (seen.get(b.user) as number) ||
                  Number(b.isChild) - Number(a.isChild) ||
                  a.used - b.used,
              );
              if (!next) return;
              remove(next);
            }
          };
          for (let step = 0; step < 60; step++) {
            const user = random.oneOf(users);
            const id = random.oneOf(ids as [string, ...string[]]);
            const known = kept.find((each) => each.user === user && each.id === id);
            const use = (it: Kept): void => {
              it.used = time++;
              seen.set(user, time++);
            };
            const make = (): Kept => {
              const made = known ?? { user, id, isChild: id.length > 1, used: 0 };
              use(made);
              if (!known) {
                kept.push(made);
                makeRoom(made);
                use(made);
              }
              return made;
            };
            if (random.chance(0.1)) {
              await store.deleteContext?.(of(user, id));
              const gone = ofUser(user).filter(
                (each) => each.id === id || each.id.startsWith(childContextPrefix(id)),
              );
              for (const each of gone) remove(each);
            } else if (random.chance(0.3)) {
              await store.readContext(of(user, id));
              if (known) use(known);
            } else if (known?.run) {
              await store.runs?.close(known.run);
              known.run = undefined;
              use(known);
            } else if (random.chance(0.4)) {
              const run = await begin(store, user, id);
              make().run = run;
            } else {
              await add(store, user, id);
              make();
            }
          }
          for (const user of users) {
            const expected = ids.filter((id) => ofUser(user).some((each) => each.id === id));
            expect(await has(store, user, ids), `seed ${seed}, ${user}`).toEqual(expected);
          }
        }
      });
    });

    it('defaults to 1000 contexts', async () => {
      const store = createInMemoryNetworkStore();
      for (let i = 0; i <= 1000; i++) await store.append(key(`ctx-${i}`), event(`ctx-${i}`, 'e'));

      expect(await contextNames(store, 'ctx-0')).toEqual([]);
      expect(await contextNames(store, 'ctx-1')).toEqual(['e']);
      expect(await contextNames(store, 'ctx-1000')).toEqual(['e']);
      expect(DEFAULT_IN_MEMORY_STORE_MAX_CONTEXTS).toBe(1000);
    });
  });

  describe('readLatest', () => {
    it('is implemented, so the contract checks it', async () => {
      const store = createInMemoryNetworkStore();
      await store.append(key('ctx'), event('ctx', 'checkpoint'));

      expect(typeof store.readLatest).toBe('function');
      expect((await store.readLatest?.(key('ctx'), ['checkpoint']))?.event.name).toBe('checkpoint');
    });

    it('is undefined for an expired context', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: '1 minute', clock });
      await store.append(key('ctx'), event('ctx', 'checkpoint'));
      advance(MINUTE);

      expect(await store.readLatest?.(key('ctx'), ['checkpoint'])).toBeUndefined();
    });
  });

  it('looks at no more events than a page has', async () => {
    const store = createInMemoryNetworkStore();
    for (let index = 0; index < 1_000; index++) {
      const meta = { runId: 'r', contextId: 'c', eventId: `e${index}` };
      await store.append(key('c'), { name: 'said', meta, payload: {} });
    }
    let asked = 0;
    const names = Object.assign(['said'], {
      includes: () => {
        asked++;
        return true;
      },
    });
    const { after: head, before: cursor } = await store.readContext(key('c'), { limit: 10, names });
    // One more says that there are more.
    expect(asked).toBe(11);
    const older = await store.readContext(key('c'), { limit: 10, names, before: cursor });
    expect(older.events.at(-1)?.meta.eventId).toBe('e989');
    expect(asked).toBe(22);
    const newer = await store.readContext(key('c'), { limit: 5, names, after: older.after });
    expect(newer.events[0]?.meta.eventId).toBe('e990');
    expect((await store.readContext(key('c'), { limit: 10, names, after: head })).events).toEqual(
      [],
    );
    expect(asked).toBe(27);
  });

  describe('cursors', () => {
    it('reads a cursor it did not hand out like one of a history that is gone', async () => {
      const store = createInMemoryNetworkStore();
      await store.append(key('ctx'), event('ctx', 'a'));
      const current = await store.readContext(key('ctx'));

      // After it: the history from its start, flagged as a reset; before it: nothing.
      expect(await store.readContext(key('ctx'), { after: '1:x' })).toEqual({
        ...current,
        reset: true,
      });
      expect(await store.readContext(key('ctx'), { before: 'nonsense' })).toEqual({ events: [] });
    });

    it('after a cursor of a deleted context, the new history is read from its start', async () => {
      const store = createInMemoryNetworkStore();
      await store.append(key('ctx'), event('ctx', 'old'));
      const { after: head, before: cursor } = await store.readContext(key('ctx'));
      await store.deleteContext?.(key('ctx'));
      await store.append(key('ctx'), event('ctx', 'new-1', 'run-2'));
      await store.append(key('ctx'), event('ctx', 'new-2', 'run-2'));
      const newest = await store.readContext(key('ctx'), { limit: 1 });

      // Every event of the new history was appended after the old one; the page says the cursor
      // was stale, so state derived from the old history is not carried over.
      const page = await store.readContext(key('ctx'), { after: head });
      expect(page.events.map((e) => e.name)).toEqual(['new-1', 'new-2']);
      expect(page.reset).toBe(true);
      expect(cursor).toBeUndefined();
      // Nothing of the new history is older than a page of the deleted one.
      expect(await store.readContext(key('ctx'), { before: head })).toEqual({ events: [] });
      expect(newest.after).not.toEqual(head);
    });

    it('a cursor of an expired context is stale, with or without a new history', async () => {
      const { clock, advance } = manualClock();
      const store = createInMemoryNetworkStore({ ttl: '10 minutes', clock });
      await store.append(key('ctx'), event('ctx', 'old'));
      const { after: head } = await store.readContext(key('ctx'));

      advance(10 * MINUTE);
      expect(await store.readContext(key('ctx'), { after: head })).toEqual({
        events: [],
        reset: true,
      });

      await store.append(key('ctx'), event('ctx', 'new', 'run-2'));
      const page = await store.readContext(key('ctx'), { after: head });
      expect(page.events.map((e) => e.name)).toEqual(['new']);
      expect(page.reset).toBe(true);
    });

    it('a cursor of an evicted context is stale', async () => {
      const store = createInMemoryNetworkStore({ maxContexts: 1 });
      await store.append(key('a'), event('a', 'old'));
      const { after: head } = await store.readContext(key('a'));

      await store.append(key('b'), event('b', 'other'));
      expect(await store.readContext(key('a'), { after: head })).toEqual({
        events: [],
        reset: true,
      });
    });

    it('a cursor of another context is stale', async () => {
      const store = createInMemoryNetworkStore();
      await store.append(key('a'), event('a', 'a-1'));
      await store.append(key('b'), event('b', 'b-1'));
      const { after: head } = await store.readContext(key('a'));

      const page = await store.readContext(key('b'), { after: head });
      expect(page.events.map((e) => e.name)).toEqual(['b-1']);
      expect(page.reset).toBe(true);
    });
  });

  describe('options', () => {
    it.each([0, -1, 1.5, Number.NaN])('rejects maxContexts %s', (maxContexts) => {
      expect(() => createInMemoryNetworkStore({ maxContexts })).toThrow(/maxContexts/);
    });

    it.each([0, -5, 'nonsense'])('rejects ttl %s', (ttl) => {
      expect(() =>
        // biome-ignore lint/suspicious/noExplicitAny: invalid input on purpose
        createInMemoryNetworkStore({ ttl: ttl as any }),
      ).toThrow(/ttl/);
    });
  });

  describe('the contract catches stores that break what the runtime relies on', () => {
    /** Runs the contract against `createStore`; resolves with the cases that failed. */
    const failingCases = async (createStore: () => AgentNetworkStore): Promise<string[]> => {
      const cases: Array<[string, () => Promise<void>]> = [];
      const path: string[] = [];
      runStoreContract(
        {
          describe: (name, body) => {
            path.push(name);
            body();
            path.pop();
          },
          it: (name, body) => {
            cases.push([[...path.slice(1), name].join(' > '), body]);
          },
          expect: (actual) => ({ toEqual: (expected) => expect(actual).toEqual(expected) }),
        },
        createStore,
      );
      const failed: string[] = [];
      for (const [name, body] of cases) await body().catch(() => failed.push(name));
      return failed;
    };

    it('the in-memory store passes every case', async () => {
      expect(await failingCases(() => createInMemoryNetworkStore())).toEqual([]);
    });

    it('a store that loses channels on context reads', async () => {
      const failed = await failingCases(() => {
        const inner = createInMemoryNetworkStore();
        const strip = (event: StoredEvent): StoredEvent => {
          const { channels: _channels, ...rest } = event;
          return rest;
        };
        return {
          ...inner,
          readContext: async (storeKey, options) => {
            const page = await inner.readContext(storeKey, options);
            return { ...page, events: page.events.map(strip) };
          },
        };
      });

      expect(failed).toContain('append and read > keeps the channels an event was published to');
    });

    it('a store that turns stored JSON into other values (e.g. reviving dates)', async () => {
      const failed = await failingCases(() => {
        const inner = createInMemoryNetworkStore();
        const revive = (event: StoredEvent): StoredEvent =>
          JSON.parse(JSON.stringify(event), (_key, value: unknown) =>
            typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? new Date(value) : value,
          ) as StoredEvent;
        return {
          ...inner,
          readRun: async (k, runId) => (await inner.readRun(k, runId)).map(revive),
        };
      });

      expect(failed).toContain(
        'append and read > keeps JSON payloads exactly: encoded values, empty containers, unicode',
      );
    });

    it('a store whose positions let a concurrent append land before a handed-out cursor', async () => {
      const failed = await failingCases(sequencedStore);

      expect(failed).toContain(
        'after > an event appended concurrently never lands before a cursor already handed out',
      );
    });
  });

  describe('types', () => {
    it('implements the async store interface', () => {
      const store = createInMemoryNetworkStore();
      expectTypeOf(store).toEqualTypeOf<AgentNetworkStore>();
      expectTypeOf(store.append).parameters.toEqualTypeOf<
        [AgentNetworkStoreKey, StoredEvent, (RunGuard | undefined)?]
      >();
      expectTypeOf(store.append).returns.toEqualTypeOf<Promise<void>>();
      expectTypeOf(store.readRun).parameters.toEqualTypeOf<[AgentNetworkStoreKey, string]>();
      expectTypeOf(store.readRun).returns.toEqualTypeOf<Promise<readonly StoredEvent[]>>();
      expectTypeOf(store.readContext).parameters.toEqualTypeOf<
        [AgentNetworkStoreKey, (ReadContextOptions | undefined)?]
      >();
      expectTypeOf(store.readContext).returns.toEqualTypeOf<Promise<EventPage>>();
      expectTypeOf<AgentNetworkStore['deleteContext']>().toEqualTypeOf<
        ((key: AgentNetworkStoreKey) => Promise<void>) | undefined
      >();
      expectTypeOf<AgentNetworkStoreKey>().toEqualTypeOf<{
        readonly namespace: string;
        readonly contextId: string;
      }>();
      expectTypeOf<EventPage>().toEqualTypeOf<{
        readonly events: readonly StoredEvent[];
        readonly before?: string;
        readonly after?: string;
        readonly reset?: true;
      }>();
      expectTypeOf<ReadContextOptions>().toEqualTypeOf<{
        readonly limit?: number;
        readonly before?: string;
        readonly after?: string;
        readonly names?: readonly string[];
      }>();
      expectTypeOf<AgentNetworkStore['readLatest']>().toEqualTypeOf<
        | ((
            key: AgentNetworkStoreKey,
            names: readonly string[],
          ) => Promise<{ readonly event: StoredEvent; readonly after: string } | undefined>)
        | undefined
      >();
    });

    it('runStoreContract takes injected test functions and a store factory', () => {
      expectTypeOf(runStoreContract).parameters.toEqualTypeOf<
        [StoreContractTestApi, () => AgentNetworkStore | Promise<AgentNetworkStore>]
      >();
      expectTypeOf(runStoreContract).returns.toEqualTypeOf<void>();
      // Vitest's own functions fit the injected API as they are.
      expectTypeOf({ describe, it, expect }).toMatchTypeOf<StoreContractTestApi>();
    });
  });
});

/**
 * A toy store that numbers each event when its append starts and makes it visible when the append
 * commits, in number order (a database sequence with transactions that commit out of order): an
 * append that commits late lands before events that were already read. Cursors are numbers.
 */
function sequencedStore(): AgentNetworkStore {
  let next = 0;
  const logs = new Map<string, Array<{ readonly seq: number; readonly event: StoredEvent }>>();
  const logOf = (storeKey: AgentNetworkStoreKey) => {
    const id = JSON.stringify([storeKey.namespace, storeKey.contextId]);
    const log = logs.get(id) ?? [];
    logs.set(id, log);
    return log;
  };
  return {
    append: async (storeKey, event) => {
      const seq = next++;
      if (seq % 2 === 0) await new Promise((resolve) => setTimeout(resolve, 2));
      const log = logOf(storeKey);
      log.push({ seq, event });
      log.sort((a, b) => a.seq - b.seq);
    },
    readRun: async (storeKey, runId) =>
      logOf(storeKey)
        .filter(({ event }) => event.meta.runId === runId)
        .map(({ event }) => event),
    readContext: async (storeKey, options = {}) => {
      const after = options.after === undefined ? -1 : Number(options.after);
      const newer = logOf(storeKey).filter(({ seq }) => seq > after);
      const last = newer[newer.length - 1];
      return {
        events: newer.map(({ event }) => event),
        ...(last !== undefined && { after: String(last.seq) }),
      };
    },
  };
}
