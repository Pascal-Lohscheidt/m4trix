import { Effect, Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, onTestFinished, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { ConfiguredChannel } from './channel.js';
import type { EventPlane } from './event-plane.js';
import type { ConversationBusyError } from './run-errors.js';
import { RunLifecycleEvent, type RunOutcome } from './run-lifecycle.js';
import type { RunningNetwork } from './running-network.js';
import { collect, createTalk, names, Say, say } from './when-busy.spec-helper.js';

const contextId = 'c';
const apps: RunningNetwork[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

const open = async (options?: Parameters<typeof createTalk>[0]) => {
  const talk = createTalk(options);
  const app = await talk.network.start();
  apps.push(app);
  const main = talk.network.getMainChannel() as ConfiguredChannel;
  /** Publishes the first event of a run on the low-level plane. */
  const publish = (runId: string, text = runId) =>
    Effect.runPromise(app.plane.publish(main.name, { ...say(text), meta: { runId, contextId } }));
  return { ...talk, app, main, publish };
};
type Opened = Awaited<ReturnType<typeof open>>;

const outcomeOf = ({ app }: Opened, runId: string): Promise<RunOutcome> =>
  Effect.runPromise(app.plane.awaitRunEnd(runId));

describe('an event published from outside that begins a run', () => {
  test('waits for its place, and its publish with it', async () => {
    const talk = await open();
    expect(await talk.publish('1')).toBe(true);
    let isPublished = false;
    const publishing = talk.publish('2').then((isTaken) => {
      isPublished = true;
      return isTaken;
    });
    await vi.waitFor(async () => {
      expect(await talk.network.getRunPlaces().inspect()).toEqual({ open: 1, inLine: 1 });
    });
    expect(isPublished).toBe(false);
    talk.releaseAll();
    expect(await publishing).toBe(true);
    await outcomeOf(talk, '2');
    expect(talk.heard).toEqual(['1', '2']);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });

  test('who gives up on one for a run that still waits has published nothing', async () => {
    const talk = await open();
    await talk.publish('1');
    const second = await talk.app.start(say('2'), { contextId, runId: '2' });
    const late = { ...say('late'), meta: { runId: '2', contextId } };
    const publishing = Effect.runPromise(
      Effect.timeout(talk.app.plane.publish(talk.main.name, late), 1),
    );
    await expect(publishing).rejects.toMatchObject({ _tag: 'TimeoutError' });
    talk.releaseAll();
    expect(await second.outcome()).toMatchObject({ status: 'completed' });
    expect(talk.heard).toEqual(['1', '2']);
  });

  test("fails with ConversationBusyError when the network says 'reject'", async () => {
    const talk = await open({ setup: { whenBusy: 'reject' } });
    expect(await talk.publish('1')).toBe(true);
    const refused = { _tag: 'ConversationBusyError', contextId, runId: '1' };
    await expect(talk.publish('2')).rejects.toMatchObject(refused);
    const toChannels = talk.app.plane.publishToChannels([talk.main], {
      ...say('3'),
      meta: { runId: '3', contextId },
    });
    expect(await Effect.runPromise(Effect.flip(toChannels))).toMatchObject(refused);
    const asked = talk.app.plane.publishAndAwait(
      [talk.main],
      { ...say('4'), meta: { runId: '4', contextId } },
      () => true,
    );
    expect(await Effect.runPromise(Effect.flip(asked))).toMatchObject(refused);
    talk.releaseAll();
    await outcomeOf(talk, '1');
    expect(talk.heard).toEqual(['1']);
    await talk.expectNothingLeft();
    // The error is one of those a caller has to reckon with.
    type PublishError = Effect.Error<ReturnType<EventPlane['publish']>>;
    expectTypeOf<ConversationBusyError>().toExtend<PublishError>();
  });

  test('is not taken when the run was cancelled before it began', async () => {
    const talk = await open();
    await talk.publish('1');
    const publishing = talk.publish('2');
    await vi.waitFor(() => expect(talk.network.getRunRegistry().has('2')).toBe(true));
    expect(await talk.app.cancel('2')).toBe(true);
    expect(await publishing).toBe(false);
    talk.releaseAll();
    await outcomeOf(talk, '1');
    expect(talk.runsStored()).toEqual(['1']);
  });

  test('of a run that waits, waits for that as well', async () => {
    const talk = await open();
    await talk.publish('1');
    const publishing = [talk.publish('2'), talk.publish('2', 'more')];
    talk.releaseAll();
    expect(await Promise.all(publishing)).toEqual([true, true]);
    await outcomeOf(talk, '2');
    expect(talk.heard).toEqual(['1', '2', 'more']);
  });
});

describe('when the store fails', () => {
  const down = new Error('down');

  test('at the start of a run: it fails, and the next one has its turn', async () => {
    const talk = await open({
      beforeAppend: ({ name, payload }) => {
        const { text } = payload as { text?: string };
        if (name === 'say' && text === '2') throw down;
      },
    });
    const runs = await Promise.all(
      ['1', '2', '3'].map((text) => talk.app.start(say(text), { contextId })),
    );
    talk.releaseAll();
    const outcomes = await Promise.all(runs.map((run) => run.outcome()));
    expect(outcomes.map(({ status }) => status)).toEqual(['completed', 'failed', 'completed']);
    expect(outcomes[1]).toMatchObject({ payload: { error: { kind: 'store-error' } } });
    expect(talk.heard).toEqual(['1', '3']);
    expect(talk.runsStored()).toEqual([runs[0]?.runId, runs[2]?.runId]);
    // It failed, so its tracer is told; also that it began.
    expect(talk.traced.begun).toEqual(expect.arrayContaining(runs.map(({ runId }) => runId)));
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });

  test('at the end of a run: the place is free all the same', async () => {
    const talk = await open({
      beforeAppend: ({ name }) => {
        if (name === RunLifecycleEvent.completed && talk.heard.length === 1) throw down;
      },
    });
    const first = await talk.app.start(say('1'), { contextId });
    const second = await talk.app.start(say('2'), { contextId });
    talk.releaseAll();
    expect(await first.outcome()).toMatchObject({ status: 'completed' });
    expect(await second.outcome()).toMatchObject({ status: 'completed' });
    expect(names(talk.stored)).toEqual(['say', 'said', 'say', 'said', 'm4trix:run.completed']);
    await talk.expectNothingLeft();
  });

  test('at the end of a run, and its place cannot be given back either: that is logged', async () => {
    const error = vi.fn();
    const talk = createTalk({
      setup: { logger: { warn: () => {}, error } },
      beforeAppend: ({ name }) => {
        if (name === RunLifecycleEvent.completed) throw down;
      },
    });
    const places = talk.network.getRunPlaces();
    const stuck = new Error('the ledger is down');
    vi.spyOn(talk.network, 'getRunPlaces').mockReturnValue({
      ...places,
      claim: (request) => ({
        ...places.claim(request),
        abandon: () => Promise.reject(stuck),
      }),
    });
    const app = await talk.network.start();
    apps.push(app);
    const run = await app.start(say('1'), { contextId, runId: 'r1' });
    talk.releaseAll();
    expect(await run.outcome()).toMatchObject({ status: 'completed' });
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    expect(error.mock.calls).toEqual([
      ['[m4trix] could not store m4trix:run.completed of run r1:', down],
      ['[m4trix] could not close a run:', stuck],
    ]);
  });

  test('at what the runtime says in the middle of a run: that is logged, and the run goes on', async () => {
    const error = vi.fn();
    const failing = Agent.of('failing')
      .listensTo([Say])
      .emits([])
      .logic(async () => {
        throw new Error('no idea');
      });
    const talk = await open({
      agents: [failing],
      setup: { onAgentError: 'continue', logger: { warn: () => {}, error } },
      beforeAppend: ({ name }) => {
        if (name === RunLifecycleEvent.agentError) throw down;
      },
    });
    const run = await talk.app.start(say('1'), { contextId, runId: 'r1' });
    const events = collect(run.events());
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        '[m4trix] could not store m4trix:agent.error of run r1:',
        down,
      ),
    );
    talk.releaseAll();
    expect(names(await events)).toEqual([
      'say',
      RunLifecycleEvent.agentError,
      'said',
      RunLifecycleEvent.completed,
    ]);
    expect(names(talk.stored)).toEqual(['say', 'said', RunLifecycleEvent.completed]);
  });

  test('a run interrupted before its start is tried again does not begin after who came later', async () => {
    // The store is asked again when the test says so.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    let failures = 0;
    let hasFailed = (): void => {};
    const failed = new Promise<void>((resolve) => {
      hasFailed = resolve;
    });
    const talk = await open({
      beforeAppend: ({ meta }) => {
        if (meta.runId !== 'r1' || failures > 0) return;
        failures += 1;
        setImmediate(hasFailed);
        throw down;
      },
    });
    const starting = talk.app.start(say('1'), { contextId, runId: 'r1' });
    await failed;
    const second = await talk.app.start(say('2'), {
      contextId,
      runId: 'r2',
      whenBusy: 'interrupt',
    });
    talk.releaseAll();
    expect(await second.outcome()).toMatchObject({ status: 'completed' });
    await collect(second.events());
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();

    expect(await (await starting).outcome()).toMatchObject({
      status: 'cancelled',
      payload: { reason: 'interrupted' },
    });
    await talk.expectNothingLeft();
    expect(talk.runsStored()).toEqual(['r2']);
    expect(talk.heard).toEqual(['2']);
    // As it never began, nobody is told that it did.
    expect(talk.traced).toEqual({ begun: ['r2'], ended: ['r2'] });
    const ends = talk.metrics.filter(({ name }) => name === 'm4trix.run.duration_ms');
    expect(ends).toHaveLength(1);
  });

  test('a run cancelled while its start is on its way to the store ends there', async () => {
    let store: (() => void) | undefined;
    const talk = await open({
      beforeAppend: ({ name }) =>
        name === 'say' && talk.stored.length === 0
          ? new Promise((resolve) => {
              store = resolve;
            })
          : undefined,
    });
    const starting = talk.app.start(say('1'), { contextId, runId: 'r1' });
    await vi.waitFor(() => expect(store).toBeDefined());
    const cancelling = talk.app.cancel('r1');
    const next = talk.app.start(say('2'), { contextId });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(talk.stored).toEqual([]);
    store?.();
    const first = await starting;
    expect(await cancelling).toBe(true);
    talk.releaseAll();
    await (await next).outcome();
    // It had its place, so its end is stored, before the next one begins.
    expect(names(talk.stored)).toEqual([
      ...['say', 'm4trix:run.cancelled'],
      ...['say', 'said', 'm4trix:run.completed'],
    ]);
    expect(names(await collect(first.events()))).toEqual(['say', 'm4trix:run.cancelled']);
    expect(talk.heard).toEqual(['2']);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });
});

