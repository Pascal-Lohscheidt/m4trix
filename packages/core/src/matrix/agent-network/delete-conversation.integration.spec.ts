import { Schema as S } from 'effect';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { ConversationScope } from './conversation-events.js';
import { createWorkshop, order } from './detached-runs.spec-helper.js';
import { eventually } from './fake-clock.spec-helper.js';
import {
  key,
  listen,
  MINUTE,
  sharedStore,
  soon,
  stopAfterwards,
  useFakeProcesses,
} from './processes.spec-helper.js';
import type { RunHandle } from './run-options.js';
import type { RunningNetwork } from './running-network.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { connectionTo } from './stores/connection.spec-helper.js';
import { Said, say } from './when-busy.spec-helper.js';

/** `app.deleteConversation`: whatever goes on in a conversation, nothing of it comes back. */

useFakeProcesses();

const Clear = AgentNetworkEvent.of('clear', S.Struct({}));

type Options = NonNullable<Parameters<typeof createWorkshop>[0]>;

async function open(store: AgentNetworkStore, { setup, ...options }: Options = {}) {
  const shop = await createWorkshop({ ...options, setup: { store, name: 'support', ...setup } });
  stopAfterwards(shop.app);
  return shop;
}
type Shop = Awaited<ReturnType<typeof open>>;

const { contextId } = key;
const eventsIn = async (store: AgentNetworkStore, of = key): Promise<string[]> =>
  (await store.readContext(of)).events.map(({ name }) => name.replace('m4trix:', ''));
const DELETED = { status: 'cancelled', payload: { reason: 'deleted' } };
const outcomeOf = (run: RunHandle) => soon(run.outcome());

/** Lets everything go on that may, and looks at what is there then. */
async function expectNothingComesBack(store: AgentNetworkStore, ...shops: readonly Shop[]) {
  for (const { doors, releaseAll } of shops) {
    doors.open('a');
    releaseAll();
  }
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(await eventsIn(store)).toEqual([]);
  for (const { warned, failed, expectAllOver } of shops) {
    expect(warned).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    await soon(expectAllOver());
  }
}

/** A build that has begun in the background, once the turn that has begun it is over. */
async function begunBuild({ app, buildOf }: Shop) {
  const run = await app.start(order('a'), { contextId });
  await outcomeOf(run);
  return buildOf('a');
}

describe.each([
  ['that several processes share', () => sharedStore().store],
  ['in memory', () => sharedStore({ durable: false }).store],
  [
    'without a record of runs',
    () => {
      const { runs: _, ...eventsOnly } = sharedStore().store;
      return eventsOnly;
    },
  ],
])('a conversation that is deleted, with a store %s', (_, storeOf) => {
  it('has nothing left of a turn at work, nor of the message that waits for it', async () => {
    const store = storeOf();
    const shop = await open(store);
    const { app, heard } = shop;
    const turn = await app.start(say('1'), { contextId });
    const next = await app.start(say('2'), { contextId });
    await vi.waitFor(() => expect(heard).toEqual(['1']));
    const followed = [turn, next].map((run) => listen(run.events()));

    await soon(app.deleteConversation({ contextId }));
    expect(await eventsIn(store)).toEqual([]);
    expect([await outcomeOf(turn), await outcomeOf(next)]).toMatchObject([DELETED, DELETED]);
    await soon(Promise.all(followed.map(({ done }) => done)));
    expect(followed.map((it) => it.names().pop())).toEqual(Array(2).fill('m4trix:run.cancelled'));
    await expectNothingComesBack(store, shop);
    expect(heard).toEqual(['1']);
  });

  it.each([
    ['queue'],
    ['steer'],
    ['interrupt'],
  ] as const)('has nothing left of a message that waits with whenBusy: %s', async (whenBusy) => {
    const store = storeOf();
    const shop = await open(store);
    const { app, heard } = shop;
    const turn = await app.start(say('1'), { contextId });
    await vi.waitFor(() => expect(heard).toEqual(['1']));
    const started = app.start(say('2'), { contextId, whenBusy });
    await vi.advanceTimersByTimeAsync(0);
    await soon(app.deleteConversation({ contextId }));
    await outcomeOf(turn);
    expect(await outcomeOf(await started)).toMatchObject({ status: 'cancelled' });
    await expectNothingComesBack(store, shop);
  });

  it('has nothing left of a task at work, which nobody is told of', async () => {
    const store = storeOf();
    const shop = await open(store);
    const task = await begunBuild(shop);
    await soon(shop.app.deleteConversation({ contextId }));
    expect(await outcomeOf(task)).toMatchObject(DELETED);
    expect(await eventsIn(store, { ...key, contextId: task.contextId })).toEqual([]);
    await expectNothingComesBack(store, shop);
  });

  it('has nothing left of a report that waits', async () => {
    const store = storeOf();
    const shop = await open(store, { how: { contextId: 'yard' } });
    const { app, doors, heard, network } = shop;
    const task = await begunBuild(shop);
    // Its answer ends the run, so nothing else goes in before.
    await app.start(say('1'), { contextId, until: Said });
    await vi.waitFor(() => expect(heard).toEqual(['1']));
    doors.open('a');
    expect((await outcomeOf(task)).status).toBe('completed');
    await eventually(() => expect(network.getRunPlaces().areSteered()).toBe(true));

    await soon(app.deleteConversation({ contextId }));
    await expectNothingComesBack(store, shop);
    // What the task has done is in a conversation of its own.
    expect(await eventsIn(store, { ...key, contextId: 'yard' })).toHaveLength(3);
  });

  it('leaves the runs of other conversations and other users alone', async () => {
    const store = storeOf();
    const { app, heard, releaseAll } = await open(store);
    const principal = { id: 'ada' };
    const others = [
      await app.start(say('ada'), { contextId, principal }),
      await app.start(say('next'), { contextId: `${contextId}-2` }),
    ];
    const own = await app.start(say('own'), { contextId });
    await vi.waitFor(() => expect(heard).toHaveLength(3));
    await soon(app.deleteConversation({ contextId }));
    releaseAll();
    expect(await outcomeOf(own)).toMatchObject(DELETED);
    for (const run of others) expect((await outcomeOf(run)).status).toBe('completed');

    await soon(app.deleteConversation({ contextId, principal }));
    expect((await app.history({ contextId, principal }).context()).events).toEqual([]);
    expect(await eventsIn(store, { ...key, contextId: `${contextId}-2` })).toHaveLength(3);
  });

  it('can begin anew at once', async () => {
    const store = storeOf();
    const { app, heard, release } = await open(store);
    await app.start(say('1'), { contextId });
    await vi.waitFor(() => expect(heard).toEqual(['1']));
    await soon(app.deleteConversation({ contextId }));
    release('2');
    const run = await app.start(say('2'), { contextId });
    expect((await outcomeOf(run)).status).toBe('completed');
    expect(await eventsIn(store)).toEqual(['say', 'said', 'run.completed']);
  });
});

