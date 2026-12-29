import { childContextPrefix } from '../child-context.js';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  StoredEvent,
} from './agent-network-store.js';
import { appendAll, freshKey, makeEvent, names, unique } from './contract-fixtures.js';
import { runLedgerContract } from './run-ledger-contract.js';

/**
 * The test functions `runStoreContract` registers its cases with. Vitest's and Jest's `describe`,
 * `it` and `expect` fit as they are; only `toEqual` is used.
 */
export type StoreContractTestApi = {
  readonly describe: (name: string, body: () => void) => void;
  readonly it: (name: string, body: () => Promise<void>) => void;
  readonly expect: (actual: unknown) => { toEqual(expected: unknown): void };
};

/** Creates the store under test; called once per case. */
export type CreateStore = () => AgentNetworkStore | Promise<AgentNetworkStore>;

/**
 * Registers the `AgentNetworkStore` contract as test cases, for checking a store adapter with the
 * test runner of your choice:
 *
 * ```ts
 * import { describe, expect, it } from 'vitest';
 * import { runStoreContract } from '@m4trix/core/testing';
 *
 * runStoreContract({ describe, it, expect }, () => createRedisNetworkStore(redis));
 * ```
 *
 * Every case uses its own namespaces and context ids, so the store may be shared between cases.
 * The cases of optional members (`readLatest`, `readEnds`, `deleteContext`, `check`, `runs`)
 * pass trivially for stores without them. With `runs` the suite also covers the whole `RunLedger`, run ends and claims
 * included; the cases of a ledger that is `durable` wait for short leases to run out.
 */
