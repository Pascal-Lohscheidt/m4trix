import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { FetchEndpoint } from '../io/adapters/fetch-endpoint.js';
import { openPage } from '../io/page.spec-helper.js';
import { registerSSEStream } from '../io/proxy-consumer.js';
import type { AgentNetwork } from './agent-network.js';
import { ChildRunEnded } from './child-run-ended.js';
import { Build, build, createWorkshop, order, Rang } from './detached-runs.spec-helper.js';
import { eventually } from './fake-clock.spec-helper.js';
import {
  key,
  MINUTE,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from './processes.spec-helper.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import {
  breakableConnection,
  type Conduct,
  connectionTo,
} from './stores/connection.spec-helper.js';
import type { RunRecord } from './stores/run-ledger.js';
import { Said, say } from './when-busy.spec-helper.js';

/**
 * Detached runs when several processes have one store: whoever ends one tells the conversation it was
 * begun in, once. And when a conversation is deleted, nothing of it comes back.
 */

useFakeProcesses();

type Options = NonNullable<Parameters<typeof createWorkshop>[0]>;

/** A process. It ends the runs of one that is gone: `recovery.*.spec.ts` have them carried on. */
async function open(store: AgentNetworkStore, { setup, ...options }: Options = {}) {
  const start = { recovery: false } as const;
  const shop = await createWorkshop({
    start,
    ...options,
    setup: { store, name: 'support', ...setup },
  });
  stopAfterwards(shop.app);
  return shop;
}

const { contextId } = key;
/** What is in the conversation, or in another one. */
const logOf = async (store: AgentNetworkStore, of = contextId): Promise<string[]> =>
  (await store.readContext({ ...key, contextId: of })).events.map(({ name, payload }) => {
    const { text, job, status } = payload as { text?: string; job?: string; status?: string };
    return [name.replace('m4trix:', ''), text ?? job ?? status].filter(Boolean).join(' ');
  });
/** A request that begins a build, on a plane of its own. */
function openBuild(network: AgentNetwork, job: string, contextId: string) {
  const api = network.expose(registerSSEStream({ triggerEvents: [Build] }));
  const work: Array<Promise<unknown>> = [];
  const post = FetchEndpoint.from(api, {
    requestToContextId: () => contextId,
    waitUntil: (it) => void work.push(it),
  }).handler();
  const headers = { 'content-type': 'application/json' };
  const body = JSON.stringify({ job });
  const page = openPage(post, new Request('http://test/', { method: 'POST', headers, body }));
  return { page, work };
}

/** It takes its time to say that a build is over. */
const slowBell = Agent.of('slow-bell')
  .listensTo([ChildRunEnded])
  .emits([Rang])
  .logic(async ({ triggerEvent, emit, signal }) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    if (!signal.aborted) emit(Rang.make({ text: triggerEvent.payload.status }));
  });

const ordered = ['order a', 'child.started', 'ordered a', 'run.completed'];

