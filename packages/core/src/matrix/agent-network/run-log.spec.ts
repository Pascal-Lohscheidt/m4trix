import { Deferred, Effect } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import type { Envelope } from './envelope.js';
import { createEventPlane } from './event-plane.js';
import type { RunFollower } from './follow-run.js';
import { runStreams, type TrackedRun } from './plane-internals.js';
import { RunLifecycleEvent, type RunOutcome } from './run-lifecycle.js';
import { createRunLog, recordElsewhere, recordRun, TRANSIENT_EVENTS_HELD } from './run-log.js';
import type { RunningRun } from './run-registry.js';
import type { RunElsewhere } from './runs-elsewhere.js';
import type { Steerer } from './steering.js';
import type { StoredEvent } from './stores/agent-network-store.js';

const event = (name: string, n = 0): Envelope => ({
  name,
  meta: { runId: 'r', contextId: 'c' },
  payload: { n },
});
const end = event(RunLifecycleEvent.completed);
const isTransient = (name: string) => name === 'token';
const all = () => true;

const drain = async (events: AsyncIterable<Envelope>): Promise<Envelope[]> => {
  const read: Envelope[] = [];
  for await (const next of events) read.push(next);
  return read;
};
const numbers = (events: Envelope[]) => events.map((e) => (e.payload as { n: number }).n);

