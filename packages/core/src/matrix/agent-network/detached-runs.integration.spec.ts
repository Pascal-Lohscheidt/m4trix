import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import { Agent } from '../agent.js';
import { ContextFold } from '../context/context-fold.js';
import { Tool } from '../tool.js';
import { type NetworkRunStart, noopNetworkTracer } from '../tracing/network-tracer.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import { childContextPrefix, toolCallOfContext } from './child-context.js';
import { ChildRunEnded } from './child-run-ended.js';
import {
  Build,
  Built,
  build,
  createDoors,
  createWorkshop,
  Order,
  Ordered,
  order,
  Rang,
} from './detached-runs.spec-helper.js';
import type { Envelope } from './envelope.js';
import { storeKeyOf } from './history.js';
import { ConversationBusyError, RunIdInUseError } from './run-errors.js';
import { AgentAbortedError, type ChildEndedPayload, RunLifecycleEvent } from './run-lifecycle.js';
import type { ChildRunOptions, ChildRunUntilOptions, RunHandle } from './run-options.js';
import { collect, names, Said, Say, say } from './when-busy.spec-helper.js';

const contextId = 'c';
const settled = { status: 'completed', payload: { reason: 'settled' } };
const cancelled = (reason: string) => ({ status: 'cancelled', payload: { reason } });

type Workshop = Awaited<ReturnType<typeof createWorkshop>>;
const shops: Workshop[] = [];
const open = async (options?: Parameters<typeof createWorkshop>[0]): Promise<Workshop> => {
  const shop = await createWorkshop(options);
  shops.push(shop);
  return shop;
};

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  for (const shop of shops.splice(0)) {
    await shop.app.stop();
    await shop.expectAllOver();
  }
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** The first event of that name in the store. */
const find = ({ stored }: Workshop, name: string): Envelope => {
  const event = stored.find((event) => event.name === name);
  if (!event) throw new Error(`Nobody has stored ${name}`);
  return event;
};
const payloadOf = (event: Envelope) => event.payload as ChildEndedPayload;

