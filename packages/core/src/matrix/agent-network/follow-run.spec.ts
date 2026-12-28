import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationTails } from './conversation-tail.js';
import { FAKED, HALF_PAST } from './fake-clock.spec-helper.js';
import { followRun, type RunFollower } from './follow-run.js';
import { RunLifecycleEvent, type RunOutcome } from './run-lifecycle.js';
import { createRunRegistry, type RunningRun } from './run-registry.js';
import type { AgentNetworkStore } from './stores/agent-network-store.js';
import { createInMemoryNetworkStore } from './stores/inmemory-network-store.js';

const { completed, childStarted, childEnded } = RunLifecycleEvent;
const run = { runId: 'r', contextId: 'chat' };
const SECOND = 1_000;
const done: RunOutcome = { status: 'completed', payload: { reason: 'idle' } as never };

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED], now: HALF_PAST });
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
const pass = (millis: number) => vi.advanceTimersByTimeAsync(millis);

function setUp(options: Partial<RunFollower> = {}) {
  const inner = createInMemoryNetworkStore({ durable: true });
  let isAway = false;
  const readRun = vi.fn<AgentNetworkStore['readRun']>(async (...asked) => {
    if (isAway) throw new Error('the store is away');
    return inner.readRun(...asked);
  });
  let end: RunOutcome | undefined;
  const findEnd = vi.fn(async () => end);
  const error = vi.fn();
  const registry = createRunRegistry();
  const tails = createConversationTails({ store: inner, everyMs: SECOND, logger: { error } });
  const seen: string[] = [];
  const onEnd = vi.fn();
  const onHere = vi.fn();
  const following = followRun(
    {
      ...{ tails, registry, run, findEnd, askEveryMs: 10 * SECOND, logger: { error } },
      readRun: ({ contextId, runId }) => readRun({ namespace: 'anonymous', contextId }, runId),
      isStopped: () => false,
    },
    {
      ...{ children: true, seen: new Set(), onEnd, onHere },
      onEvent: ({ meta: { eventId } }) => void seen.push(eventId as string),
      ...options,
    },
  );
  const add = (eventId: string, name = 'said', payload: unknown = {}, of = run) =>
    inner.append(
      { namespace: 'anonymous', contextId: of.contextId },
      { name, payload, meta: { ...of, eventId } },
    );
  return {
    ...{ inner, readRun, findEnd, error, registry, tails, seen, onEnd, onHere, following, add },
    finish: (outcome: RunOutcome) => {
      end = outcome;
    },
    setAway: (away: boolean) => {
      isAway = away;
    },
  };
}

/** The run as this process has it. */
const here = (over: Partial<RunningRun> = {}, outcome?: RunOutcome): RunningRun =>
  ({
    meta: run,
    principalId: undefined,
    run: { outcome: () => outcome },
    isChild: false,
    ...over,
  }) as unknown as RunningRun;