describe('a conversation that is deleted in one process', () => {
  it('has nothing left of a turn in another one', async () => {
    const { store } = sharedStore();
    const [here, there] = [await open(store), await open(store)];
    const turn = await there.app.start(say('1'), { contextId });
    const next = await here.app.start(say('2'), { contextId });
    await vi.waitFor(() => expect(there.heard).toEqual(['1']));
    await soon(here.app.deleteConversation({ contextId }));
    expect(await outcomeOf(next)).toMatchObject(DELETED);
    there.releaseAll();
    expect(await outcomeOf(turn)).toMatchObject(DELETED);
    await expectNothingComesBack(store, here, there);
    expect(here.heard).toEqual([]);
  });

  it('has nothing left of a task in another one', async () => {
    const { store } = sharedStore();
    const [here, there] = [await open(store), await open(store)];
    const task = await begunBuild(there);
    await soon(here.app.deleteConversation({ contextId }));
    there.doors.open('a');
    expect(await outcomeOf(task)).toMatchObject(DELETED);
    await expectNothingComesBack(store, here, there);
  });

  it('has nothing left of a report that waits in another one', async () => {
    const { store } = sharedStore();
    const [here, there] = [await open(store), await open(store, { how: { contextId: 'yard' } })];
    const task = await begunBuild(there);
    await there.app.start(say('1'), { contextId, until: Said });
    await vi.waitFor(() => expect(there.heard).toEqual(['1']));
    there.doors.open('a');
    await outcomeOf(task);
    await eventually(() => expect(there.network.getRunPlaces().areSteered()).toBe(true));
    await soon(here.app.deleteConversation({ contextId }));
    await expectNothingComesBack(store, here, there);
  });
});

describe('app.deleteConversation', () => {
  it('says which conversation, and nothing else', () => {
    expectTypeOf<RunningNetwork['deleteConversation']>().toEqualTypeOf<
      (scope: ConversationScope) => Promise<void>
    >();
  });

  it('stops nothing when the store cannot delete', async () => {
    const { deleteContext: _, ...store } = sharedStore().store;
    const { app, heard, release } = await open(store);
    const run = await app.start(say('1'), { contextId });
    await vi.waitFor(() => expect(heard).toEqual(['1']));
    await expect(app.deleteConversation({ contextId })).rejects.toThrow(
      'app.deleteConversation: the store cannot delete, it has no deleteContext',
    );
    release('1');
    expect((await outcomeOf(run)).status).toBe('completed');
  });

  it('rejects when the store fails, and can be called again', async () => {
    let isDown = true;
    const store = connectionTo(sharedStore().store, async (call, goOn) => {
      if (call === 'deleteContext' && isDown) throw new Error('the connection broke');
      return goOn();
    });
    const { app, release } = await open(store);
    release('1');
    await outcomeOf(await app.start(say('1'), { contextId }));
    await expect(app.deleteConversation({ contextId })).rejects.toThrow('the connection broke');
    isDown = false;
    await app.deleteConversation({ contextId });
    expect(await eventsIn(store)).toEqual([]);
  });

  it('refuses what is no conversation, or no principal', async () => {
    const { app } = await open(sharedStore().store);
    await expect(app.deleteConversation({ contextId: '' })).rejects.toThrow(
      'app.deleteConversation: contextId must be a non-empty string',
    );
    const principal = { id: '' };
    await expect(app.deleteConversation({ contextId, principal })).rejects.toThrow(
      'app.deleteConversation',
    );
  });

  it('can be called in the conversation itself', async () => {
    const { store } = sharedStore();
    let isDeleted = false;
    const cleaner = Agent.of('cleaner')
      .listensTo([Clear])
      .logic(async () => {
        await shop.app.deleteConversation({ contextId });
        isDeleted = true;
      });
    const shop: Shop = await open(store, { agents: [cleaner] });
    const run = await shop.app.start(Clear.make({}), { contextId });
    expect(await outcomeOf(run)).toMatchObject(DELETED);
    await eventually(() => expect(isDeleted).toBe(true));
    await expectNothingComesBack(store, shop);
  });
});
