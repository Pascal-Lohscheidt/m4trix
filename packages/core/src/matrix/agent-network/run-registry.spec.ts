import { Effect } from 'effect';
import { describe, expect, test } from 'vitest';
import { AgentNetwork } from './agent-network.js';
import { createEventPlane } from './event-plane.js';
import type { TrackedRun } from './plane-internals.js';
import type { RunOutcome } from './run-lifecycle.js';
import { createRunRegistry, type RunningRun } from './run-registry.js';

const network = AgentNetwork.setup(() => {});
const newPlane = () => Effect.runSync(createEventPlane({ network }));

/** A run going on until `end()`, as a plane adds it. */
function runOn(plane = newPlane(), runId = 'r', principalId?: string) {
  let outcome: RunOutcome | undefined;
  const run: TrackedRun = {
    outcome: () => outcome,
    awaitEnd: Effect.never,
    awaitConcluded: Effect.never,
    cancel: () => Effect.succeed(false),
  };
  const meta = { runId, contextId: 'c' };
  const running: RunningRun = { plane, meta, principalId, run, isChild: false };
  const end = (): void => {
    outcome = { status: 'cancelled', payload: { reason: 'requested' } };
  };
  return { running, end };
}

describe('the registry of running runs', () => {
  test('finds a run by its id for its principal, until it ended', () => {
    const registry = createRunRegistry();
    const { running, end } = runOn(undefined, 'r', 'eve');
    const remove = registry.add(running);

    expect(registry.find('r', 'eve')).toEqual([running]);
    expect(registry.find('r', undefined)).toEqual([]);
    expect(registry.find('r', 'mallory')).toEqual([]);
    expect(registry.find('other', 'eve')).toEqual([]);
    expect(registry.has('r')).toBe(true);

    end();
    // Just ending: no longer found, but its plane still has to see it through.
    expect(registry.find('r', 'eve')).toEqual([]);
    expect(registry.has('r')).toBe(false);
    expect(registry.on(running.plane)).toEqual([running]);
    expect(registry.size()).toBe(1);

    remove();
    expect(registry.on(running.plane)).toEqual([]);
    expect(registry.size()).toBe(0);
  });

  test('keeps runs of one id on several planes apart, oldest first', () => {
    const registry = createRunRegistry();
    const [first, second] = [runOn().running, runOn().running];
    const removeFirst = registry.add(first);
    const removeSecond = registry.add(second);

    expect(registry.find('r', undefined)).toEqual([first, second]);
    expect(registry.on(second.plane)).toEqual([second]);

    removeFirst();
    removeFirst();
    expect(registry.find('r', undefined)).toEqual([second]);
    removeSecond();

    // Called again, the first one's leaves a later run of that id alone.
    const third = runOn().running;
    registry.add(third);
    removeFirst();
    expect(registry.find('r', undefined)).toEqual([third]);
    expect(registry.size()).toBe(1);
  });
});
