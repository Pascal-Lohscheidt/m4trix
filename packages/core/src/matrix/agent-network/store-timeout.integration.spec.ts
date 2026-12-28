import { Schema as S } from 'effect';
import type * as Duration from 'effect/Duration';
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ContextFold } from '../context/context-fold.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { NetworkLogger } from '../logger.js';
import type { NetworkMetric } from '../metrics.js';
import { AgentNetwork, type AgentNetworkSetupOptions } from './agent-network.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { FAKED, letTimePass } from './fake-clock.spec-helper.js';
import { type EventHistory, storeKeyOf } from './history.js';
import type { RunningNetwork } from './running-network.js';
import {
  type AgentNetworkStore,
  principalNamespace,
  type StoredEvent,
} from './stores/agent-network-store.js';
import { StoreTimeoutError } from './stores/bounded-store.js';
import { onEachWrite } from './stores/each-write.spec-helper.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

/**
 * A store may stop answering without failing: a broken connection, a lock that nobody releases. A
 * call of the network to it takes no longer than `storeTimeout`.
 */

const Go = AgentNetworkEvent.of('go', S.Struct({}));
const Answer = AgentNetworkEvent.of('answer', S.Struct({}));
const Total = ContextFold.of('total')
  .initial(() => 0)
  .on(Go, (total) => total + 1);

const ids = { runId: 'r', contextId: 'c' };
const key = { namespace: principalNamespace(), contextId: 'c' };
const completed = 'm4trix:run.completed';
const failed = 'm4trix:run.failed';
const SECOND = 1_000;

/** Lets time pass until `done` is settled, faster than a millisecond at a time. */
const soon = <T>(done: Promise<T>): Promise<T> => letTimePass(done, 25);
const never = (): Promise<never> => new Promise(() => {});
const sleep = (millis: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, millis));

type Write = Parameters<typeof onEachWrite>[1];
type LogError = Required<NetworkLogger>['error'];
/**
 * A store in memory whose calls go as `changed` says; it gets the one of the store in memory. What
 * it is to keep passes `write`.
 */
function storeWith(
  changed: (inner: AgentNetworkStore) => Partial<AgentNetworkStore>,
  write: Write = (_event, goOn) => goOn(),
): {
  store: AgentNetworkStore;
  names: () => Promise<string[]>;
} {
  const inner = createInMemoryNetworkStore();
  return {
    store: onEachWrite({ ...inner, ...changed(inner) }, write),
    names: async () => (await inner.readRun(key, ids.runId)).map(({ name }) => name),
  };
}

let app: RunningNetwork | undefined;
let error: ReturnType<typeof vi.fn<LogError>>;
const unhandled: unknown[] = [];
const noteUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
  error = vi.fn<LogError>();
  unhandled.length = 0;
  process.on('unhandledRejection', noteUnhandled);
});
afterEach(async () => {
  if (app) await soon(app.stop());
  app = undefined;
  // Late answers may still come.
  await vi.advanceTimersByTimeAsync(60 * SECOND);
  vi.useRealTimers();
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', noteUnhandled);
  expect(unhandled).toEqual([]);
});

type Logic = (ctx: {
  readonly history: EventHistory;
  readonly total: () => Promise<number>;
}) => Promise<void> | void;

/** `Go` in, `Answer` out, with what `logic` does in between. */
function networkOf(options: AgentNetworkSetupOptions, logic: Logic = () => {}) {
  return AgentNetwork.setup(
    ({ mainChannel, proxy, registerAgent }) => {
      mainChannel.proxy(proxy.sse());
      const agent = Agent.of('agent')
        .listensTo([Go])
        .emits([Answer])
        .folds([Total])
        .logic(async ({ emit, history, folds }) => {
          await logic({ history, total: () => folds.total() });
          emit(Answer.make({}));
        });
      registerAgent(agent).subscribe(mainChannel).publishTo(mainChannel);
    },
    { ...options, logger: { warn: () => {}, error } },
  );
}

async function begin(options: AgentNetworkSetupOptions, logic?: Logic): Promise<RunningNetwork> {
  app = await networkOf(options, logic).start();
  return app;
}

/** Runs `Go` to its end, and says how long that took. */
async function play(running: RunningNetwork) {
  const startedAt = Date.now();
  const handle = await soon(running.start(Go.make({}), ids));
  const outcome = await soon(handle.outcome());
  return { outcome, took: Date.now() - startedAt };
}

