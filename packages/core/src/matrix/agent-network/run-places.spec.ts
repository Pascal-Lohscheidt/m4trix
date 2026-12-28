import { Effect } from 'effect';
import { describe, expect, test } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import type { Envelope } from './envelope.js';
import { createEventPlane } from './event-plane.js';
import type { TrackedRun } from './plane-internals.js';
import { ConversationBusyError, RunIdInUseError } from './run-errors.js';
import { createRunPlaces, type PlaceRequest } from './run-places.js';
import type { RunInTree } from './run-records.js';
import { createRunRegistry } from './run-registry.js';
import type { StoredEvent } from './stores/agent-network-store.js';
import { createProcessRunLedger, type ProcessRunLedger } from './stores/process-run-ledger.js';

/** What a test says of a run. */
type RunOptions = Partial<PlaceRequest> & {
  /** How long it takes until it is over when it is cancelled. Default: it is at once. */
  readonly untilCancelled?: Promise<void>;
};

/**
 * What is hard to bring about with a network: what happens while the ledger, which will be a
 * database one day, has not answered. The rest is in `when-busy.*.integration.spec.ts`.
 */

const plane = Effect.runSync(createEventPlane({ network: AgentNetwork.setup(() => {}) }));
const contextId = 'c';

const eventOf = (runId: string, name = 'go'): Envelope & StoredEvent => ({
  name,
  meta: { runId, contextId, eventId: `${runId}-${name}`, ts: 0 },
  payload: {},
});

function gate() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

function createPlaces(wrap: (ledger: ProcessRunLedger) => Partial<ProcessRunLedger> = () => ({})) {
  const stored: string[] = [];
  const ledger = createProcessRunLedger({
    append: async (_, { meta, name }) => void stored.push(`${meta.runId} ${name}`),
  });
  const registry = createRunRegistry();
  const places = createRunPlaces({ ...ledger, ...wrap(ledger) }, registry);

  /** A run that asks for its place when `take` is called, and is over once it is cancelled. */
  function run(runId: string, { untilCancelled, ...options }: RunOptions = {}) {
    let isOver = false;
    const over = gate();
    const end = (): void => {
      isOver = true;
      over.open();
    };
    const cancelled: string[] = [];
    const positions: number[] = [];
    const place = places.claim({
      meta: { runId, contextId },
      principalId: undefined,
      event: eventOf(runId),
      policy: 'queue',
      isAlone: false,
      isIdGiven: false,
      parent: undefined,
      isOver: () => isOver,
      ended: () => over.opened,
      onWaiting: (position) => void positions.push(position),
      ...options,
    });
    const tracked: TrackedRun = {
      outcome: () =>
        isOver ? { status: 'cancelled', payload: { reason: 'requested' } } : undefined,
      accepted: Effect.void,
      neverBegan: () => false,
      awaitEnd: Effect.never,
      awaitConcluded: Effect.never,
      cancel: (reason) =>
        Effect.sync(() => {
          if (isOver) return false;
          cancelled.push(reason);
          if (untilCancelled) untilCancelled.then(end);
          else end();
          return true;
        }),
      listen: () => () => {},
      writing: () => undefined,
      takeAnswer: () => false,
      hold: () => () => {},
      supervise: () => Effect.void,
    };
    const leave = registry.add({
      plane,
      meta: { runId, contextId },
      principalId: undefined,
      run: tracked,
      isChild: false,
      place,
    });
    return {
      place,
      leave,
      end,
      cancelled,
      positions,
      take: () => place.take(() => place.open(eventOf(runId))),
      close: async () => {
        end();
        await place.close(eventOf(runId, 'end'));
        leave();
        place.passOn();
      },
    };
  }
  return { ledger, places, run, stored };
}

const inUse = expect.any(RunIdInUseError);
const nothingLeft = { open: 0, inLine: 0 };