describe('a detached run', () => {
  test('goes on when the run is over that it was begun in, and its end begins the next one', async () => {
    const shop = await open();
    const { app, doors, log, traced } = shop;
    const run = await app.start(order('a'), { contextId });
    // It waits for nothing of the build.
    expect(await run.outcome()).toMatchObject(settled);
    const build = await shop.buildOf('a');
    expect(build.runId).not.toBe(run.runId);
    await doors.reach('a');
    expect(log()).toEqual(['order a', 'child.started', 'ordered a', 'run.completed']);

    doors.open('a');
    expect(await build.outcome()).toMatchObject({ status: 'completed' });
    await vi.waitFor(() =>
      expect(log().slice(4)).toEqual(['child.ended', 'rang completed a', 'run.completed']),
    );

    const begun = {
      runId: build.runId,
      contextId: build.contextId,
      event: 'build',
      agentId: 'clerk',
      detached: true,
    };
    const started = find(shop, RunLifecycleEvent.childStarted);
    expect(started.payload).toEqual(begun);
    expect(started.meta).toMatchObject({ runId: run.runId, contextId });
    const ended = find(shop, RunLifecycleEvent.childEnded);
    const answer = find(shop, 'built');
    expect(ended.payload).toEqual({
      ...begun,
      status: 'completed',
      result: { name: 'built', meta: { eventId: answer.meta.eventId } },
    });
    // The first event of a run of its own, which knows what it is about.
    expect(ended.meta).toMatchObject({ contextId, causationId: started.meta.eventId, depth: 0 });
    expect(ended.meta.agentId).toBeUndefined();
    const third = ended.meta.runId;
    expect([run.runId, build.runId]).not.toContain(third);
    expect(traced.begun).toEqual([run.runId, build.runId, third]);
    await vi.waitFor(() => expect(traced.ended).toEqual([run.runId, build.runId, third]));
    expect(shop.failed).not.toHaveBeenCalled();
    expect(shop.warned).not.toHaveBeenCalled();
  });

  test('is a run of its own, in a conversation that belongs to that one', async () => {
    const shop = await open();
    const { app, doors, inConversation } = shop;
    doors.open('a');
    await app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    await vi.waitFor(() => expect(find(shop, 'rang')).toBeDefined());

    expect(build.contextId.startsWith(childContextPrefix(contextId))).toBe(true);
    const own = inConversation(build.contextId);
    expect(names(own)).toEqual(['build', 'built', 'm4trix:run.completed']);
    // It is no part of another run: its usage is not in that of one, and it is not cancelled with it.
    expect(own.map(({ meta }) => meta.parentRunId)).toEqual([undefined, undefined, undefined]);
    // Of what began it, its first event knows as much as that of any run begun in another one.
    expect(own[0]?.meta).toMatchObject({
      agentId: 'clerk',
      causationId: find(shop, 'order').meta.eventId,
      depth: 1,
    });
    // Its handle has it all, and so has the history of the app.
    expect(names(await collect(build.events()))).toEqual(names(own));
    const { events } = await app.history(build).context();
    expect(names(events)).toEqual(names(own));
    // It is deleted with the conversation that it belongs to.
    await shop.store.deleteContext?.(storeKeyOf({ contextId }));
    expect((await app.history(build).context()).events).toEqual([]);
  });

  test('its report goes to the run that goes on in the conversation, where an agent has time', async () => {
    const shop = await open();
    const { app, doors, log } = shop;
    await app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    await vi.waitFor(() => expect(log()).toContain('run.completed'));
    const talk = await app.start(say('hi'), { contextId });
    await vi.waitFor(() => expect(shop.atWork).toContain('hi'));

    doors.open('a');
    await vi.waitFor(() => expect(log()).toContain('rang completed a'));
    expect(shop.atWork).toContain('hi');
    shop.release('hi');
    expect(await talk.outcome()).toMatchObject(settled);
    expect(log().slice(4)).toEqual([
      'say hi',
      'child.ended',
      'rang completed a',
      'said hi',
      'run.completed',
    ]);
    const ended = find(shop, RunLifecycleEvent.childEnded);
    expect(ended.meta.runId).toBe(talk.runId);
    expect(payloadOf(ended).runId).toBe(build.runId);
    expect(shop.traced.begun).toHaveLength(3);
  });

  test('also when that is the one it was begun in, and tells it once', async () => {
    const shop = await open({ endsOn: [Said] });
    const { app, doors, log } = shop;
    doors.open('a');
    const run = await app.start(order('a'), { contextId });
    await vi.waitFor(() => expect(log()).toContain('rang completed a'));
    expect(find(shop, RunLifecycleEvent.childEnded).meta.runId).toBe(run.runId);
    expect(log().filter((name) => name === 'child.ended')).toHaveLength(1);
    await run.cancel();
  });

  test.each([
    'endsOn',
    'until',
  ])('it waits while the answer to somebody else is on its way that ends the run (%s)', async (how) => {
    const isInNetwork = how === 'endsOn';
    const shop = await open(isInNetwork ? { endsOn: [Ordered, Said, Rang] } : {});
    const { app, doors, log } = shop;
    await app.start(order('a'), { contextId });
    await shop.buildOf('a');
    await vi.waitFor(() => expect(log()).toContain('run.completed'));
    const until = isInNetwork ? undefined : [Said, Rang];
    const talk = await app.start(say('hi'), { contextId, until });
    await vi.waitFor(() => expect(shop.atWork).toContain('hi'));

    doors.open('a');
    const key = storeKeyOf({ contextId });
    await vi.waitFor(() => expect(shop.network.getRunPlaces().waitingIn(key)).toHaveLength(1));
    expect(log()).not.toContain('child.ended');
    shop.release('hi');
    expect(await talk.outcome()).toMatchObject({ payload: { event: 'said' } });
    // It was the bell that had nothing to do, whose words would have ended the run.
    await vi.waitFor(() =>
      expect(log().slice(4)).toEqual([
        ...['say hi', 'said hi', 'run.completed'],
        ...['child.ended', 'rang completed a', 'run.completed'],
      ]),
    );
  });

  test('an agent at work gets it when it is done, or takes it', async () => {
    const doors = createDoors();
    const heard: string[] = [];
    const nameOf = (event: { readonly name: string; readonly payload: unknown }): string => {
      if (event.name !== ChildRunEnded.name) return event.name;
      const { result } = event.payload as ChildEndedPayload;
      return `built ${(result?.payload as { job: string }).job}`;
    };
    const host = (takes: boolean) =>
      Agent.of('host')
        .listensTo([Order, Say, ChildRunEnded])
        .emits([Build])
        .logic(async ({ triggerEvent, start, inbox, signal }) => {
          heard.push(nameOf(triggerEvent));
          if (triggerEvent.name === 'order') {
            await start(build(triggerEvent.payload.job), { until: Built, detached: true });
          }
          if (triggerEvent.name !== 'say') return;
          await doors.pass(triggerEvent.payload.text, signal);
          if (!takes) return;
          const taken = inbox.take([ChildRunEnded]);
          for (const { payload } of taken)
            expectTypeOf(payload.detached).toEqualTypeOf<true | undefined>();
          heard.push(`took ${taken.map(nameOf)}`);
        });
    for (const takes of [false, true]) {
      heard.length = 0;
      const shop = await open({ hasSpeaker: false, hasBell: false, agents: [host(takes)] });
      const { app, network } = shop;
      const text = `takes ${takes}`;
      // The clerk gets the order as well: there are two builds, of which only one is begun by it.
      await app.start(order(text), { contextId });
      await vi.waitFor(() => expect(shop.log()).toContain('run.completed'));
      const talk = await app.start(say(text), { contextId });
      await doors.reach(text);
      shop.doors.open(text);
      const waiting = () => network.getRunPlaces().waitingIn(storeKeyOf({ contextId }));
      await vi.waitFor(() => expect(waiting()).toHaveLength(2));
      // Nobody has them yet, so they are not in the conversation.
      expect(shop.log()).not.toContain('child.ended');
      doors.open(text);
      expect(await talk.outcome()).toMatchObject(settled);
      const built = `built ${text}`;
      expect(heard).toEqual(
        takes ? ['order', 'say', `took ${built},${built}`] : ['order', 'say', built, built],
      );
      expect(shop.log().filter((name) => name === 'child.ended')).toHaveLength(2);
    }
  });

  test('nobody listens to its end: nothing is stored, and a failure is logged', async () => {
    const shop = await open({ hasBell: false });
    const { app, doors, log, failed } = shop;
    await app.start(order('good'), { contextId });
    await app.start(order('bad'), { contextId });
    doors.open('good');
    doors.open('bad');
    const { runId } = await shop.buildOf('bad');
    await vi.waitFor(() => expect(failed).toHaveBeenCalled());
    await shop.expectNothingLeft();
    expect(log()).not.toContain('child.ended');
    expect(shop.traced.begun).toHaveLength(4);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0]?.[0]).toBe(
      `[m4trix] run ${runId} failed (agent-error) in agent "builder", and nobody has asked for its outcome:`,
    );
  });

  test('nor is it logged when somebody has asked, or an agent is told', async () => {
    const asks = Agent.of('asks')
      .listensTo([Say])
      .emits([Build, Said])
      .logic(async ({ start, emit }) => {
        const build = await start(Build.make({ job: 'bad' }), { detached: true });
        emit(Said.make({ text: (await build.outcome()).status }));
      });
    const alone = await open({ hasSpeaker: false, hasBell: false, agents: [asks] });
    alone.doors.open('bad');
    await alone.app.start(say('hi'), { contextId });
    await vi.waitFor(() => expect(alone.log()).toContain('said failed'));

    const shop = await open();
    shop.doors.open('bad');
    await shop.app.start(order('bad'), { contextId });
    await vi.waitFor(() => expect(shop.log()).toContain('rang failed build'));
    expect(payloadOf(find(shop, RunLifecycleEvent.childEnded))).toMatchObject({
      status: 'failed',
      error: { kind: 'agent-error', message: 'cannot build bad' },
    });
    for (const { failed } of [alone, shop]) expect(failed).not.toHaveBeenCalled();
  });

  test('begun by a tool: its events say which call that was', async () => {
    const starts: NetworkRunStart[] = [];
    const span = { runId: 'span', end: async () => {} };
    const onRunStart = async (run: NetworkRunStart) => void starts.push(run);
    const tool = Tool.of({ name: 'build', description: 'Builds' })
      .input(S.Struct({ job: S.String }))
      .output(S.String)
      .emits([Build])
      .define(async ({ input, start }) => {
        expectTypeOf(start).toBeCallableWith(Build.make(input), { detached: true });
        await start(Build.make(input), { until: Built, detached: true });
        return `building ${input.job}`;
      });
    const user = Agent.of('user')
      .listensTo([Say])
      .emits([Said])
      .tools(tool)
      .logic(async ({ tools, emit }) => {
        const [bound] = tools.toTools();
        emit(
          Said.make({ text: `${await bound?.execute({ job: 'a' }, { toolCallId: 'call-1' })}` }),
        );
      });
    const shop = await open({
      hasSpeaker: false,
      agents: [user],
      setup: {
        networkTracer: {
          ...noopNetworkTracer,
          onRunStart,
          onAgentInvokeStart: async ({ trigger }) => ({
            ...trigger.meta,
            startRun: () => span,
            flush: async () => {},
          }),
        },
      },
    });
    shop.doors.open('a');
    const run = await shop.app.start(say('hi'), { contextId });
    await vi.waitFor(() => expect(shop.log()).toContain('rang completed a'));
    expect(shop.log()).toContain('said building a');

    const started = payloadOf(find(shop, RunLifecycleEvent.childStarted));
    const ended = payloadOf(find(shop, RunLifecycleEvent.childEnded));
    const about = { agentId: 'user', toolCallId: 'call-1', detached: true, runId: started.runId };
    expect(started).toMatchObject(about);
    expect(ended).toMatchObject(about);
    expect(toolCallOfContext(started.contextId)).toBe('call-1');
    // A trace of its own, with a link to where it comes from.
    expect(starts).toHaveLength(3);
    expect(starts[1]).toEqual({
      runId: started.runId,
      contextId: started.contextId,
      event: 'build',
      detachedFrom: {
        runId: run.runId,
        contextId,
        agentId: 'user',
        tool: { name: 'build', toolCallId: 'call-1' },
      },
    });
  });

  test('a fold and a later turn read that it is over, and which answer it had', async () => {
    const builds = ContextFold.of('builds')
      .initial((): readonly string[] => [])
      .on(ChildRunEnded, (state, { payload: { status, detached, result } }) => [
        ...state,
        `${status} ${detached} ${result?.name}`,
      ]);
    const shop = await open();
    shop.doors.open('a');
    await shop.app.start(order('a'), { contextId });
    await vi.waitFor(() => expect(shop.log()).toContain('rang completed a'));
    expect(await shop.app.fold(builds, { contextId })).toEqual(['completed true built']);
  });
});

