import { describe, expect, expectTypeOf, it } from 'vitest';
import type { AgentNetworkStore, AgentNetworkStoreKey } from './agent-network-store.js';
import { makeEvent, names, unique } from './contract-fixtures.js';
import {
  createInMemoryNetworkStore,
  type InMemoryNetworkStoreOptions,
} from './inmemory-network-store.js';
import {
  type OpenRun,
  RunFencedError,
  type RunGuard,
  type RunLedger,
  type RunMessage,
  type RunMessageRef,
  type RunRecord,
  type RunRef,
} from './run-ledger.js';
import { runStoreContract } from './store-contract.js';

type StoreWithRuns = AgentNetworkStore & { readonly runs: RunLedger };

const MINUTE = 60_000;

const storeWithRuns = (options?: InMemoryNetworkStoreOptions): StoreWithRuns => {
  const store = createInMemoryNetworkStore(options);
  if (!store.runs) throw new Error('the in-memory store has a ledger');
  return { ...store, runs: store.runs };
};

describe('the runs of the in-memory store', () => {
  describe('durable', () => {
    runStoreContract({ describe, it, expect }, () => createInMemoryNetworkStore({ durable: true }));
  });

  describe('left out', () => {
    // The cases of the ledger pass for a store without one; the rest holds as before.
    runStoreContract({ describe, it, expect }, () => {
      const { runs: _runs, ...store } = createInMemoryNetworkStore();
      return store;
    });
  });

  const manualClock = (start = 1_000_000) => {
    let now = start;
    return {
      clock: { currentTimeMillisUnsafe: () => now },
      advance: (millis: number) => {
        now += millis;
      },
    };
  };

  const key = (contextId: string): AgentNetworkStoreKey => ({ namespace: 'anonymous', contextId });

  const input = (contextId: string, runId: string, run: Partial<OpenRun> = {}): OpenRun => ({
    key: key(contextId),
    runId,
    start: makeEvent(key(contextId), runId, 'start'),
    owner: 'process-1',
    leaseMs: MINUTE,
    network: 'network',
    slot: 'shared',
    data: null,
    ...run,
  });

  const logOf = async (store: AgentNetworkStore, contextId: string): Promise<string[]> =>
    names((await store.readContext(key(contextId))).events);

  it('is not durable unless asked: nobody outlives the process', () => {
    expect(storeWithRuns().runs.durable).toBe(false);
    expect(storeWithRuns({ durable: true }).runs.durable).toBe(true);
  });

  describe('limits of the store', () => {
    it('a conversation with an open run does not expire; its ttl starts when the run ends', async () => {
      const { clock, advance } = manualClock();
      const store = storeWithRuns({ ttl: '10 minutes', clock });
      const { run } = await store.runs.open(input('ctx', 'run-1', { idempotencyKey: 'k' }));

      advance(60 * MINUTE);
      await store.append(key('other'), makeEvent(key('other'), 'run-2', 'x'));
      expect(await logOf(store, 'ctx')).toEqual(['start']);
      await store.append(key('ctx'), makeEvent(key('ctx'), 'run-1', 'late'), run);
      advance(60 * MINUTE);
      // Ends without an event: the log does not change, the ttl starts all the same.
      await store.runs.close(run);

      advance(9 * MINUTE);
      expect(await logOf(store, 'ctx')).toEqual(['start', 'late']);
      expect((await store.runs.get(key('ctx'), 'run-1'))?.open).toBe(false);
      advance(MINUTE);
      // The record goes with the log, and with it the idempotency key.
      expect(await store.runs.get(key('ctx'), 'run-1')).toBeUndefined();
      expect(await logOf(store, 'ctx')).toEqual([]);
      const again = await store.runs.open(input('ctx', 'run-3', { idempotencyKey: 'k' }));
      expect(again.status).toBe('opened');
    });

    it('conversations with open runs are never evicted, also when all of them are over the cap', async () => {
      const store = storeWithRuns({ maxContexts: 2 });
      const opened = [];
      for (const name of ['a', 'b', 'c', 'd']) {
        opened.push((await store.runs.open(input(name, `run-${name}`))).run);
      }
      for (const name of ['a', 'b', 'c', 'd']) expect(await logOf(store, name)).toEqual(['start']);

      // Once runs end, the next new conversation brings the store back under its cap.
      for (const run of opened.slice(0, 3)) await store.runs.close(run);
      await store.append(key('e'), makeEvent(key('e'), 'run-e', 'x'));

      const kept = [];
      for (const name of ['a', 'b', 'c', 'd', 'e']) {
        if ((await logOf(store, name)).length > 0) kept.push(name);
      }
      expect(kept).toEqual(['d', 'e']);
      expect(await store.runs.get(key('a'), 'run-a')).toBeUndefined();
      expect((await store.runs.owned('process-1')).map(({ runId }) => runId)).toEqual(['run-d']);
    });

    it('a guard does not accept an event of an expired conversation as stored', async () => {
      const { clock, advance } = manualClock();
      const store = storeWithRuns({ ttl: '10 minutes', clock });
      const { run } = await store.runs.open(input('ctx', 'run-1'));
      const event = makeEvent(key('ctx'), 'run-1', 'a');
      await store.append(key('ctx'), event, run);
      await store.runs.close(run);
      advance(10 * MINUTE);

      await expect(store.append(key('ctx'), event, run)).rejects.toThrow(RunFencedError);
      expect(await logOf(store, 'ctx')).toEqual([]);
    });
  });

  it('leases follow the clock of the store', async () => {
    const { clock, advance } = manualClock();
    const { runs } = storeWithRuns({ durable: true, clock });
    await runs.open(input('ctx', 'run-1'));
    const claim = { owner: 'process-2', leaseMs: MINUTE, network: 'network', limit: 10 };

    advance(MINUTE - 1);
    expect(await runs.claim(claim)).toEqual([]);
    advance(1);

    expect(await runs.claim(claim)).toMatchObject([{ runId: 'run-1', epoch: 2, crashes: 1 }]);
  });

  it('shares no object with its callers', async () => {
    const { runs } = storeWithRuns();
    const data = { list: [1] };
    const { run } = await runs.open(input('ctx', 'run-1', { data }));
    const note = { list: [1] };
    await runs.note(run, 'n', note);

    data.list.push(2);
    note.list.push(2);
    (run.data as typeof data).list.push(3);

    expect((await runs.get(run.key, run.runId))?.data).toEqual({ list: [1] });
    expect(await runs.notes(run)).toEqual([{ id: 'n', value: { list: [1] } }]);
  });

  it('keeps undefined as null, like every JSON store', async () => {
    const { runs } = storeWithRuns();
    const { run } = await runs.open(input('ctx', 'run-1', { data: undefined }));

    expect(run.data).toBeNull();
    expect(await runs.note(run, 'n', undefined)).toBeNull();
  });

  it('starts events without an eventId as well, but cannot recognise them again', async () => {
    const { runs } = storeWithRuns();
    const { eventId: _eventId, ...meta } = makeEvent(key('ctx'), 'run-1', 'start').meta;
    const run = input('ctx', 'run-1', { start: { name: 'start', meta, payload: {} } });

    expect((await runs.open(run)).status).toBe('opened');
    expect((await runs.open(run)).status).toBe('duplicate');
  });

  describe('the contract catches ledgers that break what the runtime relies on', () => {
    /** Runs the contract against `createStore`; resolves with the cases that failed. */
    const failingCases = async (createStore: () => AgentNetworkStore): Promise<string[]> => {
      const cases: Array<Promise<string | undefined>> = [];
      const path: string[] = [];
      runStoreContract(
        {
          describe: (name, body) => {
            path.push(name);
            body();
            path.pop();
          },
          it: (name, body) => {
            const title = [...path.slice(1), name].join(' > ');
            cases.push(
              body().then(
                () => undefined,
                () => title,
              ),
            );
          },
          expect: (actual) => ({ toEqual: (expected) => expect(actual).toEqual(expected) }),
        },
        createStore,
      );
      return (await Promise.all(cases)).filter((title) => title !== undefined);
    };

    const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

    type Breakage = (inner: StoreWithRuns) => {
      readonly store?: Partial<AgentNetworkStore>;
      readonly runs?: Partial<RunLedger>;
    };

    const broken: ReadonlyArray<readonly [what: string, caughtBy: string, breakage: Breakage]> = [
      [
        'an append that ignores the guard',
        'runs: guarded append > writes while the run is open, for its owner, in its epoch',
        (inner) => ({ store: { append: (k, event) => inner.append(k, event) } }),
      ],
      [
        'an append that only looks whether the run is open',
        'runs: claim > refuses everything the former owner still does',
        (inner) => ({
          store: {
            append: (k, event, guard) =>
              inner.append(k, event, guard && ({ runId: guard.runId } satisfies RunGuard)),
          },
        }),
      ],
      [
        'an append that knows an owner by the epoch alone',
        'runs: deleteContext > keeps the run of an earlier owner out of another one with its id',
        (inner) => ({
          store: {
            append: (k, event, guard) => {
              const { owner: _, ...known } = guard ?? { runId: '' };
              return inner.append(k, event, guard && known);
            },
          },
        }),
      ],
      [
        'an append that checks the guard before it writes, not while',
        'runs: guarded append > nothing is written after the end, however close it comes',
        (inner) => ({
          store: {
            append: async (k, event, guard) => {
              const run = guard && (await inner.runs.get(k, guard.runId));
              if (guard && !run?.open) throw new RunFencedError(guard.runId);
              await inner.append(k, event);
            },
          },
        }),
      ],
      [
        'an append that refuses the retry of a write that arrived',
        'runs: guarded append > an event that is stored already is stored, whatever the guard says',
        (inner) => ({
          store: {
            append: async (k, event, guard) => {
              const run = guard && (await inner.runs.get(k, guard.runId));
              if (guard && !(run?.open && run.epoch === (guard.epoch ?? run.epoch))) {
                throw new RunFencedError(guard.runId);
              }
              await inner.append(k, event, guard);
            },
          },
        }),
      ],
      [
        'an open that looks for others first and then starts',
        'runs: open > of simultaneous exclusive runs of one conversation exactly one starts',
        (inner) => ({
          runs: {
            open: async (run) => {
              const others = (await inner.runs.owned(run.owner)).length;
              await tick();
              return inner.runs.open({ ...run, slot: others > 0 ? run.slot : 'shared' });
            },
          },
        }),
      ],
      [
        'an open that tells the owner of a run it is a duplicate',
        'runs: open > sent again by its owner it is opened again; by others it is a duplicate',
        (inner) => ({
          runs: {
            open: async (run) => {
              const known = await inner.runs.get(run.key, run.runId);
              return known ? { status: 'duplicate', run: known } : inner.runs.open(run);
            },
          },
        }),
      ],
      [
        'a ledger that does not tell networks apart',
        'runs: open > two networks on one store do not see each other',
        (inner) => ({
          runs: {
            open: (run) => inner.runs.open({ ...run, network: 'all' }),
            claim: (options) => inner.runs.claim({ ...options, network: 'all' }),
          },
        }),
      ],
      [
        'an open that starts a child for a process that lost the parent',
        'runs: children > only opens under a parent its owner still has',
        (inner) => ({
          runs: {
            open: async ({ parent, ...run }) => {
              const current = parent && (await inner.runs.get(parent.key, parent.runId));
              return inner.runs.open({ ...run, ...(current?.open && { parent: current }) });
            },
          },
        }),
      ],
      [
        'a close in two steps, first the event',
        'runs: guarded append > nothing is written after the end, however close it comes',
        (inner) => ({
          runs: {
            close: async (ref, { event, ...end } = {}) => {
              if (event) await inner.append(ref.key, event, ref);
              await tick();
              return inner.runs.close(ref, { ...end, ...(event && { event }) });
            },
          },
        }),
      ],
      [
        'a close that keeps the messages nobody took to itself',
        'runs: messages > a message sent while the run ends is accepted or not, never lost',
        (inner) => ({
          runs: {
            close: async (ref, end) => {
              await inner.runs.close(ref, end);
              return [];
            },
          },
        }),
      ],
      [
        'a note that takes the last value',
        'runs: notes > the first value for an id stays, and everybody gets it',
        (inner) => ({
          runs: {
            note: async (ref, id, value) => {
              await inner.runs.note(ref, id, value);
              return value;
            },
          },
        }),
      ],
      [
        'a send that is false for a message the ended run had taken',
        'runs: messages > a message sent again is delivered once, and accepted for good',
        (inner) => ({
          runs: {
            send: async (k, runId, message) =>
              ((await inner.runs.get(k, runId))?.open ?? false) &&
              inner.runs.send(k, runId, message),
          },
        }),
      ],
      [
        'a heartbeat that takes a message as handled once it was read',
        'runs: messages > come with every heartbeat of the owner until they are acknowledged',
        (inner) => ({
          runs: {
            heartbeat: async (beat) => {
              const answer = await inner.runs.heartbeat(beat);
              await inner.runs.heartbeat({ ...beat, acknowledge: answer.messages });
              return answer;
            },
          },
        }),
      ],
      [
        'a heartbeat that takes acknowledgements from anyone',
        'runs: messages > one its owner read but did not acknowledge goes to the next owner',
        (inner) => ({
          runs: {
            heartbeat: async ({ acknowledge = [], ...beat }) => {
              for (const { run, id } of acknowledge) {
                const { owner, epoch } = (await inner.runs.get(run.key, run.runId)) as RunRecord;
                await inner.runs.heartbeat({
                  ...beat,
                  owner,
                  acknowledge: [{ run: { ...run, epoch }, id }],
                });
              }
              return inner.runs.heartbeat(beat);
            },
          },
        }),
      ],
      [
        'a heartbeat that does not tell of a lapse',
        'runs: leases > a run whose owner went silent is claimed, and that counts as a crash',
        (inner) => ({
          runs: {
            heartbeat: async (beat) => ({ ...(await inner.runs.heartbeat(beat)), lapses: 0 }),
          },
        }),
      ],
      [
        'a claim that finds nothing to take over',
        'runs: claim > takes a released run over at once, and it is not a crash',
        () => ({ runs: { claim: async () => [] } }),
      ],
      [
        'a refusal nobody can tell from a failure',
        'runs: guarded append > writes while the run is open, for its owner, in its epoch',
        (inner) => ({
          store: {
            append: (k, event, guard) =>
              inner.append(k, event, guard).catch(() => {
                throw new Error('not now');
              }),
          },
        }),
      ],
      [
        'a claim that answers with children before their parents',
        'runs: claim > takes a run with its open children, a parent before its children',
        (inner) => ({
          runs: { claim: async (options) => [...(await inner.runs.claim(options))].reverse() },
        }),
      ],
      [
        'a release that is only the end of a lease',
        'runs: claim > release is the last word of a process',
        (inner) => ({
          runs: {
            claim: (options) => inner.runs.claim({ ...options, owner: `${options.owner}-again` }),
          },
        }),
      ],
      [
        'a releaseRun that gives up all runs of the owner',
        'runs: releaseRun > gives up a run with its tree, and leaves the owner the others',
        (inner) => ({ runs: { releaseRun: ({ owner }) => inner.runs.release(owner) } }),
      ],
      [
        'a releaseRun that does not look whose the run is by now',
        'runs: releaseRun > leaves a run alone that is not of that owner, in that epoch, or is over',
        (inner) => ({
          runs: {
            releaseRun: async ({ key, runId }) =>
              inner.runs.releaseRun?.((await inner.runs.get(key, runId)) as RunRecord),
          },
        }),
      ],
      [
        'a deleteContext that leaves the runs',
        'runs: deleteContext > deletes the runs too: an open one is refused at its next write',
        () => ({ store: { deleteContext: async () => {} } }),
      ],
    ];

    it.each(broken)('%s', async (_what, caughtBy, breakage) => {
      const failed = await failingCases(() => {
        const inner = storeWithRuns({ durable: true });
        const { store, runs } = breakage(inner);
        return { ...inner, ...store, runs: { ...inner.runs, ...runs } };
      });

      expect(failed).toContain(caughtBy);
    });

    it('a store that stores the retry of a write a second time', async () => {
      const failed = await failingCases(() => {
        const inner = createInMemoryNetworkStore();
        const { runs: _runs, ...store } = inner;
        return {
          ...store,
          append: (k, event) => {
            const { eventId, ...meta } = event.meta;
            // The inner store only recognises an event by its id: give it a new one every time.
            return inner.append(k, { ...event, meta: { ...meta, eventId: unique(`${eventId}`) } });
          },
        };
      });

      expect(failed.filter((title) => title.startsWith('append once per eventId'))).not.toEqual([]);
    });
  });

  describe('types', () => {
    it('what a call answers fits the next one', () => {
      expectTypeOf<RunRecord>().toExtend<RunRef>();
      expectTypeOf<RunRef>().toExtend<RunGuard>();
      expectTypeOf<RunMessage>().toExtend<RunMessageRef>();
      expectTypeOf<AgentNetworkStore['runs']>().toEqualTypeOf<RunLedger | undefined>();
      expectTypeOf<OpenRun['parent']>().toEqualTypeOf<RunRef | undefined>();
      expectTypeOf<RunRecord['result']>().toEqualTypeOf<unknown>();
      expectTypeOf(new RunFencedError('run-1')._tag).toEqualTypeOf<'RunFencedError'>();
    });
  });
});
