import { Effect } from 'effect';
import { describe, expect, test } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import { createAskers } from './askers.js';
import { childContextPrefix } from './child-context.js';
import type { RunMeta } from './envelope.js';
import { createEventPlane } from './event-plane.js';
import type { TrackedRun } from './plane-internals.js';
import { createRunRegistry, type RunningRun } from './run-registry.js';

const network = AgentNetwork.setup(() => {});
const newPlane = () => Effect.runSync(createEventPlane({ network }));

/** A run going on, as a plane adds it. */
function runOn(plane = newPlane(), runId = 'r', principalId?: string): RunningRun {
  const run: TrackedRun = {
    outcome: () => undefined,
    elsewhere: () => undefined,
    isDuplicate: () => false,
    isHandedOver: () => false,
    accepted: Effect.never,
    awaitStored: Effect.never,
    neverBegan: () => false,
    steerer: undefined,
    askers: createAskers(),
    awaitTurn: Effect.void,
    awaitEnd: Effect.never,
    awaitConcluded: Effect.never,
    awaitSettled: Effect.void,
    cancel: () => Effect.succeed(false),
    refuse: Effect.void,
    listen: () => () => {},
    writing: () => undefined,
    takeAnswer: () => false,
    returnAnswer: () => {},
    behind: () => undefined,
    hold: () => () => {},
    setPrincipal: () => {},
    endAtStart: () => {},
    awaitAnswer: () => () => {},
    supervise: () => Effect.void,
  };
  return {
    plane,
    meta: { runId, contextId: 'c' },
    principalId,
    run,
    isChild: false,
  };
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

  test('has the ids of the runs that go on, whosever they are', () => {
    const registry = createRunRegistry();
    expect(registry.has('r')).toBe(false);
    const running = runOn(undefined, 'r', 'eve');
    const remove = registry.add(running);
    expect(registry.has('r')).toBe(true);
    expect([...registry.all()]).toEqual([running]);
    remove();
    remove();
    // Which ids were used before is the ledger's to know.
    expect(registry.has('r')).toBe(false);
    expect([...registry.all()]).toEqual([]);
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

  test('has the detached runs of a conversation, wherever in it they were begun', () => {
    const registry = createRunRegistry();
    const detached = (runId: string, from: RunMeta, principalId?: string) => {
      const run: RunningRun = {
        ...runOn(undefined, runId, principalId),
        meta: { runId, contextId: `${childContextPrefix(from.contextId)}${runId}` },
        detachedFrom: from,
      };
      registry.add(run);
      return run;
    };
    const below = `${childContextPrefix('c')}deeper`;
    const first = detached('a1', { runId: 'a', contextId: 'c' });
    const second = detached('b1', { runId: 'b', contextId: below });
    detached('e1', { runId: 'e', contextId: 'elsewhere' });
    detached('x1', { runId: 'a', contextId: 'c' }, 'eve');

    expect(registry.begunIn({ contextId: 'c' })).toEqual([first, second]);
    expect(registry.begunIn({ contextId: below })).toEqual([second]);
    // No run has them as a part of it.
    expect(registry.begunIn({ contextId: 'c', runId: 'a' })).toEqual([]);
  });

  test('knows which run has the event that another one was to begin with, for the newest 1,000', () => {
    const registry = createRunRegistry();
    registry.steered('second', runOn(undefined, 'r', 'eve'));
    registry.steered('third', runOn());
    expect(registry.whereTo('second')).toEqual({
      ...{ runId: 'r', contextId: 'c', principalId: 'eve' },
    });
    expect(registry.whereTo('third')).toEqual({ runId: 'r', contextId: 'c' });
    expect(registry.whereTo('r')).toBeUndefined();
    for (let i = 0; i < 999; i++) registry.steered(`later ${i}`, runOn());
    expect(registry.whereTo('second')).toBeUndefined();
    expect(registry.whereTo('third')).toBeDefined();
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