describe('the run that its report begins', () => {
  type Options = NonNullable<Parameters<typeof open>[0]>;
  /** The build is over after the run it was begun in: so its report begins one. */
  const reported = async (options: Options) => {
    const shop = await open(options);
    // Nobody else ends this one either.
    await shop.app.start(order('a'), { contextId, idleTimeout: 1 });
    await shop.buildOf('a');
    await vi.waitFor(() => expect(shop.log()).toContain('run.completed'));
    const before = shop.log().length;
    shop.doors.open('a');
    await vi.waitFor(() => expect(shop.log()).toContain('child.ended'));
    return { ...shop, since: () => shop.log().slice(before) };
  };
  const isLongOpen: Options = { start: { idleTimeout: '1 hour' } };

  test.each<[string, Options]>([
    ['in which an event ends a run', { endsOn: [Ordered] }],
    ['the same, with time for events from outside', { endsOn: [Ordered], ...isLongOpen }],
    ['in which a run stays open for events from outside', isLongOpen],
  ])('is complete once nothing is left to do in it, in a network %s', async (_, options) => {
    const shop = await reported(options);
    await vi.waitFor(() =>
      expect(shop.since()).toEqual(['child.ended', 'rang completed a', 'run.completed']),
    );
    expect(shop.stored.at(-1)?.payload).toEqual({ reason: 'settled' });
    await shop.expectNothingLeft();

    const deaf = Agent.of('deaf')
      .listensTo([ChildRunEnded])
      .logic(async () => {});
    const silent = await reported({ ...options, hasBell: false, agents: [deaf] });
    await vi.waitFor(() => expect(silent.since()).toEqual(['child.ended', 'run.completed']));
    // Whoever writes next does not have to wait.
    silent.releaseAll();
    await silent.app.start(say('hi'), { contextId });
    await vi.waitFor(() => expect(silent.log()).toContain('said hi'));
  });

  test('goes on for as long as somebody has something to do in it', async () => {
    const doors = createDoors();
    const slow = Agent.of('slow')
      .listensTo([Rang])
      .emits([Said])
      .logic(async ({ emit, signal }) => {
        await doors.pass('slow', signal);
        emit(Said.make({ text: 'it is done' }));
      });
    const shop = await reported({ endsOn: [Ordered], agents: [slow] });
    await doors.reach('slow');
    expect(shop.since()).toEqual(['child.ended', 'rang completed a']);
    doors.open('slow');
    await vi.waitFor(() =>
      expect(shop.since().slice(2)).toEqual(['said it is done', 'run.completed']),
    );
  });

  test('is like any other once something else has come into it', async () => {
    const doors = createDoors();
    const slow = Agent.of('slow')
      .listensTo([ChildRunEnded])
      .logic(({ signal }) => doors.pass('slow', signal));
    const shop = await reported({
      ...{ endsOn: [Ordered], start: { idleTimeout: 30 } },
      ...{ hasBell: false, agents: [slow] },
    });
    await doors.reach('slow');
    const steering = shop.app.start(say('hi'), { contextId, whenBusy: 'steer' });
    const key = storeKeyOf({ contextId });
    await vi.waitFor(() => expect(shop.network.getRunPlaces().waitingIn(key)).toHaveLength(1));
    shop.releaseAll();
    doors.open('slow');
    const run = await steering;
    // As it would be for a run that began with that.
    expect(await run.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'idle-timeout' } },
    });
    expect(shop.since()).toEqual(['child.ended', 'say hi', 'said hi', 'run.failed']);
    expect(find(shop, 'say').meta.runId).toBe(find(shop, RunLifecycleEvent.childEnded).meta.runId);
  });
});