describe('following a run of another process', () => {
  it('gives each of its events once, and then how it ended', async () => {
    const { following, seen, add, onEnd, finish, readRun, tails } = setUp();
    await add('e1');
    await add('of another', 'said', {}, { ...run, runId: 'other' });
    following.resume();
    await pass(0);
    expect(seen).toEqual(['e1']);
    for (let i = 2; i < 250; i++) await add(`e${i}`);
    await pass(SECOND);
    expect(seen).toHaveLength(249);
    expect(onEnd).not.toHaveBeenCalled();
    finish(done);
    await add('end', completed);
    await pass(SECOND);
    expect(seen.at(-1)).toBe('end');
    expect(new Set(seen).size).toBe(250);
    expect(onEnd.mock.calls).toEqual([[done]]);
    expect(readRun).toHaveBeenCalledTimes(1);
    expect(tails.size()).toBe(0);
  });

  it('asks now and then whether it is over, for one whose end nobody stored', async () => {
    const { following, seen, add, onEnd, finish, findEnd } = setUp();
    following.resume();
    await pass(5 * SECOND);
    expect(findEnd).toHaveBeenCalledTimes(1);
    finish(done);
    await add('e1');
    await pass(6 * SECOND);
    expect(findEnd).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(['e1']);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('asks again soon when an event says that it is over, and the store does not yet', async () => {
    const { following, add, onEnd, finish, findEnd } = setUp();
    following.resume();
    await add('end', completed);
    await pass(3 * SECOND);
    expect(onEnd).not.toHaveBeenCalled();
    expect(findEnd.mock.calls.length).toBeGreaterThanOrEqual(3);
    finish(done);
    await pass(SECOND);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('looks for nothing while nobody wants it', async () => {
    const { following, seen, add } = setUp();
    await add('e1');
    await pass(5 * SECOND);
    expect(seen).toEqual([]);
    following.resume();
    following.resume();
    await pass(0);
    following.pause();
    await add('e2');
    await pass(5 * SECOND);
    expect(seen).toEqual(['e1']);
    following.resume();
    await pass(1);
    expect(seen).toEqual(['e1', 'e2']);
    following.stop();
    following.resume();
    await add('e3');
    await pass(5 * SECOND);
    expect(seen).toEqual(['e1', 'e2']);
  });

  it('gives it from an event on, without those its follower has', async () => {
    const { following, seen, add } = setUp({ since: 'e2', seen: new Set(['e3']) });
    for (const id of ['e1', 'e2', 'e3', 'e4']) await add(id);
    following.resume();
    await pass(0);
    expect(seen).toEqual(['e2', 'e4']);
    following.stop();
  });

  it('gives none from before that event, also when they were stored while it was read', async () => {
    const { following, seen, add, inner, readRun } = setUp({ since: 'e3' });
    const child = { runId: 'child', contextId: 'chat' };
    await add('e1');
    readRun.mockImplementationOnce(async (...asked) => {
      await add('of child', 'said', {}, child);
      await add('e2', childStarted, child);
      await add('e3');
      return inner.readRun(...asked);
    });
    following.resume();
    await pass(0);
    await add('e4');
    await pass(2 * SECOND);
    expect(seen).toEqual(['e3', 'e4']);
    following.stop();
  });

  it('only looks for its end when nobody wants its events', async () => {
    const { following, add, onEnd, finish, readRun } = setUp({ onEvent: undefined });
    following.resume();
    await add('e1');
    await pass(2 * SECOND);
    finish(done);
    await add('end', completed);
    await pass(SECOND);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(readRun).not.toHaveBeenCalled();
  });

  it('says once that the store is away, and goes on where it was', async () => {
    const { following, seen, add, error, setAway } = setUp();
    await add('e1');
    setAway(true);
    following.resume();
    await pass(5 * SECOND);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toContain('about run r, trying again');
    setAway(false);
    await pass(SECOND);
    expect(seen).toEqual(['e1']);

    // Also in the middle of what is new.
    await add('begun', childStarted, { runId: 'c', contextId: 'child' });
    await add('e2');
    setAway(true);
    await pass(5 * SECOND);
    expect(seen).toEqual(['e1', 'begun']);
    expect(error).toHaveBeenCalledTimes(2);
    setAway(false);
    await pass(SECOND);
    expect(seen).toEqual(['e1', 'begun', 'e2']);
    following.stop();
  });

  it('gives an event without an id, too', async () => {
    const { following, inner, add, seen } = setUp();
    await add('e1');
    await inner.append(
      { namespace: 'anonymous', contextId: 'chat' },
      { name: 'said', payload: {}, meta: run },
    );
    await add('e2');
    following.resume();
    await pass(0);
    expect(seen).toEqual(['e1', undefined, 'e2']);
    following.stop();
  });
});

describe('the runs begun in it', () => {
  const child = { runId: 'c', contextId: 'child' };
  const grandchild = { runId: 'g', contextId: 'chat' };

  it('come in between, wherever their conversation is', async () => {
    const { following, seen, add, tails, onEnd, finish } = setUp();
    await add('e1');
    await add('begun', childStarted, child);
    await add('c1', 'said', {}, child);
    following.resume();
    await pass(0);
    expect(seen).toEqual(['e1', 'begun', 'c1']);
    expect(tails.size()).toBe(2);

    await add('c-begun', childStarted, grandchild, child);
    await add('g1', 'said', {}, grandchild);
    await pass(SECOND);
    await add('g2', 'said', {}, grandchild);
    await add('g-ended', childEnded, grandchild, child);
    await add('c2', 'said', {}, child);
    await add('ended', childEnded, child);
    await add('e2');
    await pass(SECOND);
    expect(seen.slice(3)).toEqual(['c-begun', 'g1', 'g2', 'g-ended', 'c2', 'ended', 'e2']);
    expect(tails.size()).toBe(1);

    finish(done);
    await add('end', completed);
    await pass(SECOND);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('come at once when they are over, but for those that were at the position', async () => {
    const over = { runId: 'o', contextId: 'child' };
    const { following, seen, add, tails } = setUp({ seen: new Set(['begun', 'ended']) });
    await add('begun', childStarted, over);
    await add('o1', 'said', {}, over);
    await add('ended', childEnded, over);
    await add('c-begun', childStarted, child);
    await add('c1', 'said', {}, child);
    await add('c-ended', childEnded, child);
    // Goes on when its run is over.
    await add('detached', childStarted, { ...child, runId: 'd', detached: true });
    following.resume();
    await pass(0);
    expect(seen).toEqual(['c-begun', 'c1', 'c-ended', 'detached']);
    expect(tails.size()).toBe(1);
    // One that began and ended since.
    const quick = { runId: 'q', contextId: 'quick' };
    await add('q-begun', childStarted, quick);
    await add('q1', 'said', {}, quick);
    await add('q-ended', childEnded, quick);
    await pass(SECOND);
    expect(seen.slice(4)).toEqual(['q-begun', 'q1', 'q-ended']);
    following.stop();
  });

  it('are followed no more when their conversation is deleted, and neither is the run with its own', async () => {
    const { following, inner, seen, add, tails, onEnd, finish } = setUp();
    await add('begun', childStarted, child);
    await add('c1', 'said', {}, child);
    following.resume();
    await pass(0);
    await inner.deleteContext?.({ namespace: 'anonymous', contextId: 'child' });
    await pass(SECOND);
    expect(tails.size()).toBe(1);
    await add('e1');
    await pass(SECOND);
    expect(seen).toEqual(['begun', 'c1', 'e1']);

    await inner.deleteContext?.({ namespace: 'anonymous', contextId: 'chat' });
    const deleted: RunOutcome = { status: 'cancelled', payload: { reason: 'deleted' } };
    finish(deleted);
    await pass(SECOND);
    expect(onEnd.mock.calls).toEqual([[deleted]]);
  });
});

describe('a run that comes to this process', () => {
  it('is told of once somebody follows it, and what was before comes first', async () => {
    const { following, registry, onHere, add, seen, tails } = setUp();
    await add('e1');
    await add('begun', childStarted, { runId: 'c', contextId: 'child' });
    following.resume();
    await pass(0);
    // Others, one with its id that will be refused, and one that is about to leave.
    registry.add(here({ meta: { ...run, runId: 'other' } }));
    registry.add(here({ place: { hasBegun: () => false } as never }))();
    registry.add(here({}, done))();
    expect(onHere).not.toHaveBeenCalled();

    await add('e2');
    const running = here();
    let finished: Promise<void> | undefined;
    onHere.mockImplementation(() => {
      finished = following.finish();
    });
    registry.add(running);
    expect(onHere.mock.calls).toEqual([[running]]);
    await finished;
    expect(seen).toEqual(['e1', 'begun', 'e2']);
    expect(tails.size()).toBe(0);
    await add('e3');
    await pass(5 * SECOND);
    expect(seen).toHaveLength(3);
  });

  it('is there already when somebody begins to follow it', async () => {
    const { following, registry, onHere } = setUp();
    registry.add(here());
    onHere.mockImplementation(() => following.stop());
    following.resume();
    await pass(SECOND);
    expect(onHere).toHaveBeenCalledTimes(1);
    expect(registry.watchers()).toBe(0);
  });

  it('is asked for what was before until the store answers, or nobody wants it any more', async () => {
    const { following, add, seen, setAway, error } = setUp();
    await add('e1');
    await add('begun', childStarted, { runId: 'c', contextId: 'child' });
    setAway(true);
    const finished = following.finish();
    // Whoever reads it need not wait for it.
    following.pause();
    await pass(3 * SECOND);
    expect(seen).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    setAway(false);
    await pass(SECOND);
    await finished;
    expect(seen).toEqual(['e1', 'begun']);
    await following.finish();

    const other = setUp();
    other.setAway(true);
    void other.following.finish();
    await pass(SECOND);
    other.following.stop();
    await pass(5 * SECOND);
    expect(other.tails.size()).toBe(0);
  });
});