export function runStoreContract(test: StoreContractTestApi, createStore: CreateStore): void {
  const { describe, it, expect } = test;

  describe('AgentNetworkStore contract', () => {
    describe('append and read', () => {
      it('reads back appended events unchanged', async () => {
        const store = await createStore();
        const key = freshKey();
        const event = makeEvent(key, 'run-1', 'message', {
          text: 'hi',
          nested: { list: [1, 2, 3], flag: true, none: null },
        });
        await store.append(key, event);

        expect(await store.readRun(key, 'run-1')).toEqual([event]);
        expect((await store.readContext(key)).events).toEqual([event]);
      });

      it('keeps JSON payloads exactly: encoded values, empty containers, unicode', async () => {
        const store = await createStore();
        const key = freshKey();
        // What the runtime appends: payloads encoded with their event's schema (dates and big
        // numbers as strings), so a store must not turn them into other values on the way back.
        const payload = {
          at: '2026-01-02T03:04:05.000Z',
          amount: '12345678901234567890',
          count: 42,
          ratio: -0.25,
          text: 'grüße, 你好 ✓ "quoted" \\ \n',
          flags: [true, false, null],
          empty: { list: [], object: {} },
          nested: [{ deep: [{ deeper: 'x' }] }],
        };
        const event = makeEvent(key, 'run-1', 'message', payload);
        await store.append(key, event);

        const [run] = await store.readRun(key, 'run-1');
        const [context] = (await store.readContext(key)).events;
        for (const read of [run, context]) {
          expect(read?.payload).toEqual(payload);
          // Plain JSON: nothing a JSON round trip would change.
          expect(JSON.parse(JSON.stringify(read?.payload))).toEqual(read?.payload);
        }
      });

      it('keeps the channels an event was published to', async () => {
        const store = await createStore();
        const key = freshKey();
        const event: StoredEvent = {
          ...makeEvent(key, 'run-1', 'message'),
          channels: ['client', 'side'],
        };
        await store.append(key, event);

        // Every read returns them: resumed streams replay only the events of their channel.
        const [read] = await store.readRun(key, 'run-1');
        expect(read?.channels).toEqual(['client', 'side']);
        const [inContext] = (await store.readContext(key)).events;
        expect(inContext?.channels).toEqual(['client', 'side']);
        if (store.readLatest) {
          const latest = await store.readLatest(key, ['message']);
          expect(latest?.event.channels).toEqual(['client', 'side']);
        }
      });

      it('readRun returns the events of the run in append order', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [
          makeEvent(key, 'run-1', 'a'),
          makeEvent(key, 'run-1', 'b'),
          makeEvent(key, 'run-1', 'c'),
        ]);

        expect(names(await store.readRun(key, 'run-1'))).toEqual(['a', 'b', 'c']);
      });

      it('readRun leaves out the other runs of the context', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [
          makeEvent(key, 'run-1', 'a'),
          makeEvent(key, 'run-2', 'b'),
          makeEvent(key, 'run-1', 'c'),
          makeEvent(key, 'run-2', 'd'),
        ]);

        expect(names(await store.readRun(key, 'run-1'))).toEqual(['a', 'c']);
        expect(names(await store.readRun(key, 'run-2'))).toEqual(['b', 'd']);
        expect(await store.readRun(key, 'run-3')).toEqual([]);
      });

      it('readContext returns every run of the context in append order', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [
          makeEvent(key, 'run-1', 'a'),
          makeEvent(key, 'run-2', 'b'),
          makeEvent(key, 'run-1', 'c'),
        ]);

        const page = await store.readContext(key);
        expect(names(page.events)).toEqual(['a', 'b', 'c']);
        expect(page.before).toEqual(undefined);
      });

      it('reads of an unknown context are empty', async () => {
        const store = await createStore();
        const key = freshKey();

        expect(await store.readRun(key, 'run-1')).toEqual([]);
        const page = await store.readContext(key, { limit: 10 });
        expect(page.events).toEqual([]);
        expect(page.before).toEqual(undefined);
      });

      it('returns snapshots: changing a returned array does not change the store', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);

        const run = (await store.readRun(key, 'run-1')) as StoredEvent[];
        const page = (await store.readContext(key)).events as StoredEvent[];
        try {
          run.length = 0;
          page.length = 0;
        } catch {
          // Frozen arrays are snapshots too.
        }

        expect(names(await store.readRun(key, 'run-1'))).toEqual(['a', 'b']);
        expect(names((await store.readContext(key)).events)).toEqual(['a', 'b']);
      });
    });

    describe('append once per eventId', () => {
      it('an event appended again is stored once, in its first place', async () => {
        const store = await createStore();
        const key = freshKey();
        const event = makeEvent(key, 'run-1', 'a');
        await appendAll(store, key, [event, makeEvent(key, 'run-1', 'b')]);

        // A write that timed out for the caller but arrived, sent again.
        await store.append(key, event);
        await store.append(key, JSON.parse(JSON.stringify(event)));

        expect(names((await store.readContext(key)).events)).toEqual(['a', 'b']);
        expect(names(await store.readRun(key, 'run-1'))).toEqual(['a', 'b']);
      });

      it('an event appended several times at once is stored once', async () => {
        const store = await createStore();
        const key = freshKey();
        const event = makeEvent(key, 'run-1', 'a');

        await Promise.all(Array.from({ length: 5 }, () => store.append(key, event)));
        await store.append(key, makeEvent(key, 'run-1', 'b'));

        expect(names((await store.readContext(key)).events)).toEqual(['a', 'b']);
      });

      it('the same eventId in another context or namespace is another event', async () => {
        const store = await createStore();
        const key = freshKey();
        const event = makeEvent(key, 'run-1', 'a');
        const keys = [key, freshKey(key.namespace), { ...key, namespace: unique('principal:bob') }];

        for (const each of keys) await store.append(each, event);

        for (const each of keys) {
          expect((await store.readContext(each)).events).toEqual([event]);
        }
      });

      it('events without an eventId are all stored', async () => {
        const store = await createStore();
        const key = freshKey();
        const event: StoredEvent = {
          name: 'a',
          meta: { runId: 'run-1', contextId: key.contextId },
          payload: {},
        };
        await appendAll(store, key, [event, event]);

        expect((await store.readContext(key)).events).toEqual([event, event]);
      });
    });

    describe('paging', () => {
      it('limit returns the newest events, oldest first, with a `before` to older ones', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4', 'e5'].map((name, i) => makeEvent(key, `run-${i % 2}`, name)),
        );

        const page = await store.readContext(key, { limit: 2 });
        expect(names(page.events)).toEqual(['e4', 'e5']);
        expect(typeof page.before).toEqual('string');
      });

      it('walks back to the first event with before, then stops handing one out', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4', 'e5'].map((name) => makeEvent(key, 'run-1', name)),
        );

        const first = await store.readContext(key, { limit: 2 });
        const second = await store.readContext(key, { limit: 2, before: first.before });
        const third = await store.readContext(key, { limit: 2, before: second.before });

        expect(names(first.events)).toEqual(['e4', 'e5']);
        expect(names(second.events)).toEqual(['e2', 'e3']);
        expect(names(third.events)).toEqual(['e1']);
        expect(third.before).toEqual(undefined);
      });

      it('a page that ends exactly at the first event has no `before`', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4'].map((name) => makeEvent(key, 'run-1', name)),
        );

        const first = await store.readContext(key, { limit: 2 });
        const second = await store.readContext(key, { limit: 2, before: first.before });

        expect(names(second.events)).toEqual(['e1', 'e2']);
        expect(second.before).toEqual(undefined);
      });

      it('before without limit returns everything older than the cursor', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4'].map((name) => makeEvent(key, 'run-1', name)),
        );

        const newest = await store.readContext(key, { limit: 1 });
        const rest = await store.readContext(key, { before: newest.before });

        expect(names(rest.events)).toEqual(['e1', 'e2', 'e3']);
        expect(rest.before).toEqual(undefined);
      });

      it('a limit beyond the context size returns everything without a `before`', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);

        const page = await store.readContext(key, { limit: 50 });
        expect(names(page.events)).toEqual(['a', 'b']);
        expect(page.before).toEqual(undefined);
      });

      it('a cursor stays valid while newer events are appended', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4'].map((name) => makeEvent(key, 'run-1', name)),
        );

        const first = await store.readContext(key, { limit: 2 });
        await appendAll(store, key, [makeEvent(key, 'run-2', 'e5'), makeEvent(key, 'run-2', 'e6')]);
        const older = await store.readContext(key, { limit: 2, before: first.before });

        expect(names(first.events)).toEqual(['e3', 'e4']);
        expect(names(older.events)).toEqual(['e1', 'e2']);
        expect(names((await store.readContext(key, { limit: 2 })).events)).toEqual(['e5', 'e6']);
      });

      it('a page is full while there are more events, however large they are', async () => {
        const store = await createStore();
        const key = freshKey();
        // 2 MB in all: a database may have pages of its own, and end one at 1 MB.
        const large = (name: string) =>
          makeEvent(key, 'run-1', name, { text: 'x'.repeat(64 * 1024) });
        const rest = Array.from({ length: 31 }, (_, index) => `e${index + 1}`);
        await store.append(key, large('e0'));
        const { after: head } = await store.readContext(key);
        await appendAll(store, key, rest.map(large));

        const newest = await store.readContext(key, { limit: 25 });
        expect(names(newest.events)).toEqual(rest.slice(-25));
        const next = await store.readContext(key, { after: head, limit: 25 });
        expect(names(next.events)).toEqual(rest.slice(0, 25));
        expect(names((await store.readContext(key)).events)).toEqual(['e0', ...rest]);
        expect(names(await store.readRun(key, 'run-1'))).toEqual(['e0', ...rest]);
      });
    });

    describe('the `after` of a page', () => {
      it('every page with events has one; empty pages have none', async () => {
        const store = await createStore();
        const key = freshKey();
        expect((await store.readContext(key)).after).toEqual(undefined);
        await appendAll(
          store,
          key,
          ['a', 'b', 'c', 'd'].map((name) => makeEvent(key, 'run-1', name)),
        );

        const all = await store.readContext(key);
        const newest = await store.readContext(key, { limit: 2 });
        const older = await store.readContext(key, { limit: 2, before: newest.before });
        const filtered = await store.readContext(key, { names: ['b'] });
        const none = await store.readContext(key, { names: ['unknown'] });

        for (const page of [all, newest, older, filtered]) {
          expect(typeof page.after).toEqual('string');
        }
        expect(none.after).toEqual(undefined);
      });
    });

    describe('names', () => {
      it('returns only the events with one of the names, in append order', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [
          makeEvent(key, 'run-1', 'prompt'),
          makeEvent(key, 'run-1', 'chunk'),
          makeEvent(key, 'run-2', 'answer'),
          makeEvent(key, 'run-2', 'prompt'),
          makeEvent(key, 'run-2', 'chunk'),
        ]);

        const page = await store.readContext(key, { names: ['prompt', 'answer'] });
        expect(names(page.events)).toEqual(['prompt', 'answer', 'prompt']);
        expect(page.before).toEqual(undefined);
      });

      it('names nothing in the context: an empty page', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);

        const page = await store.readContext(key, { names: ['unknown'], limit: 1 });
        expect(page.events).toEqual([]);
        expect(page.before).toEqual(undefined);
        expect(page.after).toEqual(undefined);
      });

      it('limit pages back through the matching events without skipping or repeating', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['x0', 'm1', 'x1', 'm2', 'm3', 'x2', 'x3', 'm4', 'm5', 'x4'].map((name) =>
            makeEvent(key, 'run-1', name),
          ),
        );
        const only = ['m1', 'm2', 'm3', 'm4', 'm5'];

        const first = await store.readContext(key, { names: only, limit: 2 });
        const second = await store.readContext(key, {
          names: only,
          limit: 2,
          before: first.before,
        });
        const third = await store.readContext(key, {
          names: only,
          limit: 2,
          before: second.before,
        });

        expect(names(first.events)).toEqual(['m4', 'm5']);
        expect(names(second.events)).toEqual(['m2', 'm3']);
        expect(names(third.events)).toEqual(['m1']);
        // Older events remain (x0), but none with one of the names.
        expect(third.before).toEqual(undefined);
      });

      it('a filtered page that ends at the oldest match has no cursor', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['x0', 'm1', 'x1', 'm2'].map((name) => makeEvent(key, 'run-1', name)),
        );

        const page = await store.readContext(key, { names: ['m1', 'm2'], limit: 2 });
        expect(names(page.events)).toEqual(['m1', 'm2']);
        expect(page.before).toEqual(undefined);
      });

      it('a filtered cursor stays valid while newer events are appended', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['m1', 'x1', 'm2', 'm3'].map((name) => makeEvent(key, 'run-1', name)),
        );
        const only = ['m1', 'm2', 'm3', 'm4'];

        const first = await store.readContext(key, { names: only, limit: 1 });
        await appendAll(store, key, [makeEvent(key, 'run-2', 'x2'), makeEvent(key, 'run-2', 'm4')]);
        const older = await store.readContext(key, { names: only, before: first.before });

        expect(names(first.events)).toEqual(['m3']);
        expect(names(older.events)).toEqual(['m1', 'm2']);
      });
    });

    describe('after', () => {
      it('returns the events after it, oldest first, without a `before`', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);
        const { after: head } = await store.readContext(key);
        await appendAll(store, key, [
          makeEvent(key, 'run-2', 'c'),
          makeEvent(key, 'run-1', 'd'),
          makeEvent(key, 'run-2', 'e'),
        ]);

        const page = await store.readContext(key, { after: head });
        expect(names(page.events)).toEqual(['c', 'd', 'e']);
        expect(page.before).toEqual(undefined);
        expect(page.after).toEqual((await store.readContext(key, { limit: 1 })).after);
        // The cursor belongs to the context's current history.
        expect(page.reset).toEqual(undefined);
      });

      it('after the newest event: an empty page without `after` or `before`', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);
        const { after: head } = await store.readContext(key, { limit: 1 });

        const page = await store.readContext(key, { after: head, limit: 5 });
        expect(page.events).toEqual([]);
        expect(page.before).toEqual(undefined);
        expect(page.after).toEqual(undefined);
      });

      it('limit returns the oldest events after the cursor; pages chain forward', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((name) => makeEvent(key, 'run-1', name)),
        );
        const start = (await store.readContext(key, { names: ['e1'] })).after;

        const first = await store.readContext(key, { after: start, limit: 2 });
        const second = await store.readContext(key, { after: first.after, limit: 2 });
        const third = await store.readContext(key, { after: second.after, limit: 2 });
        const fourth = await store.readContext(key, { after: third.after, limit: 2 });

        expect(names(first.events)).toEqual(['e2', 'e3']);
        expect(first.before).toEqual(undefined);
        expect(names(second.events)).toEqual(['e4', 'e5']);
        expect(names(third.events)).toEqual(['e6']);
        expect(fourth.events).toEqual([]);
      });

      it('that of an older page reads the events newer than that page', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4', 'e5'].map((name) => makeEvent(key, 'run-1', name)),
        );

        const newest = await store.readContext(key, { limit: 2 });
        const older = await store.readContext(key, { limit: 2, before: newest.before });
        const newer = await store.readContext(key, { after: older.after });

        expect(names(older.events)).toEqual(['e2', 'e3']);
        expect(names(newer.events)).toEqual(['e4', 'e5']);
      });

      it('it stays valid while newer events are appended', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a')]);
        const { after: head } = await store.readContext(key);

        await appendAll(store, key, [makeEvent(key, 'run-2', 'b')]);
        const once = await store.readContext(key, { after: head });
        await appendAll(store, key, [makeEvent(key, 'run-3', 'c')]);
        const twice = await store.readContext(key, { after: head });

        expect(names(once.events)).toEqual(['b']);
        expect(names(twice.events)).toEqual(['b', 'c']);
      });

      it('an event appended concurrently never lands before a cursor already handed out', async () => {
        const store = await createStore();
        const key = freshKey();
        const snapshots: Array<{ ids: string[]; head: string | undefined }> = [];
        const ids = (events: readonly StoredEvent[]) =>
          events.map((event) => String(event.meta.eventId));

        // Several runs of one context append at once (the runtime serializes appends per run
        // only), each reading the context after every append, as folds do.
        await Promise.all(
          Array.from({ length: 4 }, async (_, writer) => {
            for (let i = 0; i < 5; i++) {
              await store.append(key, makeEvent(key, `run-${writer}`, `w${writer}#${i}`));
              const page = await store.readContext(key);
              snapshots.push({ ids: ids(page.events), head: page.after });
            }
          }),
        );

        // Each page read is a prefix of the final log, and reading after it returns exactly
        // the rest: no event became visible at a position before a cursor handed out earlier.
        const all = ids((await store.readContext(key)).events);
        expect(all.length).toEqual(20);
        for (const { ids: seen, head } of snapshots) {
          expect(all.slice(0, seen.length)).toEqual(seen);
          const rest = await store.readContext(key, { after: head });
          expect(ids(rest.events)).toEqual(all.slice(seen.length));
        }
      });

      it('rejects after and before together', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['e1', 'e2', 'e3', 'e4'].map((name) => makeEvent(key, 'run-1', name)),
        );
        const page = await store.readContext(key, { limit: 2 });

        // Thrown or rejected: either way the read fails.
        let failure: unknown;
        try {
          await store.readContext(key, { after: page.after, before: page.before });
        } catch (error) {
          failure = error;
        }
        expect(failure instanceof Error).toEqual(true);
      });

      it('filtered pages chain forward over events with other names, never skipping or repeating', async () => {
        const store = await createStore();
        const key = freshKey();
        const only = ['prompt', 'answer'];
        const seen: string[] = [];
        let cursor: string | undefined;
        // Read incrementally (as a cache does): keep the last `after`, read on from it.
        const readNew = async (): Promise<void> => {
          const page = await store.readContext(key, { names: only, after: cursor });
          seen.push(...page.events.map((event) => event.meta.eventId as string));
          cursor = page.after ?? cursor;
        };
        const appended: StoredEvent[] = [];
        const append = async (runId: string, name: string): Promise<void> => {
          const event = makeEvent(key, runId, name);
          appended.push(event);
          await store.append(key, event);
        };

        await append('run-1', 'prompt');
        await append('run-1', 'chunk');
        await readNew();
        await append('run-1', 'chunk');
        await readNew();
        await append('run-1', 'answer');
        await append('run-2', 'chunk');
        await readNew();
        await append('run-2', 'prompt');
        await append('run-2', 'chunk');
        await append('run-2', 'answer');
        await readNew();
        await readNew();

        expect(seen).toEqual(
          appended
            .filter((event) => only.includes(event.name))
            .map((event) => event.meta.eventId as string),
        );
      });

      it('names and limit page forward through the matching events', async () => {
        const store = await createStore();
        const key = freshKey();
        await appendAll(
          store,
          key,
          ['m1', 'x1', 'm2', 'x2', 'm3', 'x3'].map((name) => makeEvent(key, 'run-1', name)),
        );
        const only = ['m1', 'm2', 'm3'];
        const start = (await store.readContext(key, { names: ['m1'] })).after;

        const first = await store.readContext(key, { names: only, after: start, limit: 1 });
        const second = await store.readContext(key, { names: only, after: first.after, limit: 1 });
        const third = await store.readContext(key, { names: only, after: second.after, limit: 1 });

        expect(names(first.events)).toEqual(['m2']);
        expect(names(second.events)).toEqual(['m3']);
        expect(third.events).toEqual([]);
      });
    });

    describe('isolation', () => {
      it('the same contextId in two namespaces holds two separate histories', async () => {
        const store = await createStore();
        const contextId = unique('shared-ctx');
        const alice: AgentNetworkStoreKey = { namespace: unique('principal:alice'), contextId };
        const bob: AgentNetworkStoreKey = { namespace: unique('principal:bob'), contextId };
        await store.append(alice, makeEvent(alice, 'run-1', 'from-alice'));
        await store.append(bob, makeEvent(bob, 'run-1', 'from-bob'));

        expect(names(await store.readRun(alice, 'run-1'))).toEqual(['from-alice']);
        expect(names(await store.readRun(bob, 'run-1'))).toEqual(['from-bob']);
        expect(names((await store.readContext(alice)).events)).toEqual(['from-alice']);
        expect(names((await store.readContext(bob)).events)).toEqual(['from-bob']);
      });

      it('namespaces and context ids are not concatenated ambiguously', async () => {
        const store = await createStore();
        const base = unique('principal:a');
        const one: AgentNetworkStoreKey = { namespace: base, contextId: 'b:c' };
        const two: AgentNetworkStoreKey = { namespace: `${base}:b`, contextId: 'c' };
        await store.append(one, makeEvent(one, 'run-1', 'one'));
        await store.append(two, makeEvent(two, 'run-1', 'two'));

        expect(names((await store.readContext(one)).events)).toEqual(['one']);
        expect(names((await store.readContext(two)).events)).toEqual(['two']);
      });

      it('contexts of one namespace are separate', async () => {
        const store = await createStore();
        const namespace = unique('principal:tenant');
        const first = freshKey(namespace);
        const second = freshKey(namespace);
        await store.append(first, makeEvent(first, 'run-1', 'first'));
        await store.append(second, makeEvent(second, 'run-1', 'second'));

        expect(names((await store.readContext(first)).events)).toEqual(['first']);
        expect(names(await store.readRun(second, 'run-1'))).toEqual(['second']);
      });

      it('concurrent appends to different contexts keep each context in order', async () => {
        const store = await createStore();
        const keys = Array.from({ length: 8 }, () => freshKey());
        const perContext = 5;

        // One sequential writer per context, all contexts at once (as concurrent runs do).
        await Promise.all(
          keys.map(async (key) => {
            for (let i = 0; i < perContext; i++) {
              await store.append(key, makeEvent(key, 'run-1', `${key.contextId}#${i}`));
            }
          }),
        );

        for (const key of keys) {
          const expected = Array.from({ length: perContext }, (_, i) => `${key.contextId}#${i}`);
          expect(names(await store.readRun(key, 'run-1'))).toEqual(expected);
          expect(names((await store.readContext(key)).events)).toEqual(expected);
        }
      });
    });

    describe('readLatest', () => {
      it('returns the newest event with one of the names and a cursor to read after it', async () => {
        const store = await createStore();
        if (!store.readLatest) return;
        const key = freshKey();
        await appendAll(store, key, [
          makeEvent(key, 'run-1', 'checkpoint', { n: 1 }),
          makeEvent(key, 'run-1', 'a'),
          makeEvent(key, 'run-2', 'reset', { n: 2 }),
          makeEvent(key, 'run-2', 'b'),
          makeEvent(key, 'run-2', 'checkpoint', { n: 3 }),
          makeEvent(key, 'run-3', 'c'),
          makeEvent(key, 'run-3', 'reset', { n: 4 }),
          makeEvent(key, 'run-3', 'd'),
        ]);

        const latest = await store.readLatest(key, ['checkpoint']);
        const either = await store.readLatest(key, ['checkpoint', 'reset']);

        expect(latest?.event.payload).toEqual({ n: 3 });
        expect(names((await store.readContext(key, { after: latest?.after })).events)).toEqual([
          'c',
          'reset',
          'd',
        ]);
        expect(either?.event.payload).toEqual({ n: 4 });
        expect(
          names((await store.readContext(key, { names: ['d'], after: either?.after })).events),
        ).toEqual(['d']);
        const page = await store.readContext(key, { names: ['checkpoint'], limit: 1 });
        expect(page.events).toEqual([latest?.event]);
      });

      it('its cursor stays valid while newer events are appended', async () => {
        const store = await createStore();
        if (!store.readLatest) return;
        const key = freshKey();
        await appendAll(store, key, [
          makeEvent(key, 'run-1', 'checkpoint'),
          makeEvent(key, 'run-1', 'a'),
        ]);
        const latest = await store.readLatest(key, ['checkpoint']);

        await appendAll(store, key, [makeEvent(key, 'run-2', 'b')]);

        expect(names((await store.readContext(key, { after: latest?.after })).events)).toEqual([
          'a',
          'b',
        ]);
      });

      it('sees only the events of its own namespace and context', async () => {
        const store = await createStore();
        if (!store.readLatest) return;
        const contextId = unique('shared-ctx');
        const alice: AgentNetworkStoreKey = { namespace: unique('principal:alice'), contextId };
        const bob: AgentNetworkStoreKey = { namespace: unique('principal:bob'), contextId };
        const other = freshKey(alice.namespace);
        await store.append(alice, makeEvent(alice, 'run-1', 'checkpoint', { who: 'alice' }));
        await store.append(bob, makeEvent(bob, 'run-1', 'checkpoint', { who: 'bob' }));
        await store.append(other, makeEvent(other, 'run-1', 'checkpoint', { who: 'other' }));

        expect((await store.readLatest(alice, ['checkpoint']))?.event.payload).toEqual({
          who: 'alice',
        });
        expect((await store.readLatest(bob, ['checkpoint']))?.event.payload).toEqual({
          who: 'bob',
        });
      });

      it('is undefined without a matching event', async () => {
        const store = await createStore();
        if (!store.readLatest) return;
        const key = freshKey();

        expect(await store.readLatest(key, ['checkpoint'])).toEqual(undefined);
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a')]);
        expect(await store.readLatest(key, ['checkpoint'])).toEqual(undefined);
      });
    });

    it('check has nothing to say about a store that works', async () => {
      const store = await createStore();
      expect(await store.check?.()).toEqual(undefined);
    });

    describe('readEnds', () => {
      /** Where the conversation ends, as a page of it says. */
      const endOf = async (store: AgentNetworkStore, key: AgentNetworkStoreKey) =>
        (await store.readContext(key, { limit: 1 })).after;

      it('says where each conversation ends, in the order in which they were asked for', async () => {
        const store = await createStore();
        if (!store.readEnds) return;
        const [one, empty, other] = [freshKey(), freshKey(), freshKey()];
        await appendAll(store, one, [makeEvent(one, 'run-1', 'a'), makeEvent(one, 'run-2', 'b')]);
        await appendAll(store, other, [makeEvent(other, 'run-1', 'c')]);

        const ends = [await endOf(store, one), undefined, await endOf(store, other)];
        expect(await store.readEnds([one, empty, other])).toEqual(ends);
        expect(await store.readEnds([other, one, other])).toEqual([ends[2], ends[0], ends[2]]);
        expect(await store.readEnds([])).toEqual([]);
      });

      it('says something else once there is more, and what that is can be read from there', async () => {
        const store = await createStore();
        if (!store.readEnds) return;
        const [key, quiet] = [freshKey(), freshKey()];
        const first = makeEvent(key, 'run-1', 'a');
        await appendAll(store, key, [first]);
        await appendAll(store, quiet, [makeEvent(quiet, 'run-1', 'b')]);
        const [before, ofQuiet] = await store.readEnds([key, quiet]);
        // The retry of a write that did arrive.
        await store.append(key, first);
        expect(await store.readEnds([key, quiet])).toEqual([before, ofQuiet]);

        await appendAll(store, key, [makeEvent(key, 'run-2', 'c')]);
        const [after] = await store.readEnds([key]);
        expect(after === before).toEqual(false);
        expect(after).toEqual(await endOf(store, key));
        expect(names((await store.readContext(key, { after: before })).events)).toEqual(['c']);
        expect(await store.readContext(key, { after })).toEqual({ events: [] });
        expect(await store.readEnds([quiet])).toEqual([ofQuiet]);
      });

      it('knows the first and the last event of a run, too', async () => {
        const store = await createStore();
        if (!store.readEnds || !store.runs) return;
        const key = freshKey();
        const runId = unique('run');
        const { run } = await store.runs.open({
          key,
          runId,
          start: makeEvent(key, runId, 'a'),
          owner: unique('process'),
          leaseMs: 60_000,
          network: unique('network'),
          slot: 'shared',
          data: null,
        });
        const [begun] = await store.readEnds([key]);
        expect([begun, begun === undefined]).toEqual([await endOf(store, key), false]);

        await store.runs.close(run, { event: makeEvent(key, runId, 'b') });
        const [ended] = await store.readEnds([key]);
        expect([ended, ended === begun]).toEqual([await endOf(store, key), false]);
      });

      it('sees only the events of the namespace, and none of a deleted conversation', async () => {
        const store = await createStore();
        if (!store.readEnds) return;
        const contextId = unique('shared-ctx');
        const alice: AgentNetworkStoreKey = { namespace: unique('principal:alice'), contextId };
        const bob: AgentNetworkStoreKey = { namespace: unique('principal:bob'), contextId };
        await store.append(alice, makeEvent(alice, 'run-1', 'a'));
        expect(await store.readEnds([bob, alice])).toEqual([undefined, await endOf(store, alice)]);

        if (!store.deleteContext) return;
        const [before] = await store.readEnds([alice]);
        await store.deleteContext(alice);
        expect(await store.readEnds([alice])).toEqual([undefined]);
        await store.append(alice, makeEvent(alice, 'run-2', 'b'));
        const [after] = await store.readEnds([alice]);
        expect([after, after === before]).toEqual([await endOf(store, alice), false]);
      });
    });

    describe('deleteContext', () => {
      it('removes the context in its namespace only', async () => {
        const store = await createStore();
        if (!store.deleteContext) return;
        const contextId = unique('shared-ctx');
        const alice: AgentNetworkStoreKey = { namespace: unique('principal:alice'), contextId };
        const bob: AgentNetworkStoreKey = { namespace: unique('principal:bob'), contextId };
        const other = freshKey(alice.namespace);
        await store.append(alice, makeEvent(alice, 'run-1', 'alice'));
        await store.append(bob, makeEvent(bob, 'run-1', 'bob'));
        await store.append(other, makeEvent(other, 'run-1', 'other'));

        await store.deleteContext(alice);

        expect(await store.readRun(alice, 'run-1')).toEqual([]);
        expect((await store.readContext(alice)).events).toEqual([]);
        expect(names((await store.readContext(bob)).events)).toEqual(['bob']);
        expect(names((await store.readContext(other)).events)).toEqual(['other']);
      });

      it('a deleted context starts a fresh history on the next append', async () => {
        const store = await createStore();
        if (!store.deleteContext) return;
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'old')]);

        await store.deleteContext(key);
        await store.append(key, makeEvent(key, 'run-2', 'new'));

        expect(names((await store.readContext(key)).events)).toEqual(['new']);
        expect(await store.readRun(key, 'run-1')).toEqual([]);
      });

      it('deletes the conversations of its child runs with it, and no others', async () => {
        const store = await createStore();
        if (!store.deleteContext) return;
        const namespace = unique('principal:tenant');
        // Characters that mean something in patterns, or that sort next to a `/`.
        const contextId = `${unique('ctx')}_%\\`;
        const of = (id: string, tenant = namespace) => ({ namespace: tenant, contextId: id });
        const prefix = childContextPrefix(contextId);
        const children = [`${prefix}call-1/a`, `${prefix}call-1/b`, `${prefix}c`, `${prefix}é/d`];
        const others = [
          of(`${contextId}/other`),
          of(`${contextId}0`),
          of(`${contextId}-2`),
          of(`${prefix.slice(0, -1)}ren/x`),
          of(`${prefix.slice(0, -1)}0`),
          of(`${prefix.toUpperCase()}x`),
          of(`${contextId.replace('_', 'x')}/m4trix:child/x`),
          of(`x${prefix}x`),
          of(`${prefix}call-1/a`, unique('principal:other')),
        ];
        const keys = [of(contextId), ...children.map((id) => of(id)), ...others];
        for (const key of keys) await store.append(key, makeEvent(key, 'run-1', 'a'));

        await store.deleteContext(of(contextId));

        const left = [];
        for (const key of keys) {
          if ((await store.readContext(key)).events.length > 0) left.push(key);
        }
        expect(left).toEqual(others);
      });

      it('deleting the conversation of a child run leaves the one it belongs to', async () => {
        const store = await createStore();
        if (!store.deleteContext) return;
        const chat = freshKey();
        const child = { ...chat, contextId: `${childContextPrefix(chat.contextId)}call-1/a` };
        for (const key of [chat, child]) await store.append(key, makeEvent(key, 'run-1', 'a'));

        await store.deleteContext(child);

        expect((await store.readContext(child)).events).toEqual([]);
        expect(names((await store.readContext(chat)).events)).toEqual(['a']);
      });

      it('deleting an unknown context succeeds', async () => {
        const store = await createStore();
        if (!store.deleteContext) return;
        const key = freshKey();

        await store.deleteContext(key);

        expect((await store.readContext(key)).events).toEqual([]);
      });
    });

    // A reader that keeps state derived from earlier pages (e.g. a fold cache) must learn that a
    // cursor no longer belongs to the context's history; otherwise it would add the new history's
    // events onto state derived from the deleted one.
    describe('stale cursors', () => {
      it('after a cursor of a deleted context: a reset page with the new history from its start', async () => {
        const store = await createStore();
        if (!store.deleteContext) return;
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);
        const { after: head } = await store.readContext(key);

        await store.deleteContext(key);
        await appendAll(store, key, [
          makeEvent(key, 'run-2', 'c'),
          makeEvent(key, 'run-2', 'a'),
          makeEvent(key, 'run-2', 'd'),
        ]);

        const page = await store.readContext(key, { after: head });
        expect(page.reset).toEqual(true);
        expect(names(page.events)).toEqual(['c', 'a', 'd']);
        expect(page.after).toEqual((await store.readContext(key, { limit: 1 })).after);
        // Filtered and limited reads start over the same way.
        const filtered = await store.readContext(key, { after: head, names: ['a', 'd'], limit: 1 });
        expect(filtered.reset).toEqual(true);
        expect(names(filtered.events)).toEqual(['a']);
        // Its own cursors are current: reading on from them is not a reset.
        const next = await store.readContext(key, { after: page.after });
        expect(next).toEqual({ events: [] });
      });

      it('a readLatest cursor of a deleted context is stale too', async () => {
        const store = await createStore();
        if (!store.deleteContext || !store.readLatest) return;
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);
        const latest = await store.readLatest(key, ['a']);

        await store.deleteContext(key);
        await appendAll(store, key, [makeEvent(key, 'run-2', 'c')]);

        const page = await store.readContext(key, { after: latest?.after });
        expect(page.reset).toEqual(true);
        expect(names(page.events)).toEqual(['c']);
      });

      it('after a cursor it does not recognise: a reset page from the start, not an error', async () => {
        // E.g. a cursor of another store or store version, kept in a migrated history (fold
        // checkpoints persist the cursor of the read they were computed from).
        const store = await createStore();
        const key = freshKey();
        const empty = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a'), makeEvent(key, 'run-1', 'b')]);
        const { after: head } = await store.readContext(key);

        for (const after of ['pg:1234', 'not a cursor', '\u2603']) {
          expect(await store.readContext(key, { after })).toEqual({
            events: (await store.readContext(key)).events,
            after: head,
            reset: true,
          });
          const filtered = await store.readContext(key, { after, names: ['b'] });
          expect([filtered.reset, names(filtered.events)]).toEqual([true, ['b']]);
          expect(await store.readContext(empty, { after })).toEqual({ events: [], reset: true });
        }
      });

      it('after a cursor of a deleted context that has no events again: an empty reset page', async () => {
        const store = await createStore();
        if (!store.deleteContext) return;
        const key = freshKey();
        await appendAll(store, key, [makeEvent(key, 'run-1', 'a')]);
        const { after: head } = await store.readContext(key);

        await store.deleteContext(key);

        expect(await store.readContext(key, { after: head })).toEqual({
          events: [],
          reset: true,
        });
      });
    });

    runLedgerContract(test, createStore);
  });
}