describe('a detached run whose process is gone', () => {
  /** A process that has begun a build, and maybe other runs `beside` it, and is cut off then. */
  async function goneBuild(
    shared: ReturnType<typeof sharedStore>,
    how: Options['how'] = {},
    beside: Record<string, ReturnType<typeof build>> = {},
  ) {
    const { store, cut } = breakableConnection(shared.store);
    const gone = await open(store, { how: { contextId: 'yard', ...how } });
    const run = await gone.app.start(order('a'), { contextId });
    await soon(run.outcome());
    const { runId } = await gone.buildOf('a');
    for (const [contextId, event] of Object.entries(beside)) {
      await gone.app.start(event, { contextId });
    }
    cut();
    await vi.advanceTimersByTimeAsync(MINUTE);
    return { ...gone, runId };
  }

  it('is told of by who ends it, once', async () => {
    const shared = sharedStore();
    const gone = await goneBuild(shared);
    const other = await open(shared.store);
    const next = await soon(other.app.start(build('b'), { contextId: 'yard' }));
    await eventually(async () => expect(await logOf(shared.store)).toHaveLength(7));
    expect(await logOf(shared.store)).toEqual([
      ...ordered,
      ...['child.ended failed', 'rang failed build', 'run.completed'],
    ]);
    const { events } = await shared.store.readContext(key);
    expect(events[4]).toMatchObject({
      payload: {
        ...{
          runId: gone.runId,
          contextId: 'yard',
          event: 'build',
          agentId: 'clerk',
          detached: true,
        },
        error: { kind: 'abandoned' },
      },
      meta: { causationId: events[1]?.meta.eventId, depth: events[0]?.meta.depth },
    });
    other.doors.open('b');
    expect((await soon(next.outcome())).status).toBe('completed');

    // What the process says that had it does not count, when it is back.
    gone.doors.open('a');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await logOf(shared.store)).toHaveLength(7);
    expect(other.warned).toHaveBeenCalledTimes(1);
  });

  it('is told of for the user it was begun for, of whom the store has the id', async () => {
    const shared = sharedStore();
    const { store, cut } = breakableConnection(shared.store);
    const [ada, seen] = [{ id: 'ada', claims: { role: 'admin' } }, [] as unknown[]];
    const gone = await open(store, { how: { contextId: 'yard' } });
    await soon((await gone.app.start(order('a'), { contextId, principal: ada })).outcome());
    await gone.buildOf('a');
    cut();
    await vi.advanceTimersByTimeAsync(MINUTE);
    const listener = Agent.of('listener')
      .listensTo([ChildRunEnded])
      .logic(async ({ principal }) => void seen.push(principal));
    const other = await open(shared.store, { agents: [listener] });
    const inYard = { contextId: 'yard', principal: ada };
    const next = await soon(other.app.start(build('b'), inYard));
    await eventually(() => expect(seen).toEqual([{ id: 'ada' }]));
    const { events } = await other.app.history(inYard).context();
    expect(events.map(({ meta }) => meta.principalId)).toEqual(events.map(() => 'ada'));
    expect(events.map(({ name }) => name)).toContain('m4trix:run.failed');
    await soon(next.cancel());
  });

  it('is told of, too, when nobody heard that this process has taken it over', async () => {
    const shared = sharedStore();
    await goneBuild(shared);
    let isLost = false;
    const store = connectionTo(shared.store, async (call, goOn) => {
      const answer = await goOn();
      if (call !== 'runs.claim' || isLost) return answer;
      isLost = true;
      throw new Error('the connection broke');
    });
    const other = await open(store);
    const next = await soon(other.app.start(build('b'), { contextId: 'yard' }));
    await eventually(async () => expect(await logOf(shared.store)).toHaveLength(7));
    expect(await logOf(shared.store)).toEqual([
      ...ordered,
      ...['child.ended failed', 'rang failed build', 'run.completed'],
    ]);
    await soon(next.cancel());
  });

  it('is told of in the run that goes on where it was begun', async () => {
    const shared = sharedStore();
    await goneBuild(shared);
    const other = await open(shared.store);
    const run = await other.app.start(say('1'), { contextId });
    await vi.waitFor(() => expect(other.heard).toEqual(['1']));
    const next = await soon(other.app.start(build('b'), { contextId: 'yard' }));
    await eventually(async () => expect(await logOf(shared.store)).toHaveLength(7));
    other.releaseAll();
    await soon(run.outcome());
    expect(await logOf(shared.store)).toEqual([
      ...ordered,
      ...['say 1', 'child.ended failed', 'rang failed build', 'said 1', 'run.completed'],
    ]);
    await soon(next.cancel());
  });

  it('is told of by a request that finds it, before its work is done', async () => {
    const shared = sharedStore();
    await goneBuild(shared);
    const { network, doors } = await open(shared.store, { hasBell: false, agents: [slowBell] });
    doors.open('b');
    const { page, work } = openBuild(network, 'b', 'yard');
    await soon(page.done);
    expect(page.names().at(-1)).toBe('m4trix:run.completed');
    await soon(Promise.all(work));
    expect((await logOf(shared.store)).slice(4)).toEqual([
      ...['child.ended failed', 'rang failed', 'run.completed'],
    ]);
  });

  /**
   * A request that finds another run in its way, and takes over the build with it, and one that is
   * not detached. The store takes the ends of those only `later`, when all else is done.
   */
  async function openBeside(later: number) {
    const shared = sharedStore();
    await goneBuild(shared, {}, { lane: build('c'), field: build('d') });
    const from = Date.now();
    const store = connectionTo(shared.store, async (call, goOn, [of]) => {
      const { contextId } = (of as RunRecord).key ?? {};
      const isEnd = call === 'runs.close' && ['yard', 'field'].includes(contextId);
      if (isEnd && Date.now() < from + later) throw new Error('not now');
      return goOn();
    });
    const process = await open(store, { hasBell: false, agents: [slowBell] });
    const { app, network, doors, warned } = process;
    doors.open('b');
    const { page, work } = openBuild(network, 'b', 'lane');
    await soon(page.done);
    expect(page.names().at(-1)).toBe('m4trix:run.completed');
    expect((await logOf(shared.store)).slice(4)).toEqual([]);
    return { shared, app, network, work, warned };
  }

  it('is told of by a request also when the store takes its end only after that is answered', async () => {
    const { shared, work, warned } = await openBeside(10_000);
    await soon(Promise.all(work));
    expect((await logOf(shared.store)).slice(4)).toEqual([
      ...['child.ended failed', 'rang failed', 'run.completed'],
    ]);
    expect(warned.mock.calls.flat().join()).not.toContain('no agent was told');
  });

  it('is told of by the app when the store takes that even later', async () => {
    const { shared, work, warned } = await openBeside(2 * MINUTE);
    await soon(Promise.all(work));
    expect((await logOf(shared.store)).slice(4)).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect((await logOf(shared.store)).slice(4)).toEqual([
      ...['child.ended failed', 'rang failed', 'run.completed'],
    ]);
    expect(await logOf(shared.store, 'yard')).toEqual(['build a', 'run.failed']);
    expect(await logOf(shared.store, 'field')).toEqual(['build d', 'run.failed']);
    expect(warned.mock.calls.flat().join()).not.toContain('no agent was told');
  });

  it('is told of by the next request when no app is there', async () => {
    const { shared, app, network, work, warned } = await openBeside(2 * MINUTE);
    await soon(Promise.all(work));
    await app.stop();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect((await logOf(shared.store)).slice(4)).toEqual([]);
    expect(await logOf(shared.store, 'yard')).toEqual(['build a', 'run.failed']);
    expect(warned.mock.calls.flat().join()).not.toContain('no agent was told');

    const next = openBuild(network, 'b', 'lane');
    await soon(next.page.done);
    await soon(Promise.all(next.work));
    expect((await logOf(shared.store)).slice(4)).toEqual([
      ...['child.ended failed', 'rang failed', 'run.completed'],
    ]);
  });

  it('is told of once when its own process could say so as well', async () => {
    const shared = sharedStore();
    let runId: string | undefined;
    const conduct: Conduct = (call, goOn) => {
      const isEnd = call === 'runs.close' && runId !== undefined;
      return isEnd || call === 'runs.heartbeat' ? new Promise(() => {}) : goOn();
    };
    const one = await open(connectionTo(shared.store, conduct), { how: { contextId: 'yard' } });
    const run = await one.app.start(order('a'), { contextId });
    await soon(run.outcome());
    runId = (await one.buildOf('a')).runId;
    one.doors.open('a');
    await eventually(async () => expect(await logOf(shared.store)).toContain('rang completed a'));
    const told = await logOf(shared.store);

    await vi.advanceTimersByTimeAsync(MINUTE);
    const other = await open(shared.store);
    const next = await soon(other.app.start(build('b'), { contextId: 'yard' }));
    await vi.advanceTimersByTimeAsync(10_000);
    // It has ended as its own process had said.
    expect(await shared.runs.get({ ...key, contextId: 'yard' }, runId)).toMatchObject({
      open: false,
      result: { status: 'completed' },
    });
    expect(other.warned.mock.calls.flat().join()).not.toContain(`ended run ${runId}`);
    const later = (await logOf(shared.store)).slice(told.length);
    expect(later.filter((event) => event.startsWith('child.ended'))).toEqual([]);
    expect(other.warned.mock.calls.flat().join()).not.toContain('no agent was told');
    await soon(next.cancel());
  });
});

