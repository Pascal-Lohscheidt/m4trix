import { childContextPrefix } from '../child-context.js';
import type {
  AgentNetworkStore,
  AgentNetworkStoreKey,
  StoredEvent,
} from './agent-network-store.js';
import { freshKey, makeEvent, names, unique } from './contract-fixtures.js';
import type { OpenRun, RunLedger, RunMessage, RunRecord } from './run-ledger.js';
import type { CreateStore, StoreContractTestApi } from './store-contract.js';

/** A lease no case waits for. */
const LONG_LEASE = 60_000;
/** A lease the cases of durable ledgers wait for. */
const SHORT_LEASE = 40;

/** A ledger under test: its store, and a network and a process nothing else in the store uses. */
type Bench = {
  readonly store: AgentNetworkStore;
  readonly runs: RunLedger;
  readonly network: string;
  readonly owner: string;
  /** Opens a run with defaults for what the case does not care about; it has to be opened. */
  readonly open: (run?: Partial<OpenRun>) => Promise<RunRecord>;
  /** What `open` passes for `run`, for cases about its answer. */
  readonly input: (run?: Partial<OpenRun>) => OpenRun;
  /** A process of the same network that takes over what `owner` gives up. */
  readonly takeOver: (owner: string) => Promise<{ owner: string; claimed: readonly RunRecord[] }>;
};

const wait = (millis: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, millis));

/** Repeats `attempt` until it gives something, for what only happens after a while. */
async function eventually<A>(attempt: () => Promise<A | undefined>): Promise<A | undefined> {
  for (let tries = 0; tries < 100; tries++) {
    const result = await attempt();
    if (result !== undefined) return result;
    await wait(10);
  }
  return undefined;
}

/** `'refused'` when `write` rejects with a `RunFencedError`, `'done'` when it resolves. */
async function outcomeOf(write: Promise<unknown>): Promise<'done' | 'refused'> {
  try {
    await write;
    return 'done';
  } catch (error) {
    if ((error as { readonly _tag?: unknown })._tag === 'RunFencedError') return 'refused';
    throw error;
  }
}

const ids = (messages: readonly RunMessage[]): string[] => messages.map((message) => message.id);
const runIds = (records: readonly RunRecord[]): string[] => records.map((record) => record.runId);