describe('a run that is over while the ledger is asked', () => {
  test('gets no place, and whoever is behind it has its turn', async () => {
    const asked = gate();
    const answer = gate();
    const { places, run } = createPlaces((ledger) => ({
      open: async (input) => {
        if (input.runId === 'b') {
          asked.open();
          await answer.opened;
        }
        return ledger.open(input);
      },
    }));
    const [a, b, c] = [run('a'), run('b'), run('c')];
    expect(await a.take()).toBe(true);
    const taking = [b.take(), c.take()];
    await asked.opened;
    b.end();
    answer.open();
    expect(await taking[0]).toBe(false);
    // It was never told that it waits.
    expect(b.positions).toEqual([]);
    await a.close();
    expect(await taking[1]).toBe(true);
    await c.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('never asks when it was over before, also one that need not wait', async () => {
    const { places, run, stored } = createPlaces();
    for (const options of [{ isAlone: true }, { policy: 'parallel' }, {}] as const) {
      const a = run('a', options);
      a.end();
      expect(await a.take()).toBe(false);
      expect(a.place.hasBegun()).toBe(false);
    }
    expect(stored).toEqual([]);
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

describe('a run id that is taken', () => {
  test('is refused, whether the run would have to wait or not', async () => {
    const { places, run } = createPlaces();
    const a = run('a');
    await a.take();
    await a.close();
    const b = run('b');
    await b.take();
    const isIdGiven = true;
    await expect(run('a', { isIdGiven, policy: 'parallel' }).take()).rejects.toEqual(inUse);
    await expect(run('a', { isIdGiven, isAlone: true }).take()).rejects.toEqual(inUse);
    // Behind another one in line it does not ask for the place yet.
    const c = run('c');
    const waiting = c.take();
    await expect(run('a', { isIdGiven }).take()).rejects.toEqual(inUse);
    await b.close();
    await waiting;
    await c.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

test('one whose conversation was made for it waits all the same when others are there', async () => {
  const { places, run } = createPlaces();
  const a = run('a');
  await a.take();
  const b = run('b', { isAlone: true });
  const taking = b.take();
  await expect.poll(() => b.positions).toEqual([1]);
  expect(places.waitingIn({ namespace: 'anonymous', contextId })).toEqual([eventOf('b')]);
  await a.close();
  expect(await taking).toBe(true);
  await b.close();
  expect(places.waitingIn({ namespace: 'anonymous', contextId })).toEqual([]);
});

describe('a run that interrupts, and is interrupted while its id is looked up', () => {
  test('leaves those alone that came after it', async () => {
    const looked = gate();
    const { places, run } = createPlaces((ledger) => ({
      get: async (...args) => {
        await looked.opened;
        return ledger.get(...args);
      },
    }));
    const a = run('a');
    await a.take();
    const b = run('b');
    const waiting = b.take();
    const late = run('late', { policy: 'interrupt', isIdGiven: true });
    const lateTaking = late.take();
    const c = run('c', { policy: 'interrupt' });
    const taking = c.take();
    const d = run('d');
    const last = d.take();
    for (const { cancelled } of [a, b, late]) expect(cancelled).toEqual(['interrupted']);
    looked.open();
    expect(await Promise.all([waiting, lateTaking])).toEqual([false, false]);
    expect([c.cancelled, d.cancelled]).toEqual([[], []]);
    await a.close();
    expect(await taking).toBe(true);
    await c.close();
    expect(await last).toBe(true);
    await d.close();
    expect(await places.inspect()).toEqual(nothingLeft);
  });

  test('also when nobody is in line any more', async () => {
    const looked = gate();
    const { places, run } = createPlaces((ledger) => ({
      get: async (...args) => {
        await looked.opened;
        return ledger.get(...args);
      },
    }));
    const a = run('a');
    await a.take();
    const b = run('b');
    const waiting = b.take();
    const late = run('late', { policy: 'interrupt', isIdGiven: true });
    const lateTaking = late.take();
    const c = run('c', { policy: 'interrupt' });
    const taking = c.take();
    c.end();
    await a.close();
    expect(await Promise.all([waiting, taking])).toEqual([false, false]);
    looked.open();
    expect(await lateTaking).toBe(false);
    expect(await places.inspect()).toEqual(nothingLeft);
  });
});

test('one that is interrupted before it was told that it waits is not told any more', async () => {
  const asked = gate();
  const answer = gate();
  const cancelled = gate();
  const { places, run } = createPlaces((ledger) => ({
    open: async (input) => {
      if (input.runId === 'b') {
        asked.open();
        await answer.opened;
      }
      return ledger.open(input);
    },
  }));
  const a = run('a');
  await a.take();
  const b = run('b', { untilCancelled: cancelled.opened });
  const waiting = b.take();
  await asked.opened;
  const c = run('c', { policy: 'interrupt' });
  const taking = c.take();
  answer.open();
  await expect.poll(() => c.positions).toEqual([1]);
  cancelled.open();
  expect(await waiting).toBe(false);
  expect(b.positions).toEqual([]);
  await a.close();
  expect(await taking).toBe(true);
  await c.close();
  expect(await places.inspect()).toEqual(nothingLeft);
});

test('a run begun in another one may wait behind one that is about to be gone', async () => {
  const { places, run } = createPlaces();
  const a = run('a');
  await a.take();
  const b = run('b');
  const above = { meta: { runId: 'above', contextId: 'other' }, run: {} } as RunInTree;
  const child = run('child', { parent: above });
  // Its plane is shut down: nobody finds it any more, but it has not left the line.
  b.leave();
  const taking = child.take();
  await expect.poll(() => child.positions).toEqual([2]);
  await b.place.abandon();
  expect(child.positions).toEqual([2, 1]);
  await a.close();
  expect(await taking).toBe(true);
  await child.close();
  expect(await places.inspect()).toEqual(nothingLeft);
});

test('the error names the run in the way, one in line when nobody has the place yet', async () => {
  const { run } = createPlaces();
  run('a');
  const refused = run('b', { policy: 'reject' }).take();
  await expect(refused).rejects.toBeInstanceOf(ConversationBusyError);
  await expect(refused).rejects.toMatchObject({ contextId, runId: 'a' });
});
