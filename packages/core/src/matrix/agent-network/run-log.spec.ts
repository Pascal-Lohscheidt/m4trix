import { Deferred, Effect } from 'effect';
import { describe, expect, test, vi } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import type { Envelope } from './envelope.js';
import { createEventPlane } from './event-plane.js';
import type { RunFollower } from './follow-run.js';
import { runStreams, type TrackedRun } from './plane-internals.js';
import { RunLifecycleEvent, type RunOutcome } from './run-lifecycle.js';
import { createRunLog, recordElsewhere, TRANSIENT_EVENTS_HELD } from './run-log.js';
import type { RunningRun } from './run-registry.js';
import type { RunElsewhere } from './runs-elsewhere.js';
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
  const here = async (goesTo?: RunElsewhere) => {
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
