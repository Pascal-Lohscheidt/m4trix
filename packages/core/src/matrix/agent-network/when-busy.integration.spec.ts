import { Effect, Schema as S } from 'effect';
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import * as root from '../../index.js';
import { Agent } from '../agent.js';
import * as matrix from '../index.js';
import type { Principal } from '../principal.js';
import { Tool } from '../tool.js';
import { AgentNetworkEvent } from './agent-network-event.js';
import type { Envelope } from './envelope.js';
import { inspectEventPlane } from './plane-internals.js';
import { ConversationBusyError, RunEndedError, RunIdInUseError } from './run-errors.js';
import { RunLifecycleEvent, type RunQueuedPayload } from './run-lifecycle.js';
import type { RunHandle, StartRunOptions } from './run-options.js';
import type { NetworkStartOptions, RunningNetwork } from './running-network.js';
import type { BusyPolicy, WhenBusy } from './when-busy.js';
import {
  areTalksShared,
  collect,
  createTalk,
  names,
  Said,
  Say,
  say,
  type Talk,
} from './when-busy.spec-helper.js';

const contextId = 'c';
const inC = (options?: StartRunOptions): StartRunOptions => ({ contextId, ...options });
const texts = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}`);

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => Promise.reject(new Error('expected a rejection')),
    (error: unknown) => error,
  );

const positionsIn = (events: readonly Envelope[]): number[] =>
  events
    .filter(({ name }) => name === RunLifecycleEvent.queued)
    .map(({ payload }) => (payload as RunQueuedPayload).position);

const apps: RunningNetwork[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.stop()));
});

const started = async (talk: Talk, options?: NetworkStartOptions): Promise<RunningNetwork> => {
  const app = await talk.startApp(options);
  apps.push(app);
  return app;
};

const open = async (options?: Parameters<typeof createTalk>[0]) => {
  const talk = createTalk(options);
  const app = await started(talk);
  /** Starts a run in the conversation, and waits until the agent is at work in it. */
  const busyWith = async (text: string, startOptions?: StartRunOptions): Promise<RunHandle> => {
    const run = await app.start(say(text), inC(startOptions));
    await vi.waitFor(() => expect(talk.atWork).toContain(text));
    return run;
  };
  return { ...talk, app, busyWith };
};

const settled = { status: 'completed', payload: { reason: 'settled' } };
const cancelled = (reason: string) => ({ status: 'cancelled', payload: { reason } });

describe("whenBusy: 'queue'", () => {
  test('is what happens unless you say otherwise: a run waits for the one before it', async () => {
    const talk = await open();
    const { app, busyWith, stored, atWork } = talk;
    const first = await busyWith('1');
    const second = await app.start(say('2'), inC());

    // The handle is there at once, and nothing of the run in the store.
    expect([...atWork]).toEqual(['1']);
    expect(stored.map(({ meta }) => meta.runId)).toEqual([first.runId]);
    const seen: Envelope[] = [];
    const reading = (async () => {
      for await (const event of second.events()) seen.push(event);
    })();
    await vi.waitFor(() => expect(names(seen)).toEqual([RunLifecycleEvent.queued]));
    expect(seen[0]).toMatchObject({
      payload: { position: 1 },
      meta: { runId: second.runId, contextId, eventId: expect.any(String) },
    });

    talk.release('1');
    expect(await first.outcome()).toMatchObject(settled);
    talk.release('2');
    expect(await second.outcome()).toMatchObject(settled);
    await reading;

    expect(names(seen)).toEqual(['m4trix:run.queued', 'say', 'said', 'm4trix:run.completed']);
    expect(names(stored)).toEqual([
      ...['say', 'said', 'm4trix:run.completed'],
      ...['say', 'said', 'm4trix:run.completed'],
    ]);
    talk.expectOneAtATime();
    await talk.expectNothingLeft();
  });

  test('ten started at once take turns in the order they came, and are told where they stand', async () => {
    const talk = await open();
    const runs = await Promise.all(texts(10).map((text) => talk.app.start(say(text), inC())));
    const events = runs.map((run) => collect(run.events()));
    await vi.waitFor(() => expect([...talk.atWork]).toEqual(['1']));
    talk.releaseAll();

    for (const run of runs) expect(await run.outcome()).toMatchObject(settled);
    expect(talk.heard).toEqual(texts(10));
    expect(talk.runsStored()).toEqual(runs.map(({ runId }) => runId));
    talk.expectOneAtATime();
    const positions = (await Promise.all(events)).map(positionsIn);
    // 1, then 2 1, then 3 2 1 …: one step for every run that is over.
    expect(positions).toEqual(texts(10).map((_, i) => texts(i).map((_, at) => i - at)));
    await talk.expectNothingLeft();
  });

  test('app.run waits too, and has its answer', async () => {
    const talk = await open();
    talk.releaseAll();
    const answers = await Promise.all(
      texts(10).map((text) => talk.app.run(say(text), { contextId, until: Said })),
    );
    expect(answers).toEqual(texts(10).map((text) => ({ text })));
    talk.expectOneAtATime();
    await talk.expectNothingLeft();
  });

  test('a run sees all there is of the ones before it', async () => {
    const seen: number[] = [];
    const Count = AgentNetworkEvent.of('count', S.Struct({}));
    const counter = Agent.of('counter')
      .listensTo([Count])
      .logic(async ({ history }) => {
        const { events } = await history.context();
        seen.push(events.filter(({ name }) => name === RunLifecycleEvent.completed).length);
      });
    const { app } = await open({ agents: [counter] });
    const runs = await Promise.all(texts(5).map(() => app.start(Count.make({}), inC())));
    for (const run of runs) await run.outcome();
    expect(seen).toEqual([0, 1, 2, 3, 4]);
  });

  test('the wait counts towards no limit', async () => {
    const { app, busyWith, release } = await open();
    const first = await busyWith('1');
    const limits = { maxDuration: 60, idleTimeout: 20 };
    const waiting = await app.start(say('2'), inC(limits));
    const waitingFor = app.run(say('3'), { contextId, ...limits, until: Said });
    await new Promise((resolve) => setTimeout(resolve, 150));
    release('1');
    release('2');
    release('3');
    await first.outcome();
    expect(await waiting.outcome()).toMatchObject(settled);
    expect(await waitingFor).toEqual({ text: '3' });
  });

  test('maxDuration counts from the moment it has its place', async () => {
    const { app, busyWith, release } = await open();
    await busyWith('1');
    const second = await app.start(say('2'), inC({ maxDuration: 40 }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    release('1');
    expect(await second.outcome()).toMatchObject({
      status: 'failed',
      payload: { error: { kind: 'max-duration' } },
    });
    await expect(app.cancel(second.runId)).resolves.toBe(false);
  });

  test('100 may wait in a conversation, one more is refused', async () => {
    const talk = await open();
    const first = await talk.busyWith('0');
    const waiting = await Promise.all(texts(100).map((text) => talk.app.start(say(text), inC())));

    const refused = await rejection(talk.app.start(say('one too many'), inC()));
    expect(refused).toBeInstanceOf(ConversationBusyError);
    expect(refused).toMatchObject({ contextId, runId: first.runId });
    expect(String(refused)).toContain('100 runs wait there already');
    // In another conversation there is room.
    talk.release('elsewhere');
    await (await talk.app.start(say('elsewhere'), { contextId: 'd' })).outcome();

    talk.releaseAll();
    for (const run of waiting) expect(await run.outcome()).toMatchObject(settled);
    expect(talk.heard).not.toContain('one too many');
    await talk.expectNothingLeft();
  });

  test('what waited is measured, once for each run that had to', async () => {
    const { app, busyWith, metrics, release } = await open();
    const waits = () => metrics.filter(({ name }) => name === 'm4trix.run.wait.duration_ms');
    await busyWith('1');
    const [second, third] = [
      await app.start(say('2'), inC()),
      await app.start(say('3'), inC({ whenBusy: 'interrupt' })),
    ];
    expect(waits()).toEqual([]);
    release('3');
    await second.outcome();
    await third.outcome();
    // The second one had its turn, too, if only to end.
    expect(waits()).toEqual(
      ['queue', 'interrupt'].map((whenBusy) => ({
        name: 'm4trix.run.wait.duration_ms',
        kind: 'histogram',
        unit: 'ms',
        value: expect.any(Number),
        attributes: { whenBusy },
      })),
    );
    const running = await busyWith('4');
    const next = await app.start(say('5'), inC());
    release('4');
    release('5');
    await running.outcome();
    await next.outcome();
    expect(waits().map(({ attributes }) => attributes)).toEqual([
      { whenBusy: 'queue' },
      { whenBusy: 'interrupt' },
      { whenBusy: 'queue' },
    ]);
  });
});

describe("whenBusy: 'reject'", () => {
  test('refuses a run while another one goes on, and starts it once that is over', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const refusal = await rejection(talk.app.start(say('2'), inC({ whenBusy: 'reject' })));

    expect(refusal).toBeInstanceOf(ConversationBusyError);
    expect(refusal).toMatchObject({
      _tag: 'ConversationBusyError',
      name: 'ConversationBusyError',
      contextId,
      runId: first.runId,
      status: 409,
      message: `The conversation "c" is busy with the run "${first.runId}": whenBusy is "reject"`,
    });
    expect(JSON.stringify(refusal)).toBe(
      JSON.stringify({ error: 'conversation_busy', runId: first.runId }),
    );
    // Nobody but the caller hears of it.
    expect(talk.runsStored()).toEqual([first.runId]);
    expect(talk.traced.begun).toEqual([first.runId]);
    const activeRuns = areTalksShared() ? 0 : 1;
    expect(inspectEventPlane(talk.app.plane)).toMatchObject({ activeRuns, rememberedRuns: 0 });

    talk.releaseAll();
    await first.outcome();
    const again = { contextId, whenBusy: 'reject', until: Said } as const;
    expect(await talk.app.run(say('3'), again)).toEqual({ text: '3' });
    await talk.expectNothingLeft();
  });

  test('of ten started at once only the first one is', async () => {
    const talk = await open({ setup: { whenBusy: 'reject' } });
    const starts = await Promise.allSettled(
      texts(10).map((text) => talk.app.start(say(text), inC())),
    );
    const [first, ...others] = starts;
    if (first?.status !== 'fulfilled') throw new Error('the first one was refused');
    for (const other of others) {
      expect(other).toMatchObject({ status: 'rejected', reason: { runId: first.value.runId } });
    }
    talk.releaseAll();
    await first.value.outcome();
    expect(talk.heard).toEqual(['1']);
    await talk.expectNothingLeft();
  });

  test('app.run rejects with it, and a refused runId is free', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const options = { contextId, runId: 'r', until: Said } as const;
    await expect(talk.app.run(say('2'), { ...options, whenBusy: 'reject' })).rejects.toMatchObject({
      _tag: 'ConversationBusyError',
      runId: first.runId,
    });
    talk.releaseAll();
    expect(await talk.app.run(say('2'), options)).toEqual({ text: '2' });
  });

  test('one that waits counts: whoever comes after it is refused too', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const second = await talk.app.start(say('2'), inC());
    const refused = rejection(talk.app.start(say('3'), inC({ whenBusy: 'reject' })));
    expect(await refused).toMatchObject({ runId: first.runId });
    talk.releaseAll();
    await second.outcome();
    expect(talk.heard).toEqual(['1', '2']);
  });
});

describe("whenBusy: 'interrupt'", () => {
  const interrupting = inC({ whenBusy: 'interrupt' });

  test('cancels the run that goes on, and starts once that is over', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const second = await talk.app.start(say('2'), interrupting);
    talk.release('2');

    expect(await first.outcome()).toMatchObject(cancelled('interrupted'));
    expect(await second.outcome()).toMatchObject(settled);
    expect(names(talk.stored)).toEqual([
      ...['say', 'm4trix:run.cancelled'],
      ...['say', 'said', 'm4trix:run.completed'],
    ]);
    talk.expectOneAtATime();
    await talk.expectNothingLeft();
  });

  test('of ten started at once the last one is left', async () => {
    const talk = await open({ setup: { whenBusy: 'interrupt' } });
    const runs = await Promise.all(texts(10).map((text) => talk.app.start(say(text), inC())));
    talk.release('10');
    const outcomes = await Promise.all(runs.map((run) => run.outcome()));
    expect(outcomes.slice(0, -1)).toEqual(
      texts(9).map(() => expect.objectContaining(cancelled('interrupted'))),
    );
    expect(outcomes.at(-1)).toMatchObject(settled);
    expect(talk.runsStored().at(-1)).toBe(runs.at(-1)?.runId);
    talk.expectOneAtATime();
    await talk.expectNothingLeft();
  });

  test('cancels those that wait as well: their events are kept, and nobody works on them', async () => {
    const talk = await open();
    const first = await talk.busyWith('1');
    const waiting = [await talk.app.start(say('2'), inC()), await talk.app.start(say('3'), inC())];
    const events = waiting.map((run) => collect(run.events()));
    const last = await talk.app.start(say('4'), interrupting);
    talk.release('4');
    await last.outcome();
    for (const run of waiting) {
      expect(await run.outcome()).toMatchObject(cancelled('interrupted'));
    }
    for (const seen of await Promise.all(events)) {
      expect(names(seen).slice(-2)).toEqual(['say', 'm4trix:run.cancelled']);
    }
    // Each where it would have had its turn: the last run reads them in its history.
    const all = [first, ...waiting, last].map(({ runId }) => runId);
    expect(talk.runsStored()).toEqual(all);
    talk.expectOneAtATime();
    expect(talk.heard).toEqual(['1', '4']);
    expect(talk.traced).toEqual({ begun: all, ended: all });
    await talk.expectNothingLeft();
  });

  test('one that is stopped after that is not kept', async () => {
    const talk = await open({
      // Its agents take a while to stop.
      beforeAppend: ({ name }) =>
        name === RunLifecycleEvent.cancelled ? new Promise((r) => setTimeout(r, 20)) : undefined,
    });
    const first = await talk.busyWith('1');
    const second = await talk.app.start(say('2'), inC());
    const last = await talk.app.start(say('3'), interrupting);
    expect(await talk.app.cancel(second.runId)).toBe(true);
    expect(await second.outcome()).toMatchObject(cancelled('requested'));
    talk.releaseAll();
    await last.outcome();
    expect(talk.runsStored()).toEqual([first.runId, last.runId]);
    await talk.expectNothingLeft();
  });

  test('during a tool call: that is aborted, and over before the next run begins', async () => {
    const log: string[] = [];
    const Ask = AgentNetworkEvent.of('ask', S.Struct({}));
    const search = Tool.of({ name: 'search', description: 'Takes its time' })
      .input(S.Struct({}))
      .output(S.String)
      .define(async ({ signal }) => {
        log.push('searching');
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
        log.push('aborted');
        return 'nothing';
      });
    const asker = Agent.of('asker')
      .listensTo([Ask])
      .tools(search)
      .logic(async ({ tools }) => {
        await tools.get(search).execute({});
      });
    const talk = await open({
      agents: [asker],
      beforeAppend: ({ name }) => {
        // A slow store: the next run waits for that too.
        return name === RunLifecycleEvent.cancelled
          ? new Promise((resolve) => setTimeout(resolve, 20))
          : undefined;
      },
    });
    const first = await talk.app.start(Ask.make({}), inC());
    await vi.waitFor(() => expect(log).toEqual(['searching']));
    const second = await talk.app.start(say('2'), interrupting);
    talk.release('2');
    await second.outcome();
    expect(await first.outcome()).toMatchObject(cancelled('interrupted'));
    expect(log).toEqual(['searching', 'aborted']);
    talk.expectOneAtATime();
  });
});

describe("whenBusy: 'parallel'", () => {
  test('starts ten at once, next to each other', async () => {
    const talk = await open({ setup: { whenBusy: 'parallel' } });
    const runs = await Promise.all(texts(10).map((text) => talk.app.start(say(text), inC())));
    await vi.waitFor(() => expect(talk.atWork.size).toBe(10));
    talk.releaseAll();
    for (const run of runs) {
      expect(await run.outcome()).toMatchObject(settled);
      expect(names(await collect(run.events()))).toEqual(['say', 'said', 'm4trix:run.completed']);
    }
    await talk.expectNothingLeft();
  });

  test('has the place all the same: one that waits, waits for it, and one can interrupt it', async () => {
    const talk = await open();
    const parallel = inC({ whenBusy: 'parallel' });
    const first = await talk.busyWith('1');
    const beside = await talk.app.start(say('2'), parallel);
    await vi.waitFor(() => expect([...talk.atWork]).toEqual(['1', '2']));
    const waiting = await talk.app.start(say('3'), inC());
    talk.release('1');
    await first.outcome();
    expect(talk.heard).toEqual(['1', '2']);

    const last = await talk.app.start(say('4'), inC({ whenBusy: 'interrupt' }));
    talk.releaseAll();
    await last.outcome();
    expect(await beside.outcome()).toMatchObject(cancelled('interrupted'));
    expect(await waiting.outcome()).toMatchObject(cancelled('interrupted'));
    expect(talk.heard).toEqual(['1', '2', '4']);
  });
});

describe('what whenBusy a run has', () => {
  test('the one closest to it: its own, else that of the network', async () => {
    const talk = await open({ setup: { whenBusy: 'reject' } });
    await talk.busyWith('1');
    await expect(talk.app.start(say('2'), inC())).rejects.toThrow(ConversationBusyError);
    const parallel = await talk.app.start(say('3'), inC({ whenBusy: 'parallel' }));
    await vi.waitFor(() => expect(talk.atWork).toContain('3'));
    talk.releaseAll();
    await parallel.outcome();
  });

  test('a function is asked with the start event, once, and only for a named conversation', async () => {
    const whenBusy = vi.fn(
      (event: Envelope): BusyPolicy =>
        Say.is(event) && event.payload.text === 'stop' ? 'interrupt' : 'reject',
    );
    const talk = await open({ setup: { whenBusy } });
    const first = await talk.busyWith('1');
    expect(whenBusy.mock.calls).toEqual([
      [expect.objectContaining({ name: 'say', payload: { text: '1' } })],
    ]);
    await expect(talk.app.start(say('2'), inC())).rejects.toThrow(ConversationBusyError);
    talk.release('stop');
    const last = await talk.app.start(say('stop'), inC());
    expect(await first.outcome()).toMatchObject(cancelled('interrupted'));
    expect(await last.outcome()).toMatchObject(settled);
    talk.releaseAll();

    whenBusy.mockClear();
    await (await talk.app.start(say('4'))).outcome();
    expect(whenBusy).not.toHaveBeenCalled();
  });

  test('a function that throws, or says something else, refuses the run', async () => {
    const boom = new Error('no idea');
    const talk = await open();
    const throwing = (): never => {
      throw boom;
    };
    await expect(talk.app.start(say('1'), inC({ whenBusy: throwing }))).rejects.toBe(boom);
    const wrong = (() => 'wait') as unknown as WhenBusy;
    await expect(talk.app.start(say('1'), inC({ whenBusy: wrong }))).rejects.toThrow(
      'app.start: whenBusy must be one of "queue", "reject", "interrupt", "steer", "parallel", got wait',
    );
    const promised = (async () => 'queue') as unknown as WhenBusy;
    await expect(talk.app.start(say('1'), inC({ whenBusy: promised }))).rejects.toThrow(
      'got [object',
    );
    expect(talk.stored).toEqual([]);
    await talk.expectNothingLeft();
  });

  test('anything else is refused where it is given', async () => {
    const wrong = 'wait' as WhenBusy;
    expect(() => createTalk({ setup: { whenBusy: wrong } })).toThrow(
      'whenBusy must be one of "queue", "reject", "interrupt", "steer", "parallel", got wait',
    );
    const { app } = await open();
    await expect(app.start(say('1'), { whenBusy: wrong })).rejects.toThrow('app.start: whenBusy');
  });

  test('its types, and what is exported', () => {
    expectTypeOf<StartRunOptions['whenBusy']>().toEqualTypeOf<WhenBusy | undefined>();
    expectTypeOf<BusyPolicy>().toEqualTypeOf<
      'queue' | 'reject' | 'interrupt' | 'steer' | 'parallel'
    >();
    expectTypeOf<WhenBusy>().toEqualTypeOf<BusyPolicy | ((event: Envelope) => BusyPolicy)>();
    expectTypeOf<RunQueuedPayload>().toEqualTypeOf<{ position: number }>();
    for (const all of [root, matrix]) {
      expect(all.ConversationBusyError).toBe(ConversationBusyError);
    }
  });
});

describe('a conversation is not busy', () => {
  const principal = (id: string): Principal => ({ id });

  test('for another principal, or in another conversation', async () => {
    const talk = await open({ setup: { whenBusy: 'reject' } });
    await talk.busyWith('1');
    await talk.busyWith('2', { principal: principal('alice') });
    await talk.busyWith('3', { principal: principal('bob') });
    await talk.busyWith('4', { contextId: 'd' });
    await expect(talk.app.start(say('5'), inC({ principal: principal('alice') }))).rejects.toThrow(
      ConversationBusyError,
    );
    talk.releaseAll();
  });

  test('for a run without a contextId: it looks nothing up', async () => {
    const talk = await open({ setup: { whenBusy: 'reject' } });
    const runs = await Promise.all(texts(10).map((text) => talk.app.start(say(text))));
    expect(new Set(runs.map((run) => run.contextId)).size).toBe(10);
    await vi.waitFor(() => expect(talk.atWork.size).toBe(10));
    const here = areTalksShared() ? 1 : 10;
    expect(await talk.network.getRunPlaces().inspect()).toEqual({ open: here, inLine: 0 });
    talk.releaseAll();
    for (const run of runs) expect(await run.outcome()).toMatchObject(settled);
    await talk.expectNothingLeft();
  });
});

describe('a run that waits', () => {
  /** One run at work, and three that wait. */
  const withWaiting = async (options?: Parameters<typeof createTalk>[0]) => {
    const talk = await open(options);
    const first = await talk.busyWith('1');
    const [second, third, fourth] = (await Promise.all(
      ['2', '3', '4'].map((text) => talk.app.start(say(text), inC({ runId: `r${text}` }))),
    )) as [RunHandle, RunHandle, RunHandle];
    return { ...talk, first, second, third, fourth };
  };

  const expectNeverBegan = async (talk: Talk, run: RunHandle, reason: string): Promise<void> => {
    expect(await run.outcome()).toMatchObject(cancelled(reason));
    const events = await collect(run.events());
    expect(events.at(-1)).toMatchObject({
      name: RunLifecycleEvent.cancelled,
      payload: { reason },
      meta: { runId: run.runId, contextId: run.contextId },
    });
    expect(new Set(names(events.slice(0, -1)))).toEqual(new Set([RunLifecycleEvent.queued]));
    // No store, agent, tracer or metric has heard of it.
    expect(talk.runsStored()).not.toContain(run.runId);
    expect(talk.heard).not.toContain(run.runId.slice(1));
    expect([...talk.traced.begun, ...talk.traced.ended]).not.toContain(run.runId);
    const ofRuns = talk.metrics.filter(({ name }) => name === 'm4trix.run.duration_ms');
    expect(ofRuns.length).toBe(talk.traced.ended.length);
  };

  test('is cancelled by its handle, and the ones behind it move up', async () => {
    const talk = await withWaiting();
    const events = collect(talk.fourth.events());
    expect(await talk.second.cancel()).toBe(true);
    expect(await talk.second.cancel()).toBe(false);
    await expectNeverBegan(talk, talk.second, 'requested');
    talk.releaseAll();
    await talk.fourth.outcome();
    expect(positionsIn(await events)).toEqual([3, 2, 1]);
    expect(talk.heard).toEqual(['1', '3', '4']);
    await talk.expectNothingLeft();
  });

  test('is cancelled by app.cancel, for its principal only', async () => {
    const talk = await withWaiting();
    expect(await talk.app.cancel('r3', { principal: { id: 'eve' } })).toBe(false);
    expect(await talk.app.cancel('r3')).toBe(true);
    expect(await talk.app.cancel('r3')).toBe(false);
    await expectNeverBegan(talk, talk.third, 'requested');
    talk.releaseAll();
    await talk.fourth.outcome();
    expect(talk.heard).toEqual(['1', '2', '4']);
    await talk.expectNothingLeft();
  });

  test('is cancelled by its signal; app.run rejects then', async () => {
    const talk = await open();
    await talk.busyWith('1');
    const controller = new AbortController();
    const answer = rejection(
      talk.app.run(say('2'), { contextId, signal: controller.signal, until: Said }),
    );
    const next = await talk.app.start(say('3'), inC());
    controller.abort();
    const error = await answer;
    expect(error).toBeInstanceOf(RunEndedError);
    expect(error).toMatchObject({ outcome: cancelled('client-abort') });
    talk.releaseAll();
    await next.outcome();
    expect(talk.heard).toEqual(['1', '3']);
    await talk.expectNothingLeft();
  });

  test('is cancelled when the network stops, also while the others may still end', async () => {
    const talk = await withWaiting();
    const stopping = talk.app.stop({ drain: 5_000 });
    for (const run of [talk.second, talk.third, talk.fourth]) {
      await expectNeverBegan(talk, run, 'shutdown');
    }
    expect([...talk.atWork]).toEqual(['1']);
    talk.release('1');
    await stopping;
    expect(await talk.first.outcome()).toMatchObject(settled);
    expect(talk.runsStored()).toEqual([talk.first.runId]);
    await talk.expectNothingLeft();
  });

  test('ten that wait are cancelled with it, however soon the network stops', async () => {
    const talk = await open();
    const starts = texts(11).map((text) => talk.app.start(say(text), inC()));
    const stopping = talk.app.stop();
    const runs = await Promise.all(starts);
    await stopping;
    // The first one goes on in the next process, if there may be one.
    const refused = areTalksShared() ? runs.slice(1) : runs;
    for (const run of refused) expect(await run.outcome()).toMatchObject(cancelled('shutdown'));
    expect(talk.runsStored().length).toBeLessThanOrEqual(1);
    await talk.expectNothingLeft();
  });

  test('has its id: another run cannot take it', async () => {
    const talk = await withWaiting();
    await expect(talk.app.start(say('5'), inC({ runId: 'r2' }))).rejects.toThrow(RunIdInUseError);
    // Nor can one that would wait take the id of a run that is over.
    await expect(talk.app.start(say('5'), inC({ runId: talk.first.runId }))).rejects.toThrow(
      RunIdInUseError,
    );
    talk.releaseAll();
    await talk.fourth.outcome();
    expect(talk.heard).toEqual(['1', '2', '3', '4']);
  });

  test('takes events from outside once it has begun', async () => {
    const talk = await withWaiting();
    const publishing = Effect.runPromise(
      talk.app.plane.publish(talk.network.getMainChannel()?.name as never, {
        name: 'say',
        meta: { runId: 'r2', contextId },
        payload: { text: 'more' },
      }),
    );
    talk.releaseAll();
    expect(await publishing).toBe(true);
    expect(await talk.second.outcome()).toMatchObject(settled);
    expect(talk.heard.slice(0, 3)).toEqual(['1', '2', 'more']);
  });
});