describe('a run that starts with a transient event', () => {
  const Ping = AgentNetworkEvent.of('ping', S.Struct({ n: S.Number }), { transient: true });
  const Pong = AgentNetworkEvent.of('pong', S.Struct({ n: S.Number }));

  test('takes its turn like any other, and its start event is not stored', async () => {
    const pinger = Agent.of('pinger')
      .listensTo([Ping])
      .emits([Pong])
      .logic(async ({ triggerEvent, emit }) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        emit(Pong.make({ n: triggerEvent.payload.n }));
      });
    const talk = await open({ agents: [pinger] });
    const runs = await Promise.all(
      [1, 2, 3].map((n) => talk.app.start(Ping.make({ n }), { contextId })),
    );
    const events = runs.map((run) => collect(run.events()));
    for (const run of runs) expect(await run.outcome()).toMatchObject({ status: 'completed' });
    expect(talk.stored.map(({ name, payload }) => [name, (payload as { n?: number }).n])).toEqual([
      ...[1, 2, 3].flatMap((n) => [
        ['pong', n],
        ['m4trix:run.completed', undefined],
      ]),
    ]);
    expect(names((await events[2]) ?? [])).toEqual([
      'm4trix:run.queued',
      'm4trix:run.queued',
      'ping',
      'pong',
      'm4trix:run.completed',
    ]);
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });
});