describe('what holds for a detached run', () => {
  test.each([
    ['is cancelled', (run: RunHandle) => run.cancel(), 'cancelled'],
    ['is interrupted', undefined, 'cancelled'],
  ])('it goes on when the run %s that it was begun in', async (_, stop, status) => {
    const holds = Agent.of('holds')
      .listensTo([Ordered])
      .logic(({ signal }) => doorsOf.pass('never', signal));
    const doorsOf = createDoors();
    const shop = await open({ agents: [holds] });
    const run = await shop.app.start(order('a'), { contextId });
    await doorsOf.reach('never');
    if (stop) await stop(run);
    else {
      shop.releaseAll();
      await shop.app.start(say('hi'), { contextId, whenBusy: 'interrupt' });
    }
    expect(await run.outcome()).toMatchObject({ status });
    const build = await shop.buildOf('a');
    await shop.doors.reach('a');
    shop.doors.open('a');
    expect(await build.outcome()).toMatchObject({ status: 'completed' });
    await vi.waitFor(() => expect(shop.log()).toContain('rang completed a'));
  });

  test('limits and timeouts are those of the app, not of that run, unless it is given some', async () => {
    const shop = await open({ start: { maxEvents: 50, maxDuration: '5 minutes' } });
    const limitsOf = (runId: string) => {
      const run = shop.network.getRunRegistry().find(runId, undefined);
      return run?.run;
    };
    // The run may have three durable events, and is over its limit with what it says itself.
    const run = await shop.app.start(order('a'), {
      contextId,
      maxEvents: 1,
      maxDuration: '1 hour',
    });
    expect(await run.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { limit: 'events', max: 1 } },
    });
    const build = await shop.buildOf('a');
    expect(limitsOf(build.runId)).toBeDefined();
    shop.doors.open('a');
    expect(await build.outcome()).toMatchObject({ status: 'completed' });

    const strict = await open({ start: { maxEvents: 50 }, how: { maxEvents: 1 } });
    strict.doors.open('a');
    await strict.app.start(order('a'), { contextId });
    const limited = await strict.buildOf('a');
    expect(await limited.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { limit: 'events', max: 1 } },
    });
  });

  test('its time runs out after the maxDuration of the app, or its own', async () => {
    const app = await open({ start: { maxDuration: 40 } });
    await app.app.start(order('a'), { contextId, maxDuration: '1 hour' });
    const slow = await app.buildOf('a');
    expect(await slow.outcome()).toMatchObject({ payload: { error: { kind: 'max-duration' } } });

    const own = await open({ how: { maxDuration: 40 } });
    await own.app.start(order('a'), { contextId });
    const short = await own.buildOf('a');
    expect(await short.outcome()).toMatchObject({ payload: { error: { kind: 'max-duration' } } });
    await vi.waitFor(() => expect(own.log()).toContain('rang failed build'));
  });

  test('what it uses counts for itself alone, whatever budget the other run has', async () => {
    const spends = Agent.of('spends')
      .listensTo([Build])
      .logic(async ({ reportUsage }) => reportUsage({ inputTokens: 1_000 }));
    const holds = Agent.of('holds')
      .listensTo([Ordered])
      .logic(({ signal }) => doors.pass('held', signal));
    const doors = createDoors();
    const shop = await open({ agents: [spends, holds] });
    shop.doors.open('a');
    const run = await shop.app.start(order('a'), { contextId, maxTokens: 10 });
    const build = await shop.buildOf('a');
    expect(await build.outcome()).toMatchObject({
      status: 'completed',
      payload: { usage: { totalTokens: 1_000 } },
    });
    doors.open('held');
    const { status, payload } = await run.outcome();
    expect([status, payload.usage]).toEqual(['completed', undefined]);
    const ended = payloadOf(find(shop, RunLifecycleEvent.childEnded));
    expect(ended.usage?.totalTokens).toBe(1_000);
  });

  test('counts as one of the maxRuns of the run it is begun in', async () => {
    const many = Agent.of('many')
      .listensTo([Say])
      .emits([Build, Said])
      .logic(async ({ start, emit }) => {
        for (const job of ['1', '2', '3']) await start(build(job), { detached: true });
        emit(Said.make({ text: 'all' }));
      });
    const shop = await open({ hasSpeaker: false, hasBell: false, agents: [many] });
    const run = await shop.app.start(say('hi'), { contextId, maxRuns: 2 });
    expect(await run.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { limit: 'runs', max: 2 } },
    });
    // Those that have begun go on.
    await shop.doors.reach('2');
    expect(shop.doors.reached).toEqual(['1', '2']);
    for (const job of ['1', '2']) shop.doors.open(job);
    await shop.expectNothingLeft();
    expect(shop.log()).not.toContain('said all');
  });

  test('one that begins itself for ever ends at maxDepth', async () => {
    const outcomes: Array<Promise<unknown>> = [];
    const circle = Agent.of('circle')
      .listensTo([Say])
      .emits([Say])
      .logic(async ({ triggerEvent, start }) => {
        const next = await start(say(`${triggerEvent.payload.text}.`), { detached: true });
        outcomes.push(next.outcome());
      });
    const shop = await open({
      hasSpeaker: false,
      hasBell: false,
      agents: [circle],
      start: { maxDepth: 5 },
    });
    await shop.app.start(say(''), { contextId });
    await vi.waitFor(() => expect(outcomes).toHaveLength(6));
    expect(await outcomes[5]).toMatchObject({
      status: 'failed',
      payload: { error: { limit: 'depth', max: 5 } },
    });
    await shop.expectNothingLeft();
    expect(shop.traced.begun).toHaveLength(7);
  });

  test('one that begins the next whenever one is over can go on for as long as it likes', async () => {
    let left = 40;
    const chain = Agent.of('chain')
      .listensTo([Say, ChildRunEnded])
      .emits([Build, Said])
      .logic(async ({ start, emit }) => {
        if (left-- > 0) await start(build('next'), { until: Built, detached: true });
        else emit(Said.make({ text: 'done' }));
      });
    const shop = await open({
      hasSpeaker: false,
      hasBell: false,
      agents: [chain],
      start: { maxDepth: 3, maxRuns: 2 },
    });
    shop.doors.open('next');
    await shop.app.start(say('hi'), { contextId });
    await vi.waitFor(() => expect(shop.log()).toContain('said done'), { timeout: 5_000 });
    const reports = shop.stored.filter(({ name }) => name === RunLifecycleEvent.childEnded);
    expect(reports).toHaveLength(40);
    expect(new Set(reports.map(({ meta }) => meta.depth))).toEqual(new Set([0]));
    expect(shop.failed).not.toHaveBeenCalled();
  });

  test('it acts for the same principal, and so does what its end begins', async () => {
    const seen: Array<readonly [string, unknown]> = [];
    const watch = (name: string, on: typeof Build | typeof ChildRunEnded) =>
      Agent.of(name)
        .listensTo([on])
        .logic(async ({ principal }) => void seen.push([name, principal]));
    const shop = await open({ agents: [watch('during', Build), watch('after', ChildRunEnded)] });
    const principal = { id: 'ada', claims: { role: 'admin' } };
    shop.doors.open('a');
    await shop.app.start(order('a'), { contextId, principal });
    await vi.waitFor(() => expect(shop.log()).toContain('rang completed a'));
    expect(seen).toEqual([
      ['during', principal],
      ['after', principal],
    ]);
    expect(new Set(shop.stored.map(({ meta }) => meta.principalId))).toEqual(new Set(['ada']));
    const { events } = await shop.app.history({ contextId, principal }).context();
    expect(names(events)).toContain(RunLifecycleEvent.childEnded);
    // To nobody else there is such a run.
    const build = await shop.buildOf('a');
    expect(await shop.app.cancel(build.runId)).toBe(false);
  });

  test('app.cancel ends it, and its conversation is told that', async () => {
    const shop = await open();
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    await shop.doors.reach('a');
    expect(await shop.app.cancel(build.runId)).toBe(true);
    expect(await build.outcome()).toMatchObject(cancelled('requested'));
    await vi.waitFor(() => expect(shop.log()).toContain('rang cancelled build'));
  });

  test('so does a signal that it was given', async () => {
    const controller = new AbortController();
    const shop = await open({ how: { signal: controller.signal } });
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    controller.abort();
    expect(await build.outcome()).toMatchObject(cancelled('client-abort'));
    await vi.waitFor(() => expect(shop.log()).toContain('rang cancelled build'));
  });

  test('its events are those of no run that somebody follows with children: true', async () => {
    const shop = await open();
    shop.doors.open('a');
    const run = await shop.app.start(order('a'), { contextId });
    expect(names(await collect(run.events({ children: true })))).toEqual(
      names(await collect(run.events())),
    );
  });

  test('ids and a conversation of its choice: it is refused like any run, and leaves nothing', async () => {
    const errors: unknown[] = [];
    const tries = Agent.of('tries')
      .listensTo([Say])
      .emits([Build, Said])
      .logic(async ({ start, emit }) => {
        const attempt = (options: ChildRunOptions) =>
          start(build('a'), { ...options, detached: true }).then(
            ({ runId }) => runId,
            (error) => void errors.push(error),
          );
        await attempt({ runId: 'taken' });
        await attempt({ contextId: 'busy', whenBusy: 'reject' });
        // Neither of them counts.
        const ids = [await attempt({ runId: 'mine' }), await attempt({ contextId: 'other' })];
        emit(Said.make({ text: `${ids[0]}` }));
      });
    const shop = await open({ hasSpeaker: false, hasBell: false, agents: [tries] });
    await shop.app.start(build('x'), { runId: 'taken', contextId: 'busy' });
    const run = await shop.app.start(say('hi'), { contextId, maxRuns: 2 });
    expect(await run.outcome()).toMatchObject(settled);
    expect(shop.log()).toContain('said mine');
    expect(errors).toEqual([expect.any(RunIdInUseError), expect.any(ConversationBusyError)]);
    const started = shop.stored.filter(({ name }) => name === RunLifecycleEvent.childStarted);
    expect(started).toHaveLength(2);
    shop.doors.open('a');
    shop.doors.open('x');
    await shop.expectNothingLeft();
  });

  test('in the conversation of the run it is begun in, it waits for the end of that', async () => {
    const shop = await open({ how: { contextId } });
    shop.doors.open('a');
    const run = await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    expect(build.contextId).toBe(contextId);
    await vi.waitFor(() =>
      expect(shop.log().slice(-2)).toEqual(['rang completed a', 'run.completed']),
    );
    expect(shop.log()).toEqual([
      'order a',
      'child.started',
      'ordered a',
      'run.completed',
      'build a',
      'built a',
      'run.completed',
      'child.ended',
      'rang completed a',
      'run.completed',
    ]);
    expect(shop.runsStored().slice(0, 2)).toEqual([run.runId, build.runId]);
    shop.expectOneAtATime();
  });

  test('cancelled while it waits for its conversation, it never was, and that is told', async () => {
    const shop = await open({ how: { contextId: 'busy' } });
    const busy = await shop.app.start(say('hi'), { contextId: 'busy' });
    await vi.waitFor(() => expect(shop.atWork).toContain('hi'));
    await shop.app.start(order('a'), { contextId });
    const build = await shop.buildOf('a');
    expect(await build.cancel()).toBe(true);
    await vi.waitFor(() => expect(shop.log()).toContain('rang cancelled build'));
    expect(shop.runsStored()).not.toContain(build.runId);
    expect(shop.traced.begun).not.toContain(build.runId);
    await busy.cancel();
  });
});