describe('the log of a run', () => {
  test('is read from its start, in order, and ends with the run-end event', async () => {
    const log = createRunLog('r', isTransient);
    const early = drain(log.read(all));
    const events = [event('a'), event('token', 1), event('b'), event('token', 2), end];
    for (const next of events) log.add(next);
    log.add(event('late'));

    expect(await early).toEqual(events);
    expect(await drain(log.read(all))).toEqual(events);
    expect(await drain(log.read(({ name }) => name === 'b'))).toEqual([event('b')]);
  });

  test('wakes every waiting reader, each at its own position', async () => {
    const log = createRunLog('r', isTransient);
    log.add(event('a', 1));
    const [first, second] = [log.read(all), log.read(all)].map((read) =>
      read[Symbol.asyncIterator](),
    );
    await first?.next();
    const both = [first?.next(), second?.next()];
    log.add(event('b', 2));

    const values = (await Promise.all(both)).map((result) => result?.value as Envelope);
    expect(numbers(values)).toEqual([2, 1]);
  });

  test('drops the oldest transient events only; a slow reader goes on with those it still has', async () => {
    const log = createRunLog('r', isTransient);
    log.add(event('first'));
    log.add(event('token', 0));
    const slow = log.read(all)[Symbol.asyncIterator]();
    await slow.next();
    expect((await slow.next()).value).toEqual(event('token', 0));

    for (let n = 1; n <= TRANSIENT_EVENTS_HELD + 5; n++) {
      log.add(event('token', n));
      if (n === 3) log.add(event('durable', n));
    }
    log.add(end);

    const rest = await drain({ [Symbol.asyncIterator]: () => slow });
    expect(rest).toHaveLength(TRANSIENT_EVENTS_HELD + 2);
    // Its place among the others is kept: 1 to 5 were dropped, so it comes first.
    expect(rest[0]).toEqual(event('durable', 3));
    expect(numbers(rest.slice(1, 3))).toEqual([6, 7]);
    expect(rest.at(-1)).toEqual(end);
  });

  test('a reader that is given up ends at once, also while it waits', async () => {
    const log = createRunLog('r', isTransient);
    log.add(event('a', 1));
    const reader = log.read(all)[Symbol.asyncIterator]();
    await reader.next();
    const waiting = [reader.next(), reader.next()];

    expect(await reader.return?.()).toEqual({ done: true, value: undefined });
    expect(await Promise.all(waiting)).toEqual([
      { done: true, value: undefined },
      { done: true, value: undefined },
    ]);
    log.add(event('b', 2));
    expect(await reader.next()).toEqual({ done: true, value: undefined });
  });

  test('answers calls of next() in their order', async () => {
    const log = createRunLog('r', isTransient);
    const reader = log.read(all)[Symbol.asyncIterator]();
    const waiting = [reader.next(), reader.next(), reader.next()];
    for (const next of [event('a', 1), event('b', 2), end, event('late', 3)]) log.add(next);

    expect((await Promise.all(waiting)).map(({ value }) => value)).toEqual([
      event('a', 1),
      event('b', 2),
      end,
    ]);
    expect(await reader.next()).toEqual({ done: true, value: undefined });
  });

  describe('with the runs begun in it', () => {
    const ofChild = (name: string, n = 0): Envelope => ({
      ...event(name, n),
      meta: { runId: 'child', contextId: 'cc', parentRunId: 'r' },
    });

    test('gives their events to those who ask for them, in their place, and ends with its own run', async () => {
      const log = createRunLog('r', isTransient);
      const childEnd = ofChild(RunLifecycleEvent.failed);
      const events = [event('a'), ofChild('a'), event('b'), childEnd, event('c'), end];
      const live = drain(log.read(all, { children: true }));
      for (const next of events) log.add(next);

      expect(await live).toEqual(events);
      expect(await drain(log.read(all))).toEqual([event('a'), event('b'), event('c'), end]);
      expect(await drain(log.read(({ name }) => name === 'a', { children: true }))).toEqual([
        event('a'),
        ofChild('a'),
      ]);
    });

    test('their transient events do not push out those of the run itself', async () => {
      const log = createRunLog('r', isTransient);
      log.add(event('token', -1));
      for (let n = 0; n <= TRANSIENT_EVENTS_HELD; n++) log.add(ofChild('token', n));
      log.add(end);

      expect(await drain(log.read(all))).toEqual([event('token', -1), end]);
      const both = numbers(await drain(log.read(all, { children: true })));
      expect(both.slice(0, 2)).toEqual([-1, 1]);
      expect(both).toHaveLength(TRANSIENT_EVENTS_HELD + 2);
    });
  });

  describe('that is read from an event on', () => {
    const withId = (name: string, runId = 'r'): Envelope => ({
      name,
      meta: { runId, contextId: 'c', eventId: `id of ${name}` },
      payload: {},
    });
    const withChildren = { children: true };

    test('has nothing from before it, whenever it is read', async () => {
      const log = createRunLog('r', isTransient);
      const [readOn, other] = [log.from('id of b'), log.from('id of b')];
      const early = drain(readOn(all, withChildren));
      const before = [event('a'), event('token', 1), withId('x', 'child')];
      const after = [withId('b'), event('token', 2), withId('y', 'child'), end];
      for (const next of [...before, ...after]) log.add(next);

      expect(await early).toEqual(after);
      expect(await drain(readOn(all, withChildren))).toEqual(after);
      expect(await drain(other(all, withChildren))).toEqual(after);
      expect(await drain(readOn(all))).toEqual([withId('b'), event('token', 2), end]);
      expect(await drain(log.read(all, withChildren))).toEqual([...before, ...after]);
    });

    test('is so for each who reads it, with the transient events that are left', async () => {
      const log = createRunLog('r', isTransient);
      const [first, second] = [log.from('id of a'), log.from('id of b')];
      log.add(withId('a'));
      for (let n = 0; n < TRANSIENT_EVENTS_HELD + 5; n++) log.add(event('token', n));
      log.add(withId('b'));
      const after = [event('token', -1), event('token', -2), end];
      for (const next of after) log.add(next);

      const ofFirst = await drain(first(all));
      expect(ofFirst.slice(0, 2)).toEqual([withId('a'), event('token', 7)]);
      expect(ofFirst).toHaveLength(TRANSIENT_EVENTS_HELD + 3);
      expect(await drain(second(all))).toEqual([withId('b'), ...after]);
    });

    test('has how the run ended when that event never came', async () => {
      const [log, cut] = [createRunLog('r', isTransient), createRunLog('r', isTransient)];
      const reads = [log, cut].map((it) => it.from('id of b'));
      for (const it of [log, cut]) it.add(event('a'));
      const early = reads.map((read) => drain(read(all)));
      log.add(end);
      cut.end();
      expect(await Promise.all(early)).toEqual([[end], []]);
      expect(await Promise.all(reads.map((read) => drain(read(all))))).toEqual([[end], []]);
    });
  });

  describe('that goes on in another one', () => {
    const setUp = () => {
      const log = createRunLog('r', isTransient);
      const other = createRunLog('other', isTransient);
      const inOther = (name: string, n = 0): Envelope => ({
        ...event(name, n),
        meta: { runId: 'other', contextId: 'c', eventId: `${name} ${n}` },
      });
      return { log, other, inOther };
    };

    test('is read as one with that, up to its end', async () => {
      const { log, other, inOther } = setUp();
      log.add(event('a', 1));
      const early = drain(log.read(all));
      const rest = other.from('b 2');
      other.add(inOther('b', 1));
      log.goOnIn(rest);
      const late = drain(log.read(all));
      // It has no events of its own any more.
      log.add(event('a', 2));
      const after = [inOther('b', 2), inOther('token'), inOther(RunLifecycleEvent.completed)];
      for (const next of after) other.add(next);

      expect(await early).toEqual([event('a', 1), ...after]);
      expect(await late).toEqual([event('a', 1), ...after]);
      expect(await drain(log.read(({ name }) => name === 'b'))).toEqual([inOther('b', 2)]);
    });

    test('answers calls of next() in their order, and none after its reader has left', async () => {
      const { log, other, inOther } = setUp();
      log.add(event('a', 1));
      log.goOnIn(other.from('b 1'));
      const reader = log.read(all)[Symbol.asyncIterator]();
      const asked = [reader.next(), reader.next(), reader.next()];
      other.add(inOther('b', 1));
      expect((await Promise.all(asked.slice(0, 2))).map(({ value }) => value)).toEqual([
        event('a', 1),
        inOther('b', 1),
      ]);
      await reader.return?.();
      expect(await asked[2]).toEqual({ done: true, value: undefined });
      other.add(inOther('b', 2));
      expect(await reader.next()).toEqual({ done: true, value: undefined });
    });

    test('knows of its reader all the time, until that is through', async () => {
      const { log, other, inOther } = setUp();
      let readers = 0;
      const counted: number[] = [];
      const onReader = () => {
        counted.push(++readers);
        let isThere = true;
        return () => {
          if (!isThere) return;
          isThere = false;
          counted.push(--readers);
        };
      };
      const reading = drain(log.read(all, { children: false, onReader }));
      log.goOnIn(other.from('b 1'));
      await Promise.resolve();
      expect(readers).toBe(1);
      other.add(inOther('b', 1));
      other.add(inOther(RunLifecycleEvent.completed));
      expect(await reading).toHaveLength(2);
      expect(readers).toBe(0);
      // Never without one in between: who has begun the run would take it for unwatched.
      expect(counted.slice(0, -1)).not.toContain(0);
    });
  });
});