const timedOut = (call: string, timeoutMillis = 10 * SECOND) =>
  expect.objectContaining({ _tag: 'StoreTimeoutError', call, timeoutMillis });

const post = (): Request =>
  new Request('http://test/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });

const collect = async (events: AsyncIterable<Envelope>): Promise<Envelope[]> => {
  const all: Envelope[] = [];
  for await (const event of events) all.push(event);
  return all;
};

describe('a store that does not take an event', () => {
  test('fails the run after three tries of 10 seconds, and nobody gets the event', async () => {
    const write = vi.fn<Write>(never);
    const logic = vi.fn<Logic>();
    const { outcome, took } = await play(
      await begin({ store: storeWith(() => ({}), write).store }, logic),
    );

    expect(outcome).toMatchObject({
      status: 'failed',
      error: { _tag: 'NetworkStoreError', eventName: 'go', cause: timedOut('runs.open') },
      payload: { error: { kind: 'store-error' } },
    });
    expect(write.mock.calls.filter(([{ name }]) => name === 'go')).toHaveLength(3);
    expect(logic).not.toHaveBeenCalled();
    // And no more than 5 seconds for its end, which cannot be stored either.
    expect(took).toBeGreaterThanOrEqual(30 * SECOND);
    expect(took).toBeLessThan(36 * SECOND);
  });

  test('says so to its stream, which ends although its end cannot be stored', async () => {
    const { store } = storeWith(
      () => ({}),
      ({ name }, goOn) => (name === 'go' ? goOn() : never()),
    );
    const api = (await begin({ store, storeTimeout: '2 seconds' })).expose(
      registerSSEStream({ triggerEvents: [Go] }),
    );

    const events = await soon(api.createStream({ ...ids, request: post() }, collect));

    expect(events.map(({ name }) => name)).toEqual(['go', failed]);
    expect(events.at(-1)?.payload).toMatchObject({ error: { kind: 'store-error' } });
    const isLogged = (): void =>
      expect(error).toHaveBeenCalledWith(
        `[m4trix] could not store ${failed} of run r:`,
        timedOut('runs.close', 2 * SECOND),
      );
    await soon(vi.waitFor(isLogged));
  });

  test('ends the stream of a run that is stopped, too', async () => {
    const { store } = storeWith(
      () => ({}),
      ({ name }, goOn) => (name === 'go' ? goOn() : never()),
    );
    const isWorking = vi.fn();
    const api = (
      await begin({ store, storeTimeout: '2 seconds' }, () => {
        isWorking();
        return never();
      })
    ).expose(registerSSEStream({ triggerEvents: [Go] }));

    const reading = api.createStream({ ...ids, request: post() }, collect);
    await soon(vi.waitFor(() => expect(isWorking).toHaveBeenCalled()));
    expect(await soon(api.cancel('r'))).toBe(true);

    expect((await soon(reading)).at(-1)?.name).toBe('m4trix:run.cancelled');
  });

  test('is asked again: the run goes on when it takes the event in the end', async () => {
    let calls = 0;
    const { store, names } = storeWith(
      () => ({}),
      async (_event, goOn) => {
        calls++;
        if (calls === 1) return never();
        if (calls === 2) throw new Error('the database is starting up');
        return goOn();
      },
    );
    const metrics: NetworkMetric[] = [];
    const onMetric = (metric: NetworkMetric): void => {
      metrics.push(metric);
    };
    const { outcome } = await play(await begin({ store, onMetric }));

    expect(outcome.status).toBe('completed');
    expect(await names()).toEqual(['go', 'answer', completed]);
    expect(metrics.filter(({ name }) => name === 'm4trix.store.append.errors')).toEqual([
      expect.objectContaining({ attributes: { final: false } }),
      expect.objectContaining({ attributes: { final: false } }),
    ]);
  });
});

test('a store that comes back has what is said from then on', async () => {
  let isDown = true;
  const { store } = storeWith(
    ({ readContext }) => ({
      readContext: (...args) => (isDown ? never() : readContext(...args)),
    }),
    (_event, goOn) => (isDown ? never() : goOn()),
  );
  const running = await begin({ store, storeTimeout: '1 second' });
  expect((await play(running)).outcome.status).toBe('failed');
  isDown = false;

  const next = await soon(running.start(Go.make({}), { contextId: 'c' }));
  expect((await soon(next.outcome())).status).toBe('completed');
  const { events } = await soon(running.history({ contextId: 'c' }).context());
  const ofNext = events.filter(({ meta }) => meta.runId === next.runId);
  expect(ofNext.map(({ name }) => name)).toEqual(['go', 'answer', completed]);
});

describe('a store that takes an event and says so too late', () => {
  /** The first try to store an event goes as `answer` says, the next one as it should. */
  const lateStore = (answer: (store: () => Promise<unknown>) => Promise<void>) => {
    const seen = new Set<string | undefined>();
    return storeWith(
      () => ({}),
      ({ meta: { eventId } }, goOn) => {
        if (seen.has(eventId)) return goOn();
        seen.add(eventId);
        return answer(goOn);
      },
    );
  };

  const ways: Array<[string, (store: () => Promise<unknown>) => Promise<void>]> = [
    [
      'its answer was lost',
      async (store) => {
        await store();
        await sleep(1.5 * SECOND);
      },
    ],
    [
      'the event arrived after the next try',
      async (store) => {
        await sleep(1.5 * SECOND);
        await store();
      },
    ],
    [
      'it says that it failed',
      async (store) => {
        await store();
        await sleep(1.5 * SECOND);
        throw new Error('connection reset');
      },
    ],
  ];

  test.each(ways)('has it once, and the run goes on: %s', async (_, answer) => {
    const { store, names } = lateStore(answer);
    const { outcome } = await play(await begin({ store, storeTimeout: '1 second' }));
    await vi.advanceTimersByTimeAsync(6 * SECOND);

    expect(outcome.status).toBe('completed');
    expect(await names()).toEqual(['go', 'answer', completed]);
  });

  test('an answer in time is one, however slow the store is', async () => {
    const tries: string[] = [];
    const { store } = storeWith(
      () => ({}),
      async ({ name }, goOn) => {
        tries.push(name);
        await sleep(0.9 * SECOND);
        await goOn();
      },
    );
    const { outcome } = await play(await begin({ store, storeTimeout: '1 second' }));
    expect(outcome.status).toBe('completed');
    expect(tries).toEqual(['go', 'answer', completed]);
  });
});

test('an event that was given up does not arrive any more once its run is over', async () => {
  const refusals: unknown[] = [];
  const { store, names } = storeWith(
    () => ({}),
    async ({ name }, goOn) => {
      if (name === 'answer') await sleep(5 * SECOND);
      await goOn().catch((error) => {
        refusals.push(error);
        throw error;
      });
    },
  );
  const { outcome } = await play(await begin({ store, storeTimeout: '1 second' }));
  expect(outcome).toMatchObject({ status: 'failed', payload: { error: { kind: 'store-error' } } });
  expect(await names()).toEqual(['go', failed]);

  await vi.advanceTimersByTimeAsync(20 * SECOND);
  expect(refusals).toHaveLength(3);
  expect(refusals[0]).toMatchObject({ _tag: 'RunFencedError', runId: 'r' });
  expect(await names()).toEqual(['go', failed]);
});

describe('a store that does not answer a question', () => {
  const silent = () => ({
    readRun: vi.fn(never),
    readContext: vi.fn(never),
    readLatest: vi.fn(never),
  });

  test('rejects `app.history` with an error that says which one', async () => {
    const running = await begin({ store: storeWith(silent).store, storeTimeout: 500 });
    const history = running.history({ contextId: 'c' });

    const page = soon(history.context());
    await expect(page).rejects.toBeInstanceOf(StoreTimeoutError);
    await expect(page).rejects.toMatchObject({
      _tag: 'StoreTimeoutError',
      name: 'StoreTimeoutError',
      message: 'The store did not answer "readContext" within 500ms',
      call: 'readContext',
      timeoutMillis: 500,
    });
    await expect(soon(history.latest(Go))).rejects.toEqual(timedOut('readLatest', 500));
    await expect(soon(running.plane.history(ids).run())).rejects.toEqual(timedOut('readRun', 500));
  });

  test('`latest` asks a store without `readLatest` for a page', async () => {
    const { store } = storeWith(() => ({ ...silent(), readLatest: undefined }));
    const running = await begin({ store });
    await expect(soon(running.history({ contextId: 'c' }).latest(Go))).rejects.toEqual(
      timedOut('readContext'),
    );
  });

  test('rejects `history` and folds in an agent, which may go on without', async () => {
    const got: unknown[] = [];
    const note = (error: unknown): void => {
      got.push(error);
    };
    const running = await begin({ store: storeWith(silent).store }, async ({ history, total }) => {
      await history.run().catch(note);
      await history.context().catch(note);
      await history.latest(Go).catch(note);
      await total().catch(note);
    });
    expect((await play(running)).outcome.status).toBe('completed');
    expect(got).toEqual([
      timedOut('readRun'),
      timedOut('readContext'),
      timedOut('readLatest'),
      expect.objectContaining({ _tag: 'StoreTimeoutError' }),
    ]);
  });

  test('fails the run of an agent that cannot go on without', async () => {
    const running = await begin({ store: storeWith(silent).store }, async ({ total }) => {
      await total();
    });
    expect((await play(running)).outcome).toMatchObject({
      status: 'failed',
      payload: { agentId: 'agent', error: { name: 'StoreTimeoutError', kind: 'agent-error' } },
    });
  });

  test('ends the stream of who comes back to a run, so that the client tries again', async () => {
    let isSilent = false;
    const { store } = storeWith(({ readRun }) => ({
      readRun: (...args) => (isSilent ? never() : readRun(...args)),
    }));
    const api = (await begin({ store })).expose(registerSSEStream({ triggerEvents: [Go] }));
    const [first] = await soon(api.createStream({ ...ids, request: post() }, collect));
    const resumed = () =>
      soon(api.createStream({ lastEventId: `c/r/${first?.meta.eventId}` }, collect));
    isSilent = true;
    expect(await resumed()).toEqual([]);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Could not read run "r"'),
      timedOut('readRun'),
    );
    isSilent = false;
    expect((await resumed()).map(({ name }) => name)).toEqual(['answer', completed]);
  });

  test('its own error is passed on as it is', async () => {
    const refused = new Error('connect ECONNREFUSED 10.0.0.7:5432');
    const { store } = storeWith(() => ({
      readContext: async () => {
        throw refused;
      },
      readRun: () => {
        throw refused;
      },
    }));
    const running = await begin({ store });
    await expect(running.history({ contextId: 'c' }).context()).rejects.toBe(refused);
    await expect(running.plane.history(ids).run()).rejects.toBe(refused);
  });
});