describe('agents that come with a tool', () => {
  test('begin detached runs too, and are told of their end in the conversation of theirs', async () => {
    const heard: string[] = [];
    const Task = AgentNetworkEvent.of('task', S.Struct({ job: S.String }));
    const Begun = AgentNetworkEvent.of('begun', S.Struct({ job: S.String }));
    const worker = Agent.of('worker')
      .listensTo([Task, ChildRunEnded])
      .emits([Build, Begun, Rang])
      .logic(async ({ triggerEvent, start, emit }) => {
        heard.push(triggerEvent.name);
        if (triggerEvent.name !== 'task') {
          return emit(Rang.make({ text: triggerEvent.payload.status }));
        }
        const { job } = triggerEvent.payload;
        await start(build(job), { until: Built, detached: true });
        emit(Begun.make({ job }));
      })
      .produce();
    const base = Tool.of({ name: 'work', description: 'Works' })
      .input(S.Struct({ job: S.String }))
      .output(S.String)
      .emits([Task])
      .define(async ({ input, run }) => (await run(Task.make(input), { until: Begun })).job);
    const user = Agent.of('user')
      .listensTo([Say])
      .emits([Said])
      .tools({ ...base, agents: [worker] })
      .logic(async ({ tools, emit }) => {
        const [tool] = tools.toTools();
        emit(Said.make({ text: `${await tool?.execute({ job: 'a' }, { toolCallId: 'call' })}` }));
      });
    const shop = await open({ hasSpeaker: false, hasBell: false, agents: [user] });
    const seen: string[] = [];
    const reading = (async () => {
      for await (const { name } of shop.app.events({ contextId }, { children: true })) {
        seen.push(name);
      }
    })();
    const run = await shop.app.start(say('hi'), { contextId });
    expect(await run.outcome()).toMatchObject(settled);
    const task = shop.stored.find(({ name }) => name === 'task') as Envelope;
    shop.doors.open('a');
    await vi.waitFor(() => expect(heard).toEqual(['task', 'm4trix:child.ended']));
    const inner = task.meta.contextId;
    await vi.waitFor(() =>
      expect(shop.log(inner)).toEqual([
        'task a',
        'child.started',
        'begun a',
        'run.completed',
        'child.ended',
        'rang completed',
        'run.completed',
      ]),
    );
    // It publishes where the agent does that it works for, after that as before.
    const rang = shop.stored.find(({ name }) => name === 'rang');
    expect(rang?.channels).toEqual(['main']);
    // Nobody in the conversation of the user listens to it.
    expect(shop.log()).not.toContain('rang completed');
    await shop.app.stop();
    await reading;
    expect(seen.filter((name) => name === 'built')).toHaveLength(1);
  });
});