describe('the log of a run that goes from one process to another', () => {
  const meta = { runId: 'r', contextId: 'c' };
  const stored = (eventId: string): StoredEvent => ({
    name: 'said',
    payload: {},
    meta: { ...meta, eventId },
  });

  /** The run in another process: who follows it there, and what that does. */
  const elsewhere = () => {
    const followers: RunFollower[] = [];
    const finished: Array<() => void> = [];
    const following = {
      resume: vi.fn(),
      pause: vi.fn(),
      stop: vi.fn(),
      finish: () => new Promise<void>((resolve) => finished.push(resolve)),
    };
    const run = {
      meta,
      follow: (follower: RunFollower) => {
        followers.push(follower);
        return following;
      },
    } as unknown as RunElsewhere;
    return { run, followers, following, finished };
  };

  /** The run in this process. */
  const here = async (goesTo?: RunElsewhere, isHandedOver = false) => {
    const plane = await Effect.runPromise(
      createEventPlane({ network: AgentNetwork.setup(() => {}) }),
    );
    const concluded = Deferred.makeUnsafe<void>();
    const listeners = new Set<(event: Envelope) => void>();
    const outcome: RunOutcome = { status: 'completed', payload: { reason: 'idle' } as never };
    const run = {
      listen: (listener: (event: Envelope) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      awaitConcluded: Deferred.await(concluded),
      elsewhere: () => goesTo,
      isHandedOver: () => isHandedOver,
      outcome: () => outcome,
      isDuplicate: () => false,
    } as unknown as TrackedRun;
    return {
      running: { plane, meta, run, isChild: false, principalId: undefined } as RunningRun,
      tell: (event: Envelope) => {
        for (const listener of listeners) listener(event);
      },
      listeners,
      conclude: () => Effect.runPromise(Deferred.succeed(concluded, undefined)),
    };
  };

  const options = { children: false, fromStore: (event: StoredEvent) => event };

  test('has all of it in order when it comes to this process, and when it is lost again', async () => {
    const first = elsewhere();
    const second = elsewhere();
    const { running, tell, listeners, conclude } = await here(second.run);
    const { log, stop } = recordElsewhere(undefined, first.run, meta, options);
    const ids: Array<string | undefined> = [];
    const reading = (async () => {
      for await (const event of log.read()) ids.push(event.meta.eventId);
    })();
    expect(first.following.resume).toHaveBeenCalled();
    const [follower] = first.followers;
    follower?.onEvent?.(stored('e1'));

    follower?.onHere?.(running);
    // It goes on, and is even lost, before the store has said what was before.
    tell(stored('e3'));
    await conclude();
    follower?.onEvent?.(stored('e2'));
    await vi.waitFor(() => expect(ids).toEqual(['e1', 'e2']));
    expect(second.followers).toEqual([]);
    first.finished[0]?.();
    await vi.waitFor(() => expect(ids).toEqual(['e1', 'e2', 'e3']));

    // What it has is not read again.
    const [next] = second.followers;
    expect([...(next?.seen ?? [])]).toEqual(expect.arrayContaining(['e1', 'e2', 'e3']));
    expect(second.following.resume).toHaveBeenCalled();
    next?.onEvent?.(stored('e4'));
    next?.onEnd({ status: 'completed', payload: { reason: 'idle' } as never });
    await reading;
    expect(ids.slice(0, 4)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(ids).toHaveLength(5);
    stop();
    expect(listeners.size).toBe(0);
  });

  test('does not tell twice what is stored while it comes, and ends with it', async () => {
    const { run, followers, finished } = elsewhere();
    const { running, tell, conclude } = await here();
    const { log } = recordElsewhere(running.plane, run, meta, options);
    const [follower] = followers;
    follower?.onHere?.(running);
    tell(stored('e1'));
    follower?.seen.add('e1');
    follower?.onEvent?.(stored('e1'));
    tell(stored('e2'));
    await conclude();
    finished[0]?.();
    const names = (await drain(log.read())).map(({ meta, name }) => meta.eventId ?? name);
    expect(names.slice(0, 2)).toEqual(['e1', 'e2']);
    expect(names).toHaveLength(3);
  });

  test.each([
    ['handed over: once others can have it', true],
    ['lost: once the app is over', false],
  ])('ends in an app that has %s', async (_, isHandedOver) => {
    const { run } = elsewhere();
    const { running, tell, conclude } = await here(run, isHandedOver);
    const { log } = recordRun(running.plane, running.run, meta, options);
    const ids: Array<string | undefined> = [];
    let isOver = false;
    void (async () => {
      for await (const event of log.read()) ids.push(event.meta.eventId);
      isOver = true;
    })();
    tell(stored('e1'));
    await conclude();
    const streams = runStreams(running.plane);
    streams.leave('another');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(isOver).toBe(false);
    streams.leave('r');
    if (!isHandedOver) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(isOver).toBe(false);
      streams.finish();
    }
    await vi.waitFor(() => expect(isOver).toBe(true));
    // Nothing says that it is over.
    expect(ids).toEqual(['e1']);
  });

  test('is about the run that takes its event, and is shared by all of those', async () => {
    const taker = await here();
    const steer = async (eventId: string) => {
      const { running } = await here();
      let follow: Parameters<Steerer['onMove']>[0] | undefined;
      const steerer = {
        event: stored(eventId),
        onMove: (it: typeof follow) => {
          follow = it;
        },
      } as unknown as Steerer;
      const own = { runId: `for ${eventId}`, contextId: 'c' };
      const recording = recordRun(running.plane, { ...running.run, steerer }, own, {
        ...options,
        isShared: true,
      });
      const isStored = follow?.(taker.running);
      taker.tell(stored(eventId));
      isStored?.(true);
      return recording;
    };
    const [first, second] = [await steer('e1'), await steer('e2')];
    for (const { recorded } of [first, second]) {
      expect(recorded()).toMatchObject({ plane: taker.running.plane, meta });
    }
    expect(taker.listeners.size).toBe(1);
    await taker.conclude();
    const names = (await drain(second.log.read())).map(({ meta, name }) => meta.eventId ?? name);
    expect(names).toEqual(['e2', RunLifecycleEvent.completed]);
  });

  test('ends when the app stops', async () => {
    const { run, following } = elsewhere();
    const { running } = await here();
    const { log } = recordElsewhere(running.plane, run, meta, options);
    const reading = drain(log.read());
    runStreams(running.plane).finish();
    expect(await reading).toEqual([]);
    expect(following.pause).toHaveBeenCalled();
  });
});
