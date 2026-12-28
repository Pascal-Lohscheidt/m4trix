import { Effect } from 'effect';
import { describe, expect, test } from 'vitest';
import { createCallScope } from '../call-scope.js';
import type { Envelope } from './envelope.js';
import {
  finishOf,
  type LastWords,
  lastWordsPublished,
  markLastWord,
  openLastWords,
  workersOf,
} from './last-words.js';
import type { RunRecord } from './run-records.js';

/** An invocation with its logic, and what waits for its end. */
function createInvocation() {
  const controller = new AbortController();
  const { signal } = controller;
  const logic = createCallScope(signal);
  const finished = finishOf(signal, logic);
  const log: string[] = [];
  return {
    controller,
    signal,
    logic,
    finished,
    log,
    /** Notes in `log` when the wait for its end is over. */
    wait: () => Effect.runPromise(finished).then(() => log.push('finished')),
    beginTool: () => createCallScope(new AbortController().signal, undefined, signal),
  };
}
/** What waits for nothing is done by then. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('finishOf', () => {
  test('waits for logic that has its signal, until it is over', async () => {
    const { logic, controller, wait, log } = createInvocation();
    logic.heed();
    controller.abort();
    const waiting = wait();
    await settle();
    expect(log).toEqual([]);

    logic.end();
    await waiting;
    expect(log).toEqual(['finished']);
  });

  test('waits for nobody who does not know of the stop', async () => {
    const { controller, wait, log, beginTool } = createInvocation();
    beginTool();
    controller.abort();
    await wait();
    expect(log).toEqual(['finished']);
  });

  test('does not wait for logic that is over, whatever its tools still do', async () => {
    const { logic, controller, wait, log, beginTool } = createInvocation();
    beginTool().heed();
    logic.end();
    controller.abort();
    await wait();
    expect(log).toEqual(['finished']);
  });

  test('waits for a tool that has its signal, and then for the logic, which hears of it', async () => {
    const { logic, controller, wait, log, beginTool } = createInvocation();
    const tool = beginTool();
    tool.heed();
    controller.abort();
    const waiting = wait();

    tool.end();
    await settle();
    expect(log).toEqual([]);
    logic.end();
    await waiting;
  });

  test('forgets a tool that was over before the stop', async () => {
    const { controller, wait, beginTool } = createInvocation();
    const tool = beginTool();
    tool.heed();
    tool.end();
    // One that reads its signal after its end is not at work again.
    tool.heed();
    controller.abort();
    await wait();
  });

  test('can be given up', async () => {
    const { logic, finished } = createInvocation();
    logic.heed();
    expect(await Effect.runPromise(Effect.timeoutOption(finished, 5))).toMatchObject({
      _tag: 'None',
    });
    logic.end();
  });

  test('knows only the invocations of a network', () => {
    const { signal } = new AbortController();
    expect(workersOf(signal)).toBeUndefined();
    const scope = createCallScope(signal);
    scope.heed();
    scope.end();
    expect(scope.isOver()).toBe(true);
  });
});

describe('lastWordsPublished', () => {
  /** A cancelled run in which something was said. */
  const createRun = () => {
    const run = { outcome: { status: 'cancelled' }, unstored: new Set() } as unknown as RunRecord;
    openLastWords(run);
    markLastWord(run.lastWords as LastWords, {} as Envelope);
    return run;
  };

  test('waits for what is in the queue of the run, up to its own place in it', async () => {
    const run = createRun();
    const queue: Array<Effect.Effect<void>> = [];
    const log: string[] = [];
    const waiting = Effect.runPromise(
      lastWordsPublished(run, (effect) => queue.push(effect) > 0, '1 minute'),
    ).then(() => log.push('published'));
    await settle();
    expect(log).toEqual([]);

    for (const effect of queue) Effect.runSync(effect);
    await waiting;
    expect(run).toMatchObject({ lastWords: undefined, unstored: new Set() });
  });

  test.each([
    ['is gone', () => false],
    ['is dropped', () => true],
  ])('ends with the queue when that %s', async (_, enqueue) => {
    const run = createRun();
    const waiting = Effect.runPromise(lastWordsPublished(run, enqueue, '1 minute'));
    for (const settleEmit of [...run.unstored]) settleEmit(false);
    await waiting;
    expect(run.lastWords).toBeUndefined();
  });

  test('waits no longer than it may', async () => {
    const run = createRun();
    await Effect.runPromise(lastWordsPublished(run, () => true, 5));
    expect(run.lastWords).toBeUndefined();
  });
});