describe('over all planes of the network', () => {
  test('two apps of one network share the conversations of its store', async () => {
    const talk = await open();
    const other = await talk.network.start();
    apps.push(other);
    const first = await talk.app.start(say('1'), { contextId });
    const second = await other.start(say('2'), { contextId });
    const third = await talk.app.start(say('3'), { contextId });
    await expect(other.start(say('4'), { contextId, whenBusy: 'reject' })).rejects.toMatchObject({
      runId: first.runId,
    });
    talk.releaseAll();
    await second.outcome();
    await third.outcome();
    expect(talk.heard).toEqual(['1', '2', '3']);
    talk.expectOneAtATime();
    const last = await talk.app.start(say('5'), { contextId });
    const cut = await other.start(say('6'), { contextId, whenBusy: 'interrupt' });
    await cut.outcome();
    expect(await last.outcome()).toMatchObject({ status: expect.stringMatching(/ed$/) });
    await talk.expectNothingLeft();
  });

  test.each([
    'queue',
    'interrupt',
  ] as const)('an id that a run of another app has had is refused at once, and nobody is cancelled (%s)', async (whenBusy) => {
    const talk = await open();
    const other = await talk.network.start();
    apps.push(other);
    talk.release('1');
    const here = await other.start(say('1'), { contextId, runId: 'here' });
    const elsewhere = await other.start(say('1'), { contextId: 'd', runId: 'elsewhere' });
    await Promise.all([here.outcome(), elsewhere.outcome()]);
    const busy = await talk.app.start(say('2'), { contextId });
    const waits = await talk.app.start(say('3'), { contextId });
    for (const runId of ['here', 'elsewhere']) {
      await expect(talk.app.start(say('4'), { contextId, runId, whenBusy })).rejects.toMatchObject({
        _tag: 'RunIdInUseError',
        runId,
      });
    }
    talk.releaseAll();
    expect(await busy.outcome()).toMatchObject({ status: 'completed' });
    expect(await waits.outcome()).toMatchObject({ status: 'completed' });
    await talk.expectNothingLeft();
    expect(talk.heard).toEqual(['1', '1', '2', '3']);
  });

  test('a run that waits for one of an app that stops goes on when that is over', async () => {
    const talk = await open();
    const other = await talk.network.start();
    apps.push(other);
    const first = await other.start(say('1'), { contextId });
    const second = await talk.app.start(say('2'), { contextId });
    await other.stop();
    expect(await first.outcome()).toMatchObject({ payload: { reason: 'shutdown' } });
    talk.releaseAll();
    expect(await second.outcome()).toMatchObject({ status: 'completed' });
    await talk.expectNothingLeft();
    talk.expectOneAtATime();
  });
});
