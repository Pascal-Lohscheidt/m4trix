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
});
