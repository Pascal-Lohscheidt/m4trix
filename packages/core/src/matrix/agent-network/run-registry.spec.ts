import { Effect } from 'effect';
import { describe, expect, test } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import { createEventPlane } from './event-plane.js';
import type { TrackedRun } from './plane-internals.js';
import { ENDED_RUNS_REMEMBERED } from './run-records.js';
import { createRunRegistry, type RunningRun } from './run-registry.js';

const network = AgentNetwork.setup(() => {});
const newPlane = () => Effect.runSync(createEventPlane({ network }));

/** A run going on, as a plane adds it. */
function runOn(plane = newPlane(), runId = 'r', principalId?: string): RunningRun {
  const run: TrackedRun = {
    outcome: () => undefined,
    awaitBegun: Effect.never,
    awaitEnd: Effect.never,
    awaitConcluded: Effect.never,
    cancel: () => Effect.succeed(false),
    listen: () => () => {},
    writing: () => undefined,
    takeAnswer: () => false,
    hold: () => () => {},
    supervise: () => Effect.void,
  };
  return { plane, meta: { runId, contextId: 'c' }, principalId, run, isChild: false };
}

describe('the registry of running runs', () => {
  test('finds a run by its id for its principal, until it is over', () => {
    const registry = createRunRegistry();
    const running = runOn(undefined, 'r', 'eve');
    const remove = registry.add(running);

    expect(registry.find('r', 'eve')).toBe(running);
    expect(registry.find('r', undefined)).toBeUndefined();
    expect(registry.find('r', 'mallory')).toBeUndefined();
    expect(registry.find('other', 'eve')).toBeUndefined();
    expect(registry.on(running.plane)).toEqual([running]);
    expect(registry.on(newPlane())).toEqual([]);
    expect(registry.size()).toBe(1);

    remove();
    expect(registry.find('r', 'eve')).toBeUndefined();
    expect(registry.on(running.plane)).toEqual([]);
    expect(registry.size()).toBe(0);
  });

  test('knows the ids of the runs that go on, and of those that ended last', () => {
    const registry = createRunRegistry();
    expect(registry.isUsed('r')).toBe(false);
    const remove = registry.add(runOn());
    expect(registry.isUsed('r')).toBe(true);
    remove();
    remove();
    expect(registry.isUsed('r')).toBe(true);

    const plane = newPlane();
    for (let i = 1; i < ENDED_RUNS_REMEMBERED; i++) registry.add(runOn(plane, `later-${i}`))();
    expect(registry.isUsed('r')).toBe(true);
    registry.add(runOn(plane, 'one-more'))();
    expect(registry.isUsed('r')).toBe(false);
    expect(registry.isUsed('one-more')).toBe(true);
  });

  test('tells who watches a conversation of the runs in it, those going on first, and when each is over', () => {
    const registry = createRunRegistry();
    const seen: string[] = [];
    const inIt = { ...runOn(undefined, 'going-on', 'eve') };
    const leave = registry.add(inIt);
    registry.add(runOn(undefined, 'of-somebody-else', 'mallory'));
    registry.add({ ...runOn(undefined, 'elsewhere', 'eve'), meta: { runId: 'e', contextId: 'd' } });

    const watch = () =>
      registry.watch({ contextId: 'c', principalId: 'eve' }, ({ meta: { runId } }) => {
        seen.push(`+${runId}`);
        return () => seen.push(`-${runId}`);
      });
    const stop = watch();
    expect(registry.watchers()).toBe(1);
    expect(seen).toEqual(['+going-on']);
    const leaveNext = registry.add(runOn(undefined, 'next', 'eve'));
    registry.add(runOn(undefined, 'anonymous'));
    leave();
    expect(seen).toEqual(['+going-on', '+next', '-going-on']);

    const stopOther = watch();
    seen.length = 0;
    stop();
    expect(seen).toEqual(['-next']);
    leaveNext();
    expect(seen).toEqual(['-next', '-next']);
    stopOther();
    expect(seen).toHaveLength(2);
    expect(registry.watchers()).toBe(0);
  });

  test('knows the runs begun in a run, or in any of a conversation', () => {
    const registry = createRunRegistry();
    const child = (runId: string, parentRunId: string, contextId = 'c', principalId?: string) => {
      const running = {
        ...runOn(undefined, runId, principalId),
        parent: { runId: parentRunId, contextId },
      };
      registry.add(running);
      return running;
    };
    registry.add(runOn(undefined, 'a'));
    const [first, second] = [child('a1', 'a'), child('b1', 'b')];
    child('e1', 'e', 'elsewhere');
    child('x1', 'a', 'c', 'eve');
    expect(registry.begunIn({ contextId: 'c' })).toEqual([first, second]);
    expect(registry.begunIn({ contextId: 'c', runId: 'b' })).toEqual([second]);
    expect(registry.begunIn({ contextId: 'c', runId: 'c' })).toEqual([]);
  });

  test('a run that is over leaves a later one of its id alone', () => {
    const registry = createRunRegistry();
    const removeFirst = registry.add(runOn());
    const second = runOn();
    registry.add(second);
    removeFirst();
    expect(registry.find('r', undefined)).toBe(second);
  });
});
