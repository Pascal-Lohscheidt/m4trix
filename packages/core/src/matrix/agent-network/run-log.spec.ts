import { describe, expect, test } from 'vitest';
import type { Envelope } from './envelope.js';
import { RunLifecycleEvent } from './run-lifecycle.js';
import { createRunLog, TRANSIENT_EVENTS_HELD } from './run-log.js';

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