/** The `RunLedger` cases of `runStoreContract`; they pass trivially for stores without `runs`. */
export function runLedgerContract(test: StoreContractTestApi, createStore: CreateStore): void {
  const { describe, expect } = test;

  const benchOf = (store: AgentNetworkStore, runs: RunLedger): Bench => {
    const network = unique('network');
    const owner = unique('process');
    const input = (run: Partial<OpenRun> = {}): OpenRun => {
      const key = run.key ?? freshKey(run.parent?.key.namespace);
      const runId = run.runId ?? unique('run');
      return {
        key,
        runId,
        start: makeEvent(key, runId, 'start'),
        owner,
        leaseMs: LONG_LEASE,
        network,
        slot: 'shared',
        data: null,
        ...run,
      };
    };
    return {
      store,
      runs,
      network,
      owner,
      input,
      open: async (run) => {
        const answer = await runs.open(input(run));
        expect(answer.status).toEqual('opened');
        return answer.run;
      },
      takeOver: async (from) => {
        await runs.release(from);
        const next = unique('process');
        // A claim may leave out a run that is written to at this moment.
        const claimed = await eventually(async () => {
          const records = await runs.claim({
            owner: next,
            leaseMs: LONG_LEASE,
            network,
            limit: 10,
          });
          return records.length > 0 ? records : undefined;
        });
        return { owner: next, claimed: claimed ?? [] };
      },
    };
  };

  /** A case about the ledger; `durable` cases only run for ledgers that are. */
  const it = (name: string, body: (bench: Bench) => Promise<void>, only?: 'durable'): void =>
    test.it(name, async () => {
      const store = await createStore();
      if (!store.runs || (only === 'durable' && !store.runs.durable)) return;
      await body(benchOf(store, store.runs));
    });

  const eventsOf = async (store: AgentNetworkStore, key: AgentNetworkStoreKey): Promise<string[]> =>
    names((await store.readContext(key)).events);

  /** The messages that a sign of life of `owner` is answered with. */
  const beat = async (runs: RunLedger, owner: string, acknowledge: readonly RunMessage[] = []) =>
    (await runs.heartbeat({ owner, leaseMs: LONG_LEASE, acknowledge })).messages;

  describe('runs: open', () => {
    it('records the run and appends its start event', async ({
      store,
      runs,
      input,
      network,
      owner,
    }) => {
      const key = freshKey();
      const data = { limits: { maxDepth: 3 }, at: '2026-01-02T03:04:05.000Z', none: null };
      const run = input({ key, slot: 'exclusive', idempotencyKey: 'order-1', data });

      const answer = await runs.open(run);

      const record: RunRecord = {
        key,
        runId: run.runId,
        epoch: 1,
        open: true,
        network,
        owner,
        claimable: false,
        crashes: 0,
        rootRunId: run.runId,
        idempotencyKey: 'order-1',
        data,
      };
      expect(answer).toEqual({ status: 'opened', run: record });
      expect(await runs.get(key, run.runId)).toEqual(record);
      expect(await store.readRun(key, run.runId)).toEqual([run.start]);
      expect(await runs.owned(owner)).toEqual([record]);
    });

    it('get knows a run by its conversation only', async ({ runs, open }) => {
      const run = await open();

      expect(await runs.get(freshKey(run.key.namespace), run.runId)).toEqual(undefined);
      expect(await runs.get(run.key, unique('run'))).toEqual(undefined);
    });

    it('get finds a run by its id alone, in whatever conversation of the namespace it is', async ({
      runs,
      open,
    }) => {
      const run = await open();
      const other = await open({ key: freshKey(run.key.namespace) });
      const { namespace } = run.key;

      expect(await runs.get({ namespace }, run.runId)).toEqual(run);
      expect(await runs.get({ namespace }, other.runId)).toEqual(other);
      expect(await runs.get({ namespace }, unique('run'))).toEqual(undefined);
      expect(await runs.get({ namespace: unique('tenant') }, run.runId)).toEqual(undefined);

      await runs.close(run, {});
      expect((await runs.get({ namespace }, run.runId))?.open).toEqual(false);
    });

    it('of simultaneous exclusive runs of one conversation exactly one starts', async ({
      store,
      runs,
      input,
    }) => {
      const key = freshKey();
      const starts = Array.from({ length: 6 }, () =>
        input({ key, slot: 'exclusive', owner: unique('process') }),
      );

      const answers = await Promise.all(starts.map((run) => runs.open(run)));

      const opened = answers.filter(({ status }) => status === 'opened');
      const busy = answers.filter(({ status }) => status === 'busy');
      expect([opened.length, busy.length]).toEqual([1, 5]);
      // Those who did not get it learn which run is going on, and left nothing behind.
      for (const { run } of busy) expect(run).toEqual(opened[0]?.run);
      expect(await eventsOf(store, key)).toEqual(['start']);
    });

    it('an exclusive run waits for a shared one, a shared one for nobody', async ({
      runs,
      open,
      input,
    }) => {
      const key = freshKey();
      const shared = await open({ key });
      const exclusive = input({ key, slot: 'exclusive' });

      const busy = await runs.open(exclusive);
      expect([busy.status, busy.run.runId]).toEqual(['busy', shared.runId]);

      await runs.close(shared);
      expect((await runs.open(exclusive)).status).toEqual('opened');
      const other = await open({ key });

      // Both hold a place: the conversation is free once both ended.
      await runs.close({ ...exclusive, epoch: 1 });
      const last = input({ key, slot: 'exclusive' });
      expect((await runs.open(last)).run.runId).toEqual(other.runId);
      await runs.close(other);
      expect((await runs.open(last)).status).toEqual('opened');
    });

    it('simultaneous shared runs all start, each event with its own place', async ({
      store,
      runs,
      input,
    }) => {
      const key = freshKey();
      const starts = Array.from({ length: 6 }, () => input({ key }));

      const answers = await Promise.all(starts.map((run) => runs.open(run)));

      expect(answers.map(({ status }) => status)).toEqual(starts.map(() => 'opened'));
      expect((await eventsOf(store, key)).length).toEqual(6);
    });

    it("a run with slot 'none' neither waits nor makes others wait", async ({
      runs,
      open,
      input,
    }) => {
      const key = freshKey();
      const parent = await open({ key, slot: 'exclusive' });
      const child = await open({ key, slot: 'none', parent });
      expect([child.rootRunId, child.parentRunId]).toEqual([parent.runId, parent.runId]);

      await runs.close(child);
      const left = await open({ key, slot: 'none', parent });
      // The parent's place alone decides, also when a child is still open.
      expect((await runs.open(input({ key, slot: 'exclusive' }))).run.runId).toEqual(parent.runId);
      await runs.close(parent);
      await open({ key, slot: 'exclusive' });
      expect((await runs.get(key, left.runId))?.open).toEqual(true);
    });

    it('of simultaneous starts with one idempotency key exactly one starts', async ({
      store,
      runs,
      input,
    }) => {
      const key = freshKey();
      const elsewhere = freshKey(key.namespace);
      const starts = Array.from({ length: 8 }, (_, i) =>
        input({
          key: i < 5 ? key : elsewhere,
          slot: i % 2 === 0 ? 'exclusive' : 'shared',
          owner: unique('process'),
          idempotencyKey: 'order-1',
        }),
      );

      const answers = await Promise.all(starts.map((run) => runs.open(run)));

      const opened = answers.filter(({ status }) => status === 'opened');
      expect(opened.length).toEqual(1);
      for (const { status, run } of answers) {
        expect([status === 'busy', run]).toEqual([false, opened[0]?.run]);
      }
      expect([...(await eventsOf(store, key)), ...(await eventsOf(store, elsewhere))]).toEqual([
        'start',
      ]);
    });

    it('a used idempotency key is a duplicate for as long as the record lives', async ({
      store,
      runs,
      open,
      input,
    }) => {
      const first = await open({ slot: 'exclusive', idempotencyKey: 'order-1' });
      const again = input({ key: first.key, slot: 'exclusive', idempotencyKey: 'order-1' });

      // Before `busy`: it is not another run that is in the way.
      expect(await runs.open(again)).toEqual({ status: 'duplicate', run: first });

      const end = makeEvent(first.key, first.runId, 'end');
      await runs.close(first, { event: end, result: { text: 'done' } });
      const answer = await runs.open(again);
      expect(answer.status).toEqual('duplicate');
      expect(answer.run).toEqual({ ...first, open: false, result: { text: 'done' } });
      expect(await eventsOf(store, first.key)).toEqual(['start', 'end']);
    });

    it('find knows the run that has a key or an id, wherever it is, also when it is closed', async ({
      runs,
      open,
    }) => {
      const keyed = await open({ idempotencyKey: 'order-1' });
      const { namespace } = keyed.key;
      const { network } = keyed;
      const other = await open({ key: { namespace, contextId: unique('c') }, network });
      const names = { namespace, network };
      const byKey = { ...names, idempotencyKey: 'order-1' };

      expect(await runs.find(byKey)).toEqual(keyed);
      expect(await runs.find({ ...names, runId: other.runId })).toEqual(other);
      // An id is one run's in every network.
      expect(await runs.find({ namespace, network: 'another', runId: other.runId })).toEqual(other);
      // As for `open`, the key comes first.
      expect(await runs.find({ ...byKey, runId: other.runId })).toEqual(keyed);
      const unknownKey = { ...names, idempotencyKey: 'order-2' };
      expect(await runs.find({ ...unknownKey, runId: other.runId })).toEqual(other);

      await runs.close(keyed, { result: 'done' });
      expect(await runs.find(byKey)).toEqual({ ...keyed, open: false, result: 'done' });

      const strangers = [
        names,
        unknownKey,
        { ...byKey, network: unique('network') },
        { ...byKey, namespace: unique('principal:other') },
        { ...names, runId: unique('run') },
      ];
      for (const stranger of strangers) expect(await runs.find(stranger)).toEqual(undefined);
    });

    it('a used run id is a duplicate, also from another conversation', async ({
      store,
      runs,
      open,
      input,
    }) => {
      const first = await open();
      const elsewhere = freshKey(first.key.namespace);

      const answers = await Promise.all([
        runs.open(input({ key: first.key, runId: first.runId })),
        runs.open(input({ key: elsewhere, runId: first.runId })),
      ]);

      for (const answer of answers) expect(answer).toEqual({ status: 'duplicate', run: first });
      expect(await eventsOf(store, elsewhere)).toEqual([]);
    });

    it('sent again by its owner it is opened again; by others it is a duplicate', async ({
      store,
      runs,
      input,
      takeOver,
    }) => {
      const run = input({ slot: 'exclusive', idempotencyKey: 'order-1' });
      const first = await runs.open(run);

      // The answer got lost: a caller told "duplicate" would leave its own run lying.
      expect(await runs.open(run)).toEqual(first);
      const other = await runs.open({ ...run, owner: unique('process') });
      expect(other).toEqual({ status: 'duplicate', run: first.run });
      expect(await eventsOf(store, run.key)).toEqual(['start']);

      // Somebody else has it by now.
      const { claimed } = await takeOver(run.owner);
      expect(await runs.open(run)).toEqual({ status: 'duplicate', run: claimed[0] });
    });

    it('sent several times at once it is opened once', async ({ store, runs, input }) => {
      const run = input({ slot: 'exclusive', idempotencyKey: 'order-1' });

      const answers = await Promise.all(Array.from({ length: 4 }, () => runs.open(run)));

      expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 'opened'));
      expect(await eventsOf(store, run.key)).toEqual(['start']);
    });

    it('a run without a start event leaves nothing in the log', async ({
      store,
      runs,
      input,
      takeOver,
    }) => {
      const run = input({ slot: 'exclusive', start: undefined, data: { start: unique('evt') } });
      const first = await runs.open(run);

      expect(first).toEqual({ status: 'opened', run: await runs.get(run.key, run.runId) });
      expect(await eventsOf(store, run.key)).toEqual([]);
      const other = input({ key: run.key, slot: 'exclusive' });
      expect((await runs.open(other)).status).toEqual('busy');

      // Sent again it is known by its data, as it has no event to be known by.
      expect(await runs.open(run)).toEqual(first);
      const answers = [
        await runs.open({ ...run, data: { start: unique('evt') } }),
        await runs.open({ ...run, owner: unique('process') }),
        await runs.open({ ...run, start: makeEvent(run.key, run.runId, 'start') }),
      ];
      expect(answers).toEqual(answers.map(() => ({ status: 'duplicate', run: first.run })));
      const { claimed } = await takeOver(run.owner);
      expect(await runs.open(run)).toEqual({ status: 'duplicate', run: claimed[0] });

      const [mine] = claimed;
      if (!mine) return;
      await runs.close(mine, { event: makeEvent(run.key, run.runId, 'end') });
      expect(await eventsOf(store, run.key)).toEqual(['end']);
    });

    it('two networks on one store do not see each other', async ({ store, runs, open }) => {
      const key = freshKey();
      const one = await open({ key, slot: 'exclusive', idempotencyKey: 'order-1' });
      const network = unique('network');
      const owner = unique('process');

      // Neither the place nor the key of the other network's run is in the way.
      const two = await open({
        key,
        network,
        owner,
        slot: 'exclusive',
        idempotencyKey: 'order-1',
      });
      expect(two.network).toEqual(network);
      expect((await eventsOf(store, key)).length).toEqual(2);

      // And neither gets what the other one leaves.
      await runs.release(one.owner);
      const claim = { owner, leaseMs: LONG_LEASE, limit: 10 };
      expect(await runs.claim({ ...claim, network })).toEqual([]);
      expect(runIds(await runs.claim({ ...claim, network: one.network }))).toEqual([one.runId]);
    });

    it('two tenants with the same ids do not see each other', async ({ store, runs, open }) => {
      const contextId = unique('ctx');
      const runId = unique('run');
      const [alice, bob] = (await Promise.all(
        ['alice', 'bob'].map((name) =>
          open({
            key: { namespace: unique(`principal:${name}`), contextId },
            runId,
            slot: 'exclusive',
            idempotencyKey: 'order-1',
            data: { name },
          }),
        ),
      )) as [RunRecord, RunRecord];

      await runs.note(alice, 'step', 'alice');
      expect(await runs.note(bob, 'step', 'bob')).toEqual('bob');
      await runs.send(alice.key, runId, { id: 'stop', body: 'alice' });
      await runs.send(bob.key, runId, { id: 'stop', body: 'bob' });
      const { messages } = await runs.heartbeat({
        owner: alice.owner,
        leaseMs: LONG_LEASE,
        acknowledge: [{ run: alice, id: 'stop' }],
      });
      expect(messages.map(({ body }) => body)).toEqual(['bob']);

      await runs.close(alice);
      expect(await runs.get(bob.key, runId)).toEqual(bob);
      const { namespace } = bob.key;
      expect(await runs.find({ namespace, network: bob.network, runId })).toEqual(bob);
      if (!store.deleteContext) return;
      await store.deleteContext(alice.key);
      expect(await eventsOf(store, bob.key)).toEqual(['start']);
      expect(await runs.notes(bob)).toEqual([{ id: 'step', value: 'bob' }]);
    });
  });

  describe('runs: children', () => {
    it('a child run knows its parent and its root', async ({ runs, open }) => {
      const root = await open();
      const child = await open({ parent: root });
      const grandchild = await open({ parent: child, key: root.key, slot: 'none' });

      expect([root, child, grandchild].map((run) => [run.rootRunId, run.parentRunId])).toEqual([
        [root.runId, undefined],
        [root.runId, root.runId],
        [root.runId, child.runId],
      ]);
      expect(await runs.owned(root.owner)).toEqual([root, child, grandchild]);
    });

    it('in a conversation of its own it takes a place like any run', async ({
      runs,
      open,
      input,
    }) => {
      const root = await open();
      const key = freshKey(root.key.namespace);
      const child = await open({ parent: root, key, slot: 'exclusive' });

      const other = await runs.open(input({ key, slot: 'exclusive' }));
      const sibling = await runs.open(input({ key, slot: 'exclusive', parent: root }));

      expect([other.status, other.run.runId]).toEqual(['busy', child.runId]);
      expect([sibling.status, sibling.run.runId]).toEqual(['busy', child.runId]);
    });

    it('may start with an event of its parent, which stays one of that', async ({
      store,
      runs,
      open,
      input,
      takeOver,
    }) => {
      const parent = await open({ slot: 'exclusive' });
      const { key, owner } = parent;
      const start = makeEvent(key, parent.runId, 'taken');
      const run = input({ key, owner, parent, slot: 'none', idempotencyKey: 'order-1', start });

      const opened = await runs.open(run);
      expect([opened.status, opened.run.parentRunId]).toEqual(['opened', parent.runId]);
      // The answer got lost.
      expect(await runs.open(run)).toEqual(opened);
      expect(names(await store.readRun(key, parent.runId))).toEqual(['start', 'taken']);
      expect(await store.readRun(key, run.runId)).toEqual([]);

      // Nothing is stored for a key that is in use, or when somebody else has the parent.

      const refused = makeEvent(key, parent.runId, 'refused');
      const other = input({ key, owner, parent, slot: 'none', start: refused });
      const answer = await runs.open({ ...other, idempotencyKey: 'order-1' });
      expect(answer).toEqual({ status: 'duplicate', run: opened.run });
      await runs.close(opened.run);
      await takeOver(owner);
      expect(await outcomeOf(runs.open(other))).toEqual('refused');
      expect(await eventsOf(store, key)).toEqual(['start', 'taken']);
    });

    it('only opens under a parent its owner still has', async ({
      store,
      runs,
      open,
      input,
      takeOver,
    }) => {
      const parent = await open();
      const closed = await open();
      await runs.close(closed);
      const { owner, claimed } = await takeOver(parent.owner);
      const [mine] = claimed;
      const child = input({ slot: 'exclusive', key: freshKey(parent.key.namespace) });

      // A process that lost the parent would start work a second time.
      expect(await outcomeOf(runs.open({ ...child, parent }))).toEqual('refused');
      expect(await outcomeOf(runs.open({ ...child, parent: closed }))).toEqual('refused');
      expect(await outcomeOf(runs.open({ ...child, parent: { ...parent, runId: 'x' } }))).toEqual(
        'refused',
      );
      const stranger = { ...child, key: freshKey(), owner, parent: mine };
      expect(await outcomeOf(runs.open(stranger))).toEqual('refused');
      expect(await eventsOf(store, child.key)).toEqual([]);

      // The new owner may; nothing of the refused ones is in the way.
      const opened = await runs.open({ ...child, owner, parent: mine });
      expect([opened.status, opened.run.epoch, opened.run.crashes]).toEqual(['opened', 1, 0]);
    });

    it('close leaves open child runs to their owner', async ({ runs, open, takeOver }) => {
      const parent = await open();
      const child = await open({ parent });
      await runs.close(parent);

      expect(await runs.owned(parent.owner)).toEqual([child]);
      const { claimed } = await takeOver(parent.owner);
      expect(runIds(claimed)).toEqual([child.runId]);
      expect(await outcomeOf(runs.close(claimed[0] as RunRecord))).toEqual('done');
    });
  });

  describe('runs: guarded append', () => {
    it('writes while the run is open, for its owner, in its epoch', async ({
      store,
      runs,
      open,
    }) => {
      const run = await open();
      const { key, runId } = run;
      const { owner } = run;
      const write = (name: string, guard: { runId: string; epoch?: number; owner?: string }) =>
        outcomeOf(store.append(key, makeEvent(key, runId, name), guard));

      expect(await write('a', { runId, owner, epoch: 1 })).toEqual('done');
      expect(await write('b', { runId })).toEqual('done');
      expect(await write('x', { runId, owner, epoch: 2 })).toEqual('refused');
      expect(await write('x', { runId, owner: unique('process'), epoch: 1 })).toEqual('refused');
      expect(await write('x', { runId: 'unknown' })).toEqual('refused');
      await runs.close(run);
      expect(await write('x', { runId, owner, epoch: 1 })).toEqual('refused');
      expect(await write('x', { runId })).toEqual('refused');

      expect(await eventsOf(store, key)).toEqual(['start', 'a', 'b']);
    });

    it('looks for the run in the conversation only', async ({ store, open }) => {
      const run = await open();
      const other = await open({ key: freshKey(run.key.namespace) });

      const event = makeEvent(other.key, run.runId, 'x');
      expect(await outcomeOf(store.append(other.key, event, { runId: run.runId }))).toEqual(
        'refused',
      );
      const nowhere = freshKey(run.key.namespace);
      expect(await outcomeOf(store.append(nowhere, event, { runId: run.runId }))).toEqual(
        'refused',
      );
      expect(await eventsOf(store, nowhere)).toEqual([]);
    });

    it('an event that is stored already is stored, whatever the guard says', async ({
      store,
      runs,
      open,
      takeOver,
    }) => {
      const run = await open();
      const { key, runId } = run;
      const event = makeEvent(key, runId, 'a');
      await store.append(key, event, run);

      // The answer got lost; the same write comes again later, from an owner that lost the run.
      const { claimed } = await takeOver(run.owner);
      expect(await outcomeOf(store.append(key, event, run))).toEqual('done');
      await runs.close(claimed[0] as RunRecord, { event: makeEvent(key, runId, 'end') });
      expect(await outcomeOf(store.append(key, event, run))).toEqual('done');

      expect(await eventsOf(store, key)).toEqual(['start', 'a', 'end']);
    });

    it('nothing is written after the end, however close it comes', async ({
      store,
      runs,
      open,
    }) => {
      for (let round = 0; round < 5; round++) {
        const run = await open();
        const { key, runId } = run;
        const written = ['a', 'b', 'c', 'd'].map((name) => makeEvent(key, runId, name));
        const writes = (events: readonly StoredEvent[]) =>
          events.map((event) => outcomeOf(store.append(key, event, run)));

        // Writes that began before the end as well as after it.
        const before = writes(written.slice(0, 2));
        const end = runs.close(run, { event: makeEvent(key, runId, 'end') });
        const outcomes = await Promise.all([...before, ...writes(written.slice(2))]);
        await end;

        const log = await eventsOf(store, key);
        expect(log[log.length - 1]).toEqual('end');
        const stored = written.filter((_, i) => outcomes[i] === 'done').map(({ name }) => name);
        expect(log.slice(1, -1).sort()).toEqual(stored);
      }
    });
  });

  describe('runs: close', () => {
    it('ends the record and appends the run-end event', async ({ store, runs, open }) => {
      const run = await open();
      const event = makeEvent(run.key, run.runId, 'end');
      await runs.note(run, 'step', 1);

      expect(await runs.close(run, { event, result: { text: 'hi' } })).toEqual([]);

      const closed = { ...run, open: false, result: { text: 'hi' } };
      expect(await runs.get(run.key, run.runId)).toEqual(closed);
      expect((await store.readRun(run.key, run.runId))[1]).toEqual(event);
      expect(await runs.owned(run.owner)).toEqual([]);
      expect(await outcomeOf(runs.notes(run))).toEqual('refused');
      expect(await outcomeOf(runs.note(run, 'step', 2))).toEqual('refused');
    });

    it('takes a run-end event that is in the log already', async ({ store, runs, open }) => {
      const run = await open();
      const event = makeEvent(run.key, run.runId, 'end');
      await store.append(run.key, event, run);

      await runs.close(run, { event });

      expect(await eventsOf(store, run.key)).toEqual(['start', 'end']);
      expect((await runs.get(run.key, run.runId))?.open).toEqual(false);
    });

    it('sent again it answers the same; another end is refused', async ({ store, runs, open }) => {
      const run = await open();
      const { key, runId, owner } = run;
      await runs.send(key, runId, { id: 'm1', body: { text: 'one' } });
      await runs.send(key, runId, { id: 'm2', body: { text: 'two' } });
      const event = makeEvent(key, runId, 'end');
      const left = [{ run: { key, runId, epoch: 1, owner }, id: 'm2', body: { text: 'two' } }];

      const end = { event, result: 'first', acknowledge: ['m1', 'unknown'] };
      expect(await runs.close(run, end)).toEqual(left);
      expect(await runs.close(run, end)).toEqual(left);
      // How the sender of m2 finds out that nobody took it.
      expect(await runs.close(run)).toEqual(left);

      const other = { event: makeEvent(key, runId, 'cancelled'), result: 'second' };
      expect(await outcomeOf(runs.close(run, other))).toEqual('refused');
      expect(await outcomeOf(runs.close({ ...run, epoch: 2 }))).toEqual('refused');
      expect(await eventsOf(store, key)).toEqual(['start', 'end']);
      expect((await runs.get(key, runId))?.result).toEqual('first');
    });

    it('of simultaneous ends exactly one counts', async ({ store, runs, open }) => {
      const run = await open();
      const ends = ['completed', 'failed', 'cancelled'].map((name) =>
        makeEvent(run.key, run.runId, name),
      );

      const outcomes = await Promise.all(
        ends.map((event) => outcomeOf(runs.close(run, { event, result: event.name }))),
      );

      const winner = ends.filter((_, i) => outcomes[i] === 'done').map(({ name }) => name);
      expect(winner.length).toEqual(1);
      expect(await eventsOf(store, run.key)).toEqual(['start', ...winner]);
      expect((await runs.get(run.key, run.runId))?.result).toEqual(winner[0]);
    });
  });

  describe('runs: notes', () => {
    it('the first value for an id stays, and everybody gets it', async ({ runs, open }) => {
      const run = await open();

      expect(await runs.note(run, 'model-call', { text: 'first' })).toEqual({ text: 'first' });
      expect(await runs.note(run, 'model-call', { text: 'second' })).toEqual({ text: 'first' });
      expect(await runs.note(run, 'nothing', null)).toEqual(null);
      const values = await Promise.all([1, 2, 3, 4].map((n) => runs.note(run, 'race', n)));

      expect(new Set(values).size).toEqual(1);
      const notes = await runs.notes(run);
      expect(notes.length).toEqual(3);
      expect(Object.fromEntries(notes.map(({ id, value }) => [id, value]))).toEqual({
        'model-call': { text: 'first' },
        nothing: null,
        race: values[0],
      });
    });

    it('belong to one run', async ({ runs, open }) => {
      const run = await open();
      const other = await open({ key: run.key });
      await runs.note(run, 'step', 1);

      expect(await runs.notes(other)).toEqual([]);
      expect(await outcomeOf(runs.notes({ ...run, epoch: 2 }))).toEqual('refused');
      expect(await outcomeOf(runs.notes({ ...run, runId: 'unknown' }))).toEqual('refused');
    });
  });

  describe('runs: messages', () => {
    it('come with every heartbeat of the owner until they are acknowledged', async ({
      runs,
      open,
    }) => {
      const run = await open();
      const { key, runId, owner } = run;
      expect(await runs.send(key, runId, { id: 'm1', body: { stop: true } })).toEqual(true);
      expect(await runs.send(key, runId, { id: 'm2', body: null })).toEqual(true);

      const first = await beat(runs, owner);
      expect(first).toEqual([
        { run: { key, runId, epoch: 1, owner }, id: 'm1', body: { stop: true } },
        { run: { key, runId, epoch: 1, owner }, id: 'm2', body: null },
      ]);
      expect(await beat(runs, owner)).toEqual(first);
      expect(await beat(runs, unique('process'))).toEqual([]);

      expect(ids(await beat(runs, owner, first.slice(0, 1)))).toEqual(['m2']);
      expect(ids(await beat(runs, owner, first))).toEqual([]);
      expect(await beat(runs, owner)).toEqual([]);
    });

    it('a message sent again is delivered once, and accepted for good', async ({ runs, open }) => {
      const run = await open();
      const { key, runId, owner } = run;
      const message = { id: 'm1', body: 'hi' };
      await Promise.all([1, 2, 3].map(() => runs.send(key, runId, message)));
      const messages = await beat(runs, owner);
      expect(ids(messages)).toEqual(['m1']);

      await beat(runs, owner, messages);
      expect(await runs.send(key, runId, message)).toEqual(true);
      expect(await beat(runs, owner)).toEqual([]);

      // After the end: a `false` would make the sender start a new run for a handled message.
      expect(await runs.close(run)).toEqual([]);
      expect(await runs.send(key, runId, message)).toEqual(true);
      expect(await runs.send(key, runId, { id: 'm2', body: 'too late' })).toEqual(false);
      expect(await runs.close(run)).toEqual([]);
    });

    it('a run that is not open, or not in this conversation, takes none', async ({
      runs,
      open,
    }) => {
      const run = await open();
      const message = { id: 'm1', body: 'hi' };

      expect(await runs.send(run.key, 'unknown', message)).toEqual(false);
      expect(await runs.send(freshKey(run.key.namespace), run.runId, message)).toEqual(false);
      expect(await beat(runs, run.owner)).toEqual([]);
    });

    it('a message sent while the run ends is accepted or not, never lost', async ({
      runs,
      open,
    }) => {
      for (let round = 0; round < 10; round++) {
        const run = await open();
        const send = (id: string) => runs.send(run.key, run.runId, { id, body: id });

        const [first, left, second] = await Promise.all([send('m1'), runs.close(run), send('m2')]);

        const accepted = [...(first ? ['m1'] : []), ...(second ? ['m2'] : [])];
        expect([...ids(left)].sort()).toEqual(accepted);
        expect(await runs.close(run)).toEqual(left);
      }
    });

    it('what a run left when it ended is settled, whoever acknowledges it later', async ({
      runs,
      open,
    }) => {
      for (let round = 0; round < 5; round++) {
        const root = await open();
        const run = await open({ parent: root });
        const { key, runId, owner } = run;
        for (const id of ['m1', 'm2']) await runs.send(key, runId, { id, body: id });
        const messages = await beat(runs, owner);

        const [left] = await Promise.all([runs.close(run), beat(runs, owner, messages)]);

        // The acknowledgement came first or it is ignored.
        expect(left).toEqual(left.length === 0 ? [] : messages);
        await beat(runs, owner, messages);
        expect(await runs.close(run)).toEqual(left);
        await runs.close(root);
      }
    });

    it('one its owner read but did not acknowledge goes to the next owner', async ({
      runs,
      open,
      takeOver,
    }) => {
      const run = await open();
      await runs.send(run.key, run.runId, { id: 'm1', body: 'hi' });
      const read = await beat(runs, run.owner);

      const { owner } = await takeOver(run.owner);
      // The former owner's word does not count any more: what it did about it is lost with it.
      await beat(runs, run.owner, read);

      const messages = await beat(runs, owner);
      expect(messages).toEqual([{ ...read[0], run: { ...read[0]?.run, owner, epoch: 2 } }]);
      expect(await beat(runs, owner, messages)).toEqual([]);
    });
  });

  describe('runs: claim', () => {
    it('takes a released run over at once, and it is not a crash', async ({
      store,
      runs,
      open,
      takeOver,
    }) => {
      const run = await open({ slot: 'exclusive', data: { n: 1 } });
      await runs.note(run, 'step', 1);
      const claim = { leaseMs: LONG_LEASE, network: run.network, limit: 10 };
      expect(await runs.claim({ ...claim, owner: unique('process') })).toEqual([]);

      await runs.release(run.owner);
      expect((await runs.get(run.key, run.runId))?.claimable).toEqual(true);
      const { owner, claimed } = await takeOver(run.owner);

      const mine: RunRecord = { ...run, owner, epoch: 2, crashes: 0 };
      expect(claimed).toEqual([mine]);
      expect(await runs.get(run.key, run.runId)).toEqual(mine);
      expect(await runs.owned(run.owner)).toEqual([]);
      expect(await runs.notes(mine)).toEqual([{ id: 'step', value: 1 }]);
      const event = makeEvent(run.key, run.runId, 'a');
      expect(await outcomeOf(store.append(run.key, event, mine))).toEqual('done');
    });

    it('refuses everything the former owner still does', async ({
      store,
      runs,
      open,
      input,
      takeOver,
    }) => {
      const run = await open();
      const { key, runId } = run;
      await takeOver(run.owner);

      const writes: Array<Promise<unknown>> = [
        store.append(key, makeEvent(key, runId, 'x'), run),
        runs.note(run, 'step', 1),
        runs.notes(run),
        runs.open(input({ parent: run })),
        runs.close(run, { event: makeEvent(key, runId, 'end') }),
      ];
      expect(await Promise.all(writes.map(outcomeOf))).toEqual(writes.map(() => 'refused'));

      expect(await eventsOf(store, key)).toEqual(['start']);
      expect((await runs.get(key, runId))?.open).toEqual(true);
    });

    it('a write that meets a claim is stored before it or refused', async ({
      store,
      runs,
      open,
      takeOver,
    }) => {
      for (let round = 0; round < 5; round++) {
        const run = await open({ owner: unique('process') });
        const { key, runId } = run;
        const write = (name: string) =>
          outcomeOf(store.append(key, makeEvent(key, runId, name), run));

        const [a, b, , c, d, noted] = await Promise.all([
          write('a'),
          write('b'),
          takeOver(run.owner).then(({ claimed }) =>
            store.append(key, makeEvent(key, runId, 'claimed'), claimed[0]),
          ),
          write('c'),
          write('d'),
          outcomeOf(runs.note(run, 'step', 1)),
        ]);

        const outcomes = { a, b, c, d };
        const stored = Object.entries(outcomes).filter(([, outcome]) => outcome === 'done');
        const log = await eventsOf(store, key);
        expect(log[log.length - 1]).toEqual('claimed');
        expect(log.slice(1, -1).sort()).toEqual(stored.map(([name]) => name));
        // What the former owner noted in time, the new one finds.
        const mine = await runs.notes((await runs.get(key, runId)) as RunRecord);
        expect(mine.length === 1).toEqual(noted === 'done');
      }
    });

    it('takes a run with its open children, a parent before its children', async ({
      runs,
      open,
      takeOver,
    }) => {
      const root = await open();
      const child = await open({ parent: root });
      const ended = await open({ parent: root });
      const grandchild = await open({ parent: child });
      // One child had just ended: its end is stored, so there is nothing to carry on.
      await runs.close(ended, { result: 'done' });

      const { owner, claimed } = await takeOver(root.owner);

      expect(claimed).toEqual(
        [root, child, grandchild].map((run) => ({ ...run, owner, epoch: 2 })),
      );
      const found = await runs.get(ended.key, ended.runId);
      expect(found).toEqual({ ...ended, open: false, result: 'done' });
      expect(await outcomeOf(runs.close(grandchild))).toEqual('refused');
      // A child opened under the new owner is new, whatever its parent went through.
      const late = await open({ parent: claimed[0], owner });
      expect([late.epoch, late.crashes]).toEqual([1, 0]);
      expect((await runs.owned(owner)).length).toEqual(4);
    });

    it('a child that ends while its tree is claimed is ended or claimed, not both', async ({
      runs,
      open,
      takeOver,
    }) => {
      for (let round = 0; round < 5; round++) {
        const root = await open({ owner: unique('process') });
        const child = await open({ parent: root, owner: root.owner });

        const [closed, { claimed }] = await Promise.all([
          outcomeOf(runs.close(child, { result: 'done' })),
          takeOver(root.owner),
        ]);

        expect(runIds(claimed)).toEqual(
          closed === 'done' ? [root.runId] : [root.runId, child.runId],
        );
      }
    });

    it('simultaneous claims share the runs out, none is taken twice', async ({
      runs,
      open,
      network,
      owner,
    }) => {
      const opened: string[] = [];
      for (let i = 0; i < 8; i++) opened.push((await open()).runId);
      await runs.release(owner);

      const claimers = Array.from({ length: 4 }, () => unique('process'));
      const claimed: string[] = [];
      await eventually(async () => {
        const answers = await Promise.all(
          claimers.map((each) =>
            runs.claim({ owner: each, leaseMs: LONG_LEASE, network, limit: 3 }),
          ),
        );
        for (const answer of answers) {
          expect(answer.length <= 3).toEqual(true);
          claimed.push(...runIds(answer));
        }
        return claimed.length >= opened.length ? claimed : undefined;
      });

      expect([...claimed].sort()).toEqual([...opened].sort());
      const owned = await Promise.all(claimers.map((each) => runs.owned(each)));
      expect(owned.flat().every((run) => run.epoch === 2 && run.crashes === 0)).toEqual(true);
      expect(owned.flat().length).toEqual(opened.length);
    });

    it('a claim whose answer got lost is found with owned', async ({ runs, open, takeOver }) => {
      const root = await open();
      await open({ parent: root });

      const { owner, claimed } = await takeOver(root.owner);

      const claim = { owner, leaseMs: LONG_LEASE, network: root.network, limit: 10 };
      expect(await runs.claim(claim)).toEqual([]);
      expect(await runs.owned(owner)).toEqual(claimed);
    });

    it('release is the last word of a process', async ({ runs, open, network }) => {
      const run = await open();
      await runs.release(run.owner);
      await runs.release(run.owner);

      // A heartbeat that was still on its way does not take the lease back.
      const { lapses } = await runs.heartbeat({ owner: run.owner, leaseMs: LONG_LEASE });
      expect({ lapses }).toEqual({ lapses: Math.max(lapses, 1) });
      expect((await runs.get(run.key, run.runId))?.claimable).toEqual(true);

      const other = await open({ owner: unique('process') });
      await runs.release(other.owner);
      const claim = { leaseMs: LONG_LEASE, network, limit: 10 };
      expect(await runs.claim({ ...claim, owner: run.owner })).toEqual([]);

      // A run it still opens is everybody's.
      const late = await open({ key: run.key });
      expect((await runs.get(late.key, late.runId))?.claimable).toEqual(true);
      const claimed = await runs.claim({ ...claim, owner: unique('process') });
      expect(runIds(claimed).sort()).toEqual([run.runId, other.runId, late.runId].sort());
    });
  });

  describe('runs: releaseRun', () => {
    it('gives up a run with its tree, and leaves the owner the others', async ({
      store,
      runs,
      open,
      network,
    }) => {
      if (!runs.releaseRun) return;
      const root = await open();
      const child = await open({ parent: root });
      const other = await open();
      await runs.note(root, 'step', 1);
      await runs.send(child.key, child.runId, { id: 'm1', body: 'hi' });

      await runs.releaseRun(root);

      for (const run of [root, child]) {
        const found = await runs.get(run.key, run.runId);
        expect([found?.open, found?.claimable, found?.epoch]).toEqual([true, true, 1]);
      }
      expect(await runs.owned(other.owner)).toEqual([other]);
      expect(await beat(runs, other.owner)).toEqual([]);

      const owner = unique('process');
      const claimed = await runs.claim({ owner, leaseMs: LONG_LEASE, network, limit: 10 });
      expect(claimed).toEqual([root, child].map((run) => ({ ...run, owner, epoch: 2 })));
      expect(await runs.notes(claimed[0] as RunRecord)).toEqual([{ id: 'step', value: 1 }]);
      expect(ids(await beat(runs, owner))).toEqual(['m1']);

      const event = makeEvent(other.key, other.runId, 'a');
      expect(await outcomeOf(store.append(other.key, event, other))).toEqual('done');
      const late = await open({ owner: other.owner });
      expect((await runs.get(late.key, late.runId))?.claimable).toEqual(false);
    });

    it('gives up the whole tree also for a run that is not its root', async ({
      runs,
      open,
      network,
    }) => {
      if (!runs.releaseRun) return;
      const root = await open();
      const child = await open({ parent: root });
      const sibling = await open({ parent: root });
      // What is left of it when the root is over.
      await runs.close(root);

      await runs.releaseRun(child);

      const claim = { owner: unique('process'), leaseMs: LONG_LEASE, network, limit: 10 };
      expect(runIds(await runs.claim(claim))).toEqual([child.runId, sibling.runId]);
    });

    it('refuses what the former owner still writes, also before anybody claims it', async ({
      store,
      runs,
      open,
      input,
    }) => {
      if (!runs.releaseRun) return;
      const run = await open();
      const { key, runId } = run;
      await runs.releaseRun(run);

      const writes: Array<Promise<unknown>> = [
        store.append(key, makeEvent(key, runId, 'x'), run),
        runs.note(run, 'step', 1),
        runs.notes(run),
        runs.open(input({ parent: run })),
        runs.close(run, { event: makeEvent(key, runId, 'end') }),
      ];
      expect(await Promise.all(writes.map(outcomeOf))).toEqual(writes.map(() => 'refused'));
      expect(await eventsOf(store, key)).toEqual(['start']);
      expect(await runs.send(key, runId, { id: 'm1', body: 'hi' })).toEqual(true);
    });

    it('leaves a run alone that is not of that owner, in that epoch, or is over', async ({
      runs,
      open,
      network,
    }) => {
      if (!runs.releaseRun) return;
      const run = await open();
      const closed = await open();
      await runs.close(closed, { result: 'done' });
      const record = await runs.get(closed.key, closed.runId);
      await runs.releaseRun(closed);
      expect(await runs.get(closed.key, closed.runId)).toEqual(record);
      await runs.releaseRun({ ...run, owner: unique('process') });
      await runs.releaseRun({ ...run, epoch: 2 });
      await runs.releaseRun({ ...run, runId: unique('run') });
      expect(await runs.get(run.key, run.runId)).toEqual(run);

      await runs.releaseRun(run);
      await runs.releaseRun(run);
      const claim = { owner: unique('process'), leaseMs: LONG_LEASE, network, limit: 10 };
      const [claimed] = await runs.claim(claim);
      expect(claimed?.epoch).toEqual(2);
      // Its first answer was lost, and somebody has the run by now.
      await runs.releaseRun(run);
      expect(await runs.get(run.key, run.runId)).toEqual(claimed);

      // The next one can give it up as well.
      await runs.releaseRun(claimed as RunRecord);
      const again = await runs.claim({ ...claim, owner: unique('process') });
      expect(again.map(({ epoch, crashes }) => [epoch, crashes])).toEqual([[3, 0]]);
    });

    it('meets others: a write is stored before it or refused, and one claim gets the run', async ({
      store,
      runs,
      open,
      network,
    }) => {
      const { releaseRun } = runs;
      if (!releaseRun) return;
      const claimers = Array.from({ length: 3 }, () => unique('process'));
      for (let round = 0; round < 5; round++) {
        const run = await open();
        const others = [await open(), await open()];
        const write = (name: string) =>
          outcomeOf(store.append(run.key, makeEvent(run.key, run.runId, name), run));
        const claimed: string[] = [];
        const claimAll = async (): Promise<string[] | undefined> => {
          const claims = claimers.map((owner) =>
            runs.claim({ owner, leaseMs: LONG_LEASE, network, limit: 2 }),
          );
          claimed.push(...(await Promise.all(claims)).flatMap(runIds));
          return claimed.length > others.length ? claimed : undefined;
        };

        const [a, b] = await Promise.all([
          write('a'),
          write('b'),
          claimAll(),
          ...[run, ...others].map((each) => releaseRun.call(runs, each)),
        ]);
        await eventually(claimAll);

        expect([...claimed].sort()).toEqual(runIds([run, ...others]).sort());
        const stored = Object.entries({ a, b }).filter(([, outcome]) => outcome === 'done');
        const log = await eventsOf(store, run.key);
        expect(log.slice(1).sort()).toEqual(stored.map(([name]) => name));
      }
    });
  });

  describe('runs: leases', () => {
    const claimOnce = (runs: RunLedger, network: string) =>
      runs.claim({ owner: unique('process'), leaseMs: LONG_LEASE, network, limit: 10 });
    const claimedAfter = (runs: RunLedger, network: string) =>
      eventually(async () => {
        const claimed = await claimOnce(runs, network);
        return claimed.length > 0 ? claimed : undefined;
      });

    it(
      'a run whose owner went silent is claimed, and that counts as a crash',
      async ({ store, runs, open, network }) => {
        const run = await open({ leaseMs: SHORT_LEASE });

        const [claimed] = (await claimedAfter(runs, network)) ?? [];

        expect([claimed?.runId, claimed?.epoch, claimed?.crashes]).toEqual([run.runId, 2, 1]);
        // The process was only paused: it wakes up and writes.
        const event = makeEvent(run.key, run.runId, 'x');
        expect(await outcomeOf(store.append(run.key, event, run))).toEqual('refused');
        expect(await outcomeOf(runs.close(run))).toEqual('refused');
        const { lapses } = await runs.heartbeat({ owner: run.owner, leaseMs: LONG_LEASE });
        expect({ lapses }).toEqual({ lapses: Math.max(lapses, 1) });
        expect(await runs.owned(run.owner)).toEqual([]);
      },
      'durable',
    );

    it(
      'heartbeats keep the runs of a process, all with one lease',
      async ({ runs, open, network, owner }) => {
        const run = await open({ leaseMs: SHORT_LEASE });
        await open({ leaseMs: SHORT_LEASE });
        // On a slow store the short lease may be over by now; after this one nothing lapses.
        const { lapses } = await runs.heartbeat({ owner, leaseMs: LONG_LEASE });

        await wait(2 * SHORT_LEASE);
        const claim = { owner: unique('process'), leaseMs: LONG_LEASE, network, limit: 10 };
        expect(await runs.claim(claim)).toEqual([]);
        expect((await runs.get(run.key, run.runId))?.claimable).toEqual(false);

        // A shorter lease does not cut a longer one: the calls may arrive in any order.
        await runs.heartbeat({ owner, leaseMs: 1 });
        await wait(20);
        expect(await runs.claim(claim)).toEqual([]);
        expect((await runs.heartbeat({ owner, leaseMs: LONG_LEASE })).lapses).toEqual(lapses);
      },
      'durable',
    );

    it(
      'runs nobody claimed are still their owner’s after a lapse, and it learns of it',
      async ({ store, runs, open, network, owner }) => {
        const run = await open({ leaseMs: SHORT_LEASE });
        const claimable = await eventually(async () => {
          const record = await runs.get(run.key, run.runId);
          return record?.claimable ? record : undefined;
        });
        expect(claimable?.epoch).toEqual(1);

        // Whatever it calls first renews the lease; the lapse is not forgotten by that.
        const own = { owner, leaseMs: LONG_LEASE, network, limit: 10 };
        expect(await runs.claim(own)).toEqual([]);
        await open();
        const { lapses } = await runs.heartbeat({ owner, leaseMs: LONG_LEASE });
        expect(lapses).toEqual(1);
        expect((await runs.heartbeat({ owner, leaseMs: LONG_LEASE })).lapses).toEqual(1);

        expect((await runs.owned(owner)).map(({ epoch }) => epoch)).toEqual([1, 1]);
        const event = makeEvent(run.key, run.runId, 'a');
        expect(await outcomeOf(store.append(run.key, event, run))).toEqual('done');
        expect(await runs.claim({ ...own, owner: unique('process') })).toEqual([]);
      },
      'durable',
    );

    it(
      'of simultaneous claims of a dead process’s run exactly one gets it',
      async ({ runs, open, network }) => {
        const run = await open({ leaseMs: SHORT_LEASE });
        await wait(2 * SHORT_LEASE);

        const answers = await Promise.all([1, 2, 3, 4].map(() => claimOnce(runs, network)));

        const claimed = answers.flat();
        expect(claimed.map(({ runId, epoch }) => [runId, epoch])).toEqual([[run.runId, 2]]);
      },
      'durable',
    );

    it(
      'a tree counts its crashes, handovers left out',
      async ({ runs, open, network, takeOver }) => {
        const root = await open({ leaseMs: SHORT_LEASE });
        const first = unique('process');
        await wait(2 * SHORT_LEASE);
        await runs.claim({ owner: first, leaseMs: SHORT_LEASE, network, limit: 10 });
        const [again] = (await claimedAfter(runs, network)) ?? [];
        const child = await open({ parent: again, owner: again?.owner });
        const { claimed } = await takeOver(again?.owner ?? '');

        expect(claimed.map(({ runId, epoch, crashes }) => [runId, epoch, crashes])).toEqual([
          [root.runId, 4, 2],
          [child.runId, 2, 0],
        ]);
      },
      'durable',
    );

    test.it('without durable, a lease only ends with release', async () => {
      const store = await createStore();
      if (!store.runs || store.runs.durable) return;
      const { runs, open, network, owner } = benchOf(store, store.runs);
      const run = await open({ leaseMs: 1 });
      await wait(10);

      expect((await runs.get(run.key, run.runId))?.claimable).toEqual(false);
      expect(await claimOnce(runs, network)).toEqual([]);
      expect((await runs.heartbeat({ owner, leaseMs: 1 })).lapses).toEqual(0);
    });
  });

  describe('runs: deleteContext', () => {
    it('deletes the runs too: an open one is refused at its next write', async ({
      store,
      runs,
      open,
      input,
    }) => {
      if (!store.deleteContext) return;
      const run = await open({ slot: 'exclusive', idempotencyKey: 'order-1' });
      const { key, runId, owner } = run;
      await runs.note(run, 'step', 1);
      await runs.send(key, runId, { id: 'm1', body: 'hi' });
      const stored: StoredEvent = makeEvent(key, runId, 'a');
      await store.append(key, stored, run);

      await store.deleteContext(key);

      expect(await runs.get(key, runId)).toEqual(undefined);
      const byKey = { namespace: key.namespace, network: run.network, idempotencyKey: 'order-1' };
      expect(await runs.find({ ...byKey, runId })).toEqual(undefined);
      expect(await runs.owned(owner)).toEqual([]);
      const writes: Array<Promise<unknown>> = [
        store.append(key, makeEvent(key, runId, 'b'), run),
        // Even an event that was stored: the user wants it gone.
        store.append(key, stored, { runId }),
        runs.note(run, 'step', 1),
        runs.open(input({ parent: run })),
        runs.close(run, { event: makeEvent(key, runId, 'end') }),
      ];
      expect(await Promise.all(writes.map(outcomeOf))).toEqual(writes.map(() => 'refused'));
      expect(await runs.send(key, runId, { id: 'm1', body: 'hi' })).toEqual(false);
      expect((await runs.heartbeat({ owner, leaseMs: LONG_LEASE })).messages).toEqual([]);
      expect(await eventsOf(store, key)).toEqual([]);

      // The conversation, and the key, are free for a new start.
      const next = await open({ key, slot: 'exclusive', idempotencyKey: 'order-1' });
      expect(next.epoch).toEqual(1);
      expect(await outcomeOf(store.append(key, stored, run))).toEqual('refused');
      expect(await eventsOf(store, key)).toEqual(['start']);
    });

    it('keeps the run of an earlier owner out of another one with its id', async ({
      store,
      runs,
      open,
      input,
    }) => {
      if (!store.deleteContext) return;
      const former = await open();
      const { key, runId } = former;
      await store.deleteContext(key);
      const now = await open({ key, runId, owner: unique('process') });
      await runs.note(now, 'step', 'now');

      const write = () =>
        Promise.all(
          [
            store.append(key, makeEvent(key, runId, 'x'), former),
            runs.note(former, 'step', 1),
            runs.notes(former),
            runs.open(input({ parent: former })),
            runs.close(former, { event: makeEvent(key, runId, 'end') }),
            runs.close(former),
          ].map(outcomeOf),
        );
      const refused = Array.from({ length: 6 }, () => 'refused');
      expect(await write()).toEqual(refused);
      expect(await runs.get(key, runId)).toEqual(now);
      expect(await runs.notes(now)).toEqual([{ id: 'step', value: 'now' }]);

      await store.append(key, makeEvent(key, runId, 'a'), now);
      await runs.close(now);
      expect(await write()).toEqual(refused);
      expect(await outcomeOf(runs.close(now))).toEqual('done');
      expect(await eventsOf(store, key)).toEqual(['start', 'a']);
    });

    it('deletes the runs in the conversations that belong to it', async ({ store, runs, open }) => {
      if (!store.deleteContext) return;
      const parent = await open();
      const contextId = `${childContextPrefix(parent.key.contextId)}call-1/a`;
      const child = await open({ parent, key: { ...parent.key, contextId } });

      await store.deleteContext(parent.key);

      expect(await runs.get(child.key, child.runId)).toEqual(undefined);
      expect(await runs.owned(parent.owner)).toEqual([]);
      const late = store.append(child.key, makeEvent(child.key, child.runId, 'late'), child);
      expect(await outcomeOf(late)).toEqual('refused');
      expect(await eventsOf(store, child.key)).toEqual([]);
    });

    it('no run that begins meanwhile in a conversation that belongs to it stays', async ({
      store,
      runs,
      open,
      input,
    }) => {
      if (!store.deleteContext) return;
      for (let round = 0; round < 5; round++) {
        const parent = await open();
        const contextId = `${childContextPrefix(parent.key.contextId)}call-${round}/a`;
        const child = input({ parent, key: { ...parent.key, contextId } });

        await Promise.all([outcomeOf(runs.open(child)), store.deleteContext(parent.key)]);

        expect(await runs.get(child.key, child.runId)).toEqual(undefined);
        expect(await eventsOf(store, child.key)).toEqual([]);
      }
    });

    it('leaves child runs in other conversations to be ended', async ({
      store,
      runs,
      open,
      takeOver,
    }) => {
      if (!store.deleteContext) return;
      const parent = await open();
      const ended = await open({ parent });
      const orphan = await open({ parent });

      await store.deleteContext(parent.key);

      const event = makeEvent(ended.key, ended.runId, 'end');
      expect(await outcomeOf(runs.close(ended, { event }))).toEqual('done');
      const { owner, claimed } = await takeOver(parent.owner);
      expect(claimed).toEqual([{ ...orphan, owner, epoch: 2 }]);
      expect(await outcomeOf(runs.close({ ...orphan, owner, epoch: 2 }))).toEqual('done');
    });

    it('a run that is started while its conversation is deleted is there or not', async ({
      store,
      runs,
      open,
      input,
    }) => {
      if (!store.deleteContext) return;
      for (let round = 0; round < 5; round++) {
        const { key } = await open();
        const run = input({ key, slot: 'shared' });

        const [answer] = await Promise.all([runs.open(run), store.deleteContext(key)]);

        // Opened before the deletion or after it: the record and the log agree.
        expect(answer.status).toEqual('opened');
        const record = await runs.get(key, run.runId);
        expect(await eventsOf(store, key)).toEqual(record ? ['start'] : []);
        expect(await outcomeOf(runs.close(answer.run))).toEqual(record ? 'done' : 'refused');
      }
    });
  });
}