describe.each([
  ['of a store with a record of runs', true],
  ['of a store that only has events', false],
])('a conversation %s that is deleted while a detached run is at work', (_, hasRuns) => {
  const storeOf = () => {
    const { runs, ...eventsOnly } = sharedStore().store;
    return hasRuns ? { ...eventsOnly, ...(runs && { runs }) } : eventsOnly;
  };

  it.each<[string, Options['how'] & {}]>([
    ['its own', {}],
    ['another one', { contextId: 'yard' }],
  ])('does not come back when that ends, in %s', async (_, how) => {
    const store = storeOf();
    const { app, buildOf, doors, warned, failed, expectAllOver } = await open(store, { how });
    const run = await app.start(order('a'), { contextId });
    await soon(run.outcome());
    const job = await buildOf('a');
    await store.deleteContext?.(key);
    doors.open('a');
    await soon(job.outcome());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await logOf(store)).toEqual([]);
    expect(warned).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    await soon(expectAllOver());
  });

  it('does not come back when its report waits there', async () => {
    const store = storeOf();
    const shop = await open(store, { how: { contextId: 'yard' } });
    const { app, buildOf, doors, network, heard, release } = shop;
    await soon((await app.start(order('a'), { contextId })).outcome());
    const job = await buildOf('a');
    // Its answer ends the run, so nothing else goes in before.
    const run = await app.start(say('1'), { contextId, until: Said });
    await vi.waitFor(() => expect(heard).toEqual(['1']));
    doors.open('a');
    await soon(job.outcome());
    await eventually(() => expect(network.getRunPlaces().areSteered()).toBe(true));
    await store.deleteContext?.(key);
    const next = await soon(app.start(say('2'), { contextId }));
    release('1');
    await soon(run.outcome());
    // Who came after it has its turn.
    release('2');
    expect(await soon(next.outcome())).toMatchObject({ status: 'completed' });
    const log = await logOf(store);
    expect(log.slice(-3)).toEqual(['say 2', 'said 2', 'run.completed']);
    if (hasRuns) expect(log).toHaveLength(3);
    expect(log.filter((event) => /child|rang/.test(event))).toEqual([]);
    expect(shop.warned).not.toHaveBeenCalled();
    await soon(shop.expectAllOver());
  });

  it('is not told in a new one of the same name', async () => {
    const store = storeOf();
    const shop = await open(store, { how: { contextId: 'yard' } });
    const { app, buildOf, doors, heard, release } = shop;
    await soon((await app.start(order('a'), { contextId })).outcome());
    const job = await buildOf('a');
    await store.deleteContext?.(key);
    const run = await soon(app.start(say('1'), { contextId }));
    await vi.waitFor(() => expect(heard).toEqual(['1']));
    doors.open('a');
    await soon(job.outcome());
    await vi.advanceTimersByTimeAsync(10_000);
    release('1');
    expect(await soon(run.outcome())).toMatchObject({ status: 'completed' });
    expect(await logOf(store)).toEqual(['say 1', 'said 1', 'run.completed']);
    expect(shop.warned).not.toHaveBeenCalled();
    await soon(shop.expectAllOver());
  });
});