describe('where and how it can be begun', () => {
  test('ctx.run waits for its run: it is never detached', async () => {
    expectTypeOf<ChildRunOptions['detached']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<ChildRunUntilOptions>().not.toHaveProperty('detached');
    const errors: unknown[] = [];
    const runs = Agent.of('runs')
      .listensTo([Say])
      .emits([Build])
      .logic(async ({ run }) => {
        const options = { until: Built, detached: true };
        await run(build('a'), options).catch((error) => errors.push(error));
      });
    const shop = await open({ hasSpeaker: false, agents: [runs] });
    await (await shop.app.start(say('hi'), { contextId })).outcome();
    expect(`${errors[0]}`).toBe(
      'Error: ctx.run: a run that somebody waits for is not detached. Begin it with ' +
        'ctx.start(event, { detached: true }), and listen to ChildRunEnded to be told of its end',
    );
    expect(shop.doors.reached).toEqual([]);
  });

  test('detached: false is a run like without it', async () => {
    const shop = await open({ how: { detached: false } });
    shop.doors.open('a');
    const run = await shop.app.start(order('a'), { contextId });
    await run.outcome();
    expect(shop.log()).toEqual([
      'order a',
      'child.started',
      'ordered a',
      'child.ended',
      'rang completed a',
      'run.completed',
    ]);
    const started = find(shop, RunLifecycleEvent.childStarted);
    expect(started.payload).not.toHaveProperty('detached');
  });

  test('an agent of a run that is over begins none', async () => {
    const errors: unknown[] = [];
    const doors = createDoors();
    const late = Agent.of('late')
      .listensTo([Say])
      .emits([Build])
      .logic(async ({ start, signal }) => {
        await doors.pass('hi', signal);
        await start(build('a'), { detached: true }).catch((error) => errors.push(error));
      });
    const shop = await open({ hasSpeaker: false, agents: [late] });
    const run = await shop.app.start(say('hi'), { contextId });
    await doors.reach('hi');
    await run.cancel();
    expect(errors).toEqual([expect.any(AgentAbortedError)]);
    expect(shop.log()).toEqual(['say hi', 'run.cancelled']);
  });
});