describe('storeTimeout', () => {
  test.each([
    Number.POSITIVE_INFINITY,
    '60 days',
  ] as const)('of %s waits for as long as the store takes', async (storeTimeout) => {
    const { store, names } = storeWith(
      () => ({}),
      async (_event, goOn) => {
        await sleep(3 * 60 * SECOND);
        await goOn();
      },
    );
    const running = await begin({ store, storeTimeout });
    const starting = running.start(Go.make({}), ids);
    for (let minute = 0; minute < 10; minute++) await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect((await (await starting).outcome()).status).toBe('completed');
    await vi.waitFor(async () => expect(await names()).toEqual(['go', 'answer', completed]));
  });

  test('leaves no timer behind', async () => {
    await play(await begin({ storeTimeout: '1 hour' }));
    await soon(app?.stop() ?? Promise.resolve());
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    'soon',
    Number.NaN,
    -1,
    0,
    { seconds: 0 },
    { seconds: Number.NaN },
  ])('%s is refused', (storeTimeout) => {
    expect(() => networkOf({ storeTimeout: storeTimeout as Duration.Input })).toThrow(
      'AgentNetwork.setup: storeTimeout must be a duration',
    );
  });

  test('is a duration, and what a store gets stays what it was', async () => {
    expectTypeOf<AgentNetworkSetupOptions['storeTimeout']>().toEqualTypeOf<
      Duration.Input | undefined
    >();
    const stored: StoredEvent[] = [];
    const { store } = storeWith(
      () => ({}),
      (event, goOn) => {
        stored.push(event);
        return goOn();
      },
    );
    const network = networkOf({ store });
    // What is given out is the store itself, with whatever else it can do.
    expect(network.getStore()).toBe(store);
    app = await network.start();
    await play(app);
    expect(stored.map(({ name, meta }) => [name, storeKeyOf(meta)])).toEqual([
      ['go', key],
      ['answer', key],
      [completed, key],
    ]);
  });
});
